import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import {
  BlenderAssetJobReceiptSchema,
  BlenderCapabilityReportSchema,
  CompiledEnvironmentAssetReceiptSchema,
  MAX_MODEL3D_FILE_BYTES,
  type BlenderAssetExecutor,
  type BlenderAssetJobOrder,
  type BlenderCapabilityReport,
} from "@pressmake/protocol";
import {
  assessGlbRuntimeIntake,
  createRestrictedWorkspaceOps,
  decodeImageRgba,
  encodePngRgba,
  generateProceduralGlbBuffer,
  GLB_RUNTIME_MAX_BYTES,
  inspectGlbBuffer,
  inspectGlbBufferAsync,
  inspectGlbDracoCoverage,
  inspectGlbRigMetadata,
  inspectGlbTextureAudit,
  synthesizeProceduralWavBuffer,
} from "@pressmake/core";
import { buildVoxa52BoneHumanoidGlb } from "@pressmake/core/test-fixtures";
import { sha256Hex } from "@pressmake/protocol/node";
import {
  buildCodexDynamicToolSpecs,
  executeUnifiedHostTool,
  type BlenderAssetJobStreamEvent,
  type EnvironmentAssetCompileStreamEvent,
  type UnifiedHostToolCallbacks,
} from "./host-tools.js";
import { buildUnifiedHostTools, resolveUnifiedToolDispatch } from "./unified-tools.js";

function makeWavFixture(label: string): Buffer {
  const payload = Buffer.from(label || "fixture", "utf8");
  const data = payload.length % 2 === 0 ? payload : Buffer.concat([payload, Buffer.from([0])]);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(22050, 24);
  header.writeUInt32LE(22050 * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

it("compares the original destination under the write lock for direct and resumed collection", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-media-cas-"));
  try {
    const ops = createRestrictedWorkspaceOps(root);
    const outputPath = "assets/coin.wav";
    const original = Buffer.from("original");
    const changed = Buffer.from("edited while generation was active");
    const collectionOptions = { outputPath, expectedOutputBaseHash: sha256Hex(original) };
    const audio = (text: string) => ({
      outcome: "completed" as const, provider: "fixture", model: "fixture",
      bytesBase64: makeWavFixture(text).toString("base64"), mediaType: "audio/wav" as const,
      sampleRate: 22050, durationSec: 1, costUsd: 0,
    });
    const ctx = {
      workspaceDir: root, ops, mode: "execute" as const,
      callbacks: {
        generateSfx: async () => audio("generated"),
        getMediaCollectionOptions: () => collectionOptions,
        resumeMediaOperation: async (_kind: unknown, operationId: string) => ({
          kind: "sfx" as const, operationId, collectionOptions, result: audio(operationId),
        }),
      },
    };
    await ops.writeBytes(outputPath, changed);
    const direct = await executeUnifiedHostTool(ctx, "pressmake_generate_sfx", {
      operationId: "cached", prompt: "coin", outputPath,
    });
    expect(direct.details?.outcome).toBe("destination_modified_conflict");
    expect(await ops.readBytes(outputPath)).toEqual(changed);
    await ops.deleteFile(outputPath);
    const collect = (operationId: string, dest = outputPath) => executeUnifiedHostTool(ctx, "pressmake_resume_media_operation", {
      kind: "sfx", operationId, outputPath: dest,
    });
    expect((await collect("deleted")).details?.outcome).toBe("destination_modified_conflict");
    await ops.writeBytes(outputPath, original);
    const pair = await Promise.all([collect("first"), collect("second")]);
    expect(pair.filter((result) => result.ok)).toHaveLength(1);
    expect(pair.find((result) => !result.ok)?.details?.outcome).toBe("destination_modified_conflict");
    const winnerId = pair.find((result) => result.ok)?.details?.operationId;
    expect(winnerId).toBeDefined();
    expect(await ops.readBytes(outputPath)).toEqual(makeWavFixture(String(winnerId)));
    expect((await collect("new", "assets/new.wav")).ok).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("preserves other kinds' completion notices when operation IDs are shared", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-media-kind-notice-"));
  try {
    const notices = (["speech", "sfx"] as const).map((kind) => ({
      jobId: kind, kind, projectId: "same", operationId: "same-id", outputPath: "assets/coin.wav",
      outcome: "completed" as const, provider: "fixture", model: "fixture", settledAt: new Date().toISOString(), version: 1,
    }));
    const result = await executeUnifiedHostTool({
      workspaceDir: root, mode: "execute", ops: createRestrictedWorkspaceOps(root), callbacks: {
        drainMediaReadyNotices: () => notices.splice(0),
        generateSfx: async () => ({
          outcome: "completed", provider: "fixture", model: "fixture", bytesBase64: makeWavFixture("same-id").toString("base64"),
          mediaType: "audio/wav", sampleRate: 22050, durationSec: 1, costUsd: 0,
        }),
      },
    }, "pressmake_generate_sfx", { operationId: "same-id", prompt: "coin", outputPath: "assets/coin.wav" });
    expect(JSON.parse(result.text)).toMatchObject({ kind: "sfx", outcome: "completed" });
    expect(result.notices?.join("\n")).toContain("READY speech");
    expect(result.notices?.join("\n")).not.toContain("READY sfx");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("propagates stable operation IDs for all paid media tools and resumes by ID into the candidate", async () => {
  const workspaceDir = await mkdtemp(path.join(os.tmpdir(), "pressmake-media-tools-"));
  try {
    const pending = { outcome: "pending", provider: "fixture", model: "fixture" } as const;
    const generateSfx = vi.fn<NonNullable<UnifiedHostToolCallbacks["generateSfx"]>>(async () => {
      throw new Error("Request timed out at https://cdn.example.test/download?signature=private-token");
    });
    const generateMusic = vi.fn<NonNullable<UnifiedHostToolCallbacks["generateMusic"]>>(async () => pending);
    const generateModel3d = vi.fn<NonNullable<UnifiedHostToolCallbacks["generateModel3d"]>>(async () => ({ ...pending, providerJobId: "fixture-task" }));
    const recoveredAudio = makeWavFixture("recovered");
    const resumeMediaOperation = vi.fn<NonNullable<UnifiedHostToolCallbacks["resumeMediaOperation"]>>(async (_kind, operationId) => ({
      kind: "sfx", operationId,
      result: { ...pending, outcome: "completed", bytesBase64: recoveredAudio.toString("base64"), mediaType: "audio/wav", sampleRate: 22050, durationSec: 1, costUsd: 0 },
    }));
    const ctx = {
      workspaceDir, ops: createRestrictedWorkspaceOps(workspaceDir), mode: "execute" as const,
      callbacks: { mediaOperationScope: "stable-turn", generateSfx, generateMusic, generateModel3d, resumeMediaOperation },
    };
    const specs = buildCodexDynamicToolSpecs(ctx);
    expect(specs.some((spec) => spec.name === "pressmake_resume_media_operation")).toBe(true);
    const toolCalls = [
      { name: "pressmake_generate_sfx", outputPath: "assets/coin.wav", callback: generateSfx },
      { name: "pressmake_generate_music", outputPath: "assets/bgm.wav", callback: generateMusic },
      { name: "pressmake_generate_3d_model", outputPath: "assets/coin.glb", callback: generateModel3d },
    ];
    for (const { name, outputPath, callback } of toolCalls) {
      const args = { prompt: "fixture", outputPath };
      const first = await executeUnifiedHostTool(ctx, name, args);
      const second = await executeUnifiedHostTool(ctx, name, args);
      expect(first.details?.operationId).toMatch(/^[a-f0-9]{64}$/);
      expect(second.details?.operationId).toBe(first.details?.operationId);
      expect(callback.mock.calls[0]?.[0].operationId).toBe(first.details?.operationId);
      expect(first.text).not.toContain("private-token");
    }
    const supplied = "creator-operation-id";
    await executeUnifiedHostTool(ctx, "pressmake_generate_sfx", { prompt: "fixture", outputPath: "assets/coin.wav", operationId: supplied });
    expect(generateSfx.mock.calls.at(-1)?.[0].operationId).toBe(supplied);
    const resumed = await executeUnifiedHostTool(ctx, "pressmake_resume_media_operation", {
      kind: "sfx", operationId: supplied, outputPath: "assets/recovered.wav",
    });
    expect(resumed).toMatchObject({ ok: true, details: { operationId: supplied } });
    expect(resumeMediaOperation).toHaveBeenCalledWith("sfx", supplied, undefined);
    expect(await readFile(path.join(workspaceDir, "assets/recovered.wav"))).toEqual(recoveredAudio);
  } finally {
    await rm(workspaceDir, { recursive: true, force: true });
  }
});

it("returns the verified model hash that the creator uses in the asset manifest", async () => {
  const workspaceDir = await mkdtemp(path.join(os.tmpdir(), "pressmake-model-provenance-"));
  try {
    const { glbBuffer: glb } = generateProceduralGlbBuffer({ preset: "crate" });
    const outputPath = "assets/models/landmark.glb";
    const result = await executeUnifiedHostTool(
      {
        workspaceDir, ops: createRestrictedWorkspaceOps(workspaceDir), mode: "execute",
        callbacks: {
          generateModel3d: async () => ({
            outcome: "completed", provider: "voxa3d", model: "textured",
            providerJobId: "fixture-task", mediaType: "model/gltf-binary",
            bytes: glb,
          }),
        },
      },
      "pressmake_generate_3d_model",
      { prompt: "A new landmark", outputPath },
    );
    const published = await readFile(path.join(workspaceDir, outputPath));
    const publishedReport = inspectGlbBuffer(published);
    expect(publishedReport.valid).toBe(true);
    expect(publishedReport.extensionsUsed).toContain("KHR_draco_mesh_compression");
    expect(result).toMatchObject({
      ok: true, details: { outputPath, provider: "voxa3d", sha256: sha256Hex(published) },
    });
  } finally {
    await rm(workspaceDir, { recursive: true, force: true });
  }
});

it("shares the Asset Library manifest lock across Agent and Core imports", async () => {
  const { importAssetToUserLibrary: coreImport, loadLibraryManifest } = await import("@pressmake/core");
  const { importAssetToUserLibrary: agentImport } = await import("./media-tools.js");
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-shared-library-"));
  try {
    expect(agentImport).toBe(coreImport);
    await Promise.all(Array.from({ length: 12 }, (_, index) => {
      const importer = index % 2 ? agentImport : coreImport;
      return importer({ libraryDir: root, targetRelPath: `audio/sound-${index}.mp3`, bytes: Buffer.from([index + 1]) });
    }));
    expect((await loadLibraryManifest(root))?.entries).toHaveLength(12);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function makeOverBudgetSourceGlb(): Buffer {
  const { glbBuffer } = generateProceduralGlbBuffer({ preset: "crate" });
  const probe = inspectGlbBuffer(glbBuffer);
  const jsonSize = glbBuffer.readUInt32LE(12);
  const originalBinOffset = 28 + jsonSize;
  // The BIN chunk alone fills the largest runtime budget. The GLB headers and JSON
  // put the file over that budget while keeping it recoverable as an offline source.
  const bin = Buffer.alloc(GLB_RUNTIME_MAX_BYTES);
  glbBuffer.copy(bin, 0, originalBinOffset);
  const doc = JSON.parse(glbBuffer.subarray(20, 20 + jsonSize).toString("utf8"));
  doc.buffers[0].byteLength = bin.length;
  const json = Buffer.from(JSON.stringify(doc));
  const padded = Buffer.alloc((json.length + 3) & ~3, 0x20);
  json.copy(padded);
  const header = Buffer.alloc(20), binHeader = Buffer.alloc(8);
  glbBuffer.copy(header, 0, 0, 20);
  header.writeUInt32LE(28 + padded.length + bin.length, 8);
  header.writeUInt32LE(padded.length, 12);
  binHeader.writeUInt32LE(bin.length, 0);
  binHeader.writeUInt32LE(0x004e4942, 4);
  const filled = Buffer.concat([header, padded, binHeader, bin]);
  expect(inspectGlbBuffer(filled)).toMatchObject({
    valid: true, selfContained: true, triangleCount: probe.triangleCount,
  });
  expect(filled.byteLength).toBeGreaterThan(GLB_RUNTIME_MAX_BYTES);
  expect(filled.byteLength).toBeLessThanOrEqual(MAX_MODEL3D_FILE_BYTES);
  expect(assessGlbRuntimeIntake(filled, { budgetTier: "hero" }).issues).toEqual(["byte-budget"]);
  return filled;
}

it("separates provider completion from realtime intake and recovers oversized raw bytes outside shipped assets", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-model-intake-"));
  try {
    const filled = makeOverBudgetSourceGlb();
    const providerResult = {
      outcome: "completed", provider: "voxa3d", model: "textured",
      mediaType: "model/gltf-binary", providerJobId: "raw-source-job", bytes: filled,
    } as const;
    const generateModel3d = vi.fn(async () => providerResult);
    const resumeMediaOperation = vi.fn(async (_kind: string, operationId: string) => ({
      kind: "model3d", operationId, result: providerResult,
    } as const));
    const ctx = { workspaceDir: root, ops: createRestrictedWorkspaceOps(root), mode:"execute" as const,
      callbacks: { generateModel3d, resumeMediaOperation } };
    const args = {prompt:"A kart",outputPath:"assets/kart.glb", targetPolycount:10000, operationId:"fixture-oversized"};
    const rejected = await executeUnifiedHostTool(ctx,"pressmake_generate_3d_model",args);
    expect(rejected).toMatchObject({ok:false,details:{operationId:"fixture-oversized",outcome:"game_asset_budget_rejected",
      providerResultRetained:true,workspaceFileWritten:false,bytes:filled.length,readiness:{issues:["byte-budget"]}}});
    await expect(readFile(path.join(root,"assets/kart.glb"))).rejects.toMatchObject({ code:"ENOENT" });
    const resume = { operationId:args.operationId, kind:"model3d", outputPath:args.outputPath };
    expect(await executeUnifiedHostTool(ctx,"pressmake_resume_media_operation",resume)).toMatchObject({
      ok:false,details:{outcome:"game_asset_budget_rejected",readiness:{issues:["byte-budget"]}},
    });
    expect(await executeUnifiedHostTool(ctx,"pressmake_resume_media_operation",{...resume,assetUsage:"source"}))
      .toMatchObject({ok:false,text:expect.stringContaining("art-source/")});
    expect(await executeUnifiedHostTool(ctx,"pressmake_resume_media_operation",{...resume,assetUsage:"source",outputPath:"art-source/kart.glb"}))
      .toMatchObject({ok:true,details:{assetUsage:"source",runtimeVisualReviewRequired:true}});
    expect(sha256Hex(await readFile(path.join(root,"art-source/kart.glb")))).toBe(sha256Hex(filled));
    expect(generateModel3d).toHaveBeenCalledTimes(1);
  } finally { await rm(root,{recursive:true,force:true}); }
});

it("reports provider-disabled separately and keeps a resumable operation without starting a replacement", async () => {
  const workspaceDir = await mkdtemp(path.join(os.tmpdir(), "pressmake-voxa-unavailable-"));
  try {
    const response = { outcome:"unknown_outcome", provider:"voxa3d", model:"lowpoly_textured",
      errorMessage:"Voxa3D MCP text_to_3d server error (503): feature_disabled: This capability is temporarily unavailable." } as const;
    const generation = vi.fn(async () => response);
    const context = { workspaceDir, ops:createRestrictedWorkspaceOps(workspaceDir), mode:"execute" as const,
      callbacks: { generateModel3d:generation,
        resumeMediaOperation:async(_kind:string,operationId:string)=>({kind:"model3d",operationId,result:response} as const) } };
    const args = { prompt:"Kart", outputPath:"assets/kart.glb", operationId:"feature-off-receipt" };
    const submit = await executeUnifiedHostTool(context,"pressmake_generate_3d_model",args);
    const read = await executeUnifiedHostTool(context,"pressmake_resume_media_operation",{
      operationId: args.operationId, outputPath: args.outputPath, kind: "model3d",
    });
    for (const result of [submit,read]) expect(result).toMatchObject({ok:false,details:{
      operationId:args.operationId, outcome:"unknown_outcome", blockedBy:"provider_generation_disabled",
      nextStep:expect.stringContaining("Do not submit again"),
    }});
    expect(generation).toHaveBeenCalledTimes(1);
    await expect(readFile(path.join(workspaceDir,args.outputPath))).rejects.toMatchObject({code:"ENOENT"});
  } finally {await rm(workspaceDir,{recursive:true,force:true});}
});

it("checks cloud rig and named clip claims against the collected GLB on both submit and resume", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-rig-claims-"));
  try {
    for (const kind of ["static", "rig", "animated"]) {
      const bytes = kind === "static" ? generateProceduralGlbBuffer({ preset: "crate" }).glbBuffer :
        buildVoxa52BoneHumanoidGlb({ includeAnimations: kind === "animated" });
      const result = { outcome: "completed", provider: "fixture", model: "fixture", mediaType: "model/gltf-binary",
        bytes, rigged: true, animationClipMap: { idle: "idle", missing: "nonexistent" }, animationPresetApplied: "idle" } as const;
      const ctx = { workspaceDir: root, ops: createRestrictedWorkspaceOps(root), mode: "execute" as const,
        callbacks: { generateModel3d: async () => result,
          resumeMediaOperation: async (_: string, operationId: string) => ({ kind: "model3d", operationId, result } as const) } };
      for (const resume of [false, true]) {
        const outputPath = "art-source/" + kind + Number(resume) + ".glb";
        const args = { operationId: "model-" + kind, outputPath, assetUsage: "source" };
        const response = await executeUnifiedHostTool(ctx, "pressmake_asset", resume ?
          { ...args, action: "resume_media", kind: "model3d" } : { ...args, action: "generate_3d_model", prompt: "Character" });
        expect(response.ok, response.text).toBe(true);
        expect(await readFile(path.join(root, outputPath))).toEqual(bytes);
        expect(response.details?.rigged).toBe(kind !== "static");
        expect(response.details?.rigOutcome).toBe(kind === "static" ? "unverified" : "verified");
        expect(response.details?.clipMap).toEqual(kind === "animated" ? { idle: "idle" } : undefined);
        expect(response.details?.animationPresetApplied).toEqual(kind === "animated" ? "idle" : undefined);
        expect(response.details?.unverifiedClipSlots).toContain("missing");
      }
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("rejects a role mismatch before adopting a small model, and salvages the exact receipt without paying again", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-model-role-"));
  try {
    const { glbBuffer } = generateProceduralGlbBuffer({ preset: "crate" });
    const payload = {
      outcome: "completed", provider:"tripo", model:"fixture", mediaType:"model/gltf-binary",
      providerJobId:"unrigged-source", bytes:glbBuffer,
    } as const;
    const generateModel3d = vi.fn(async () => payload);
    const resumeMediaOperation = vi.fn(async (_kind: string, operationId: string) => ({
      kind: "model3d", operationId, result: payload,
    } as const));
    const ctx = { workspaceDir:root, ops:createRestrictedWorkspaceOps(root), mode:"execute" as const,
      callbacks: { generateModel3d, resumeMediaOperation } };
    const args = { operationId:"fixture-role", outputPath:"assets/hero.glb", assetProfile:"animated-humanoid" };
    expect(await executeUnifiedHostTool(ctx,"pressmake_generate_3d_model",{...args,prompt:"portrait"}))
      .toMatchObject({ok:false,details:{outcome:"game_asset_role_rejected",readiness:{issues:["missing-humanoid-rig"]}}});
    await expect(readFile(path.join(root,args.outputPath))).rejects.toMatchObject({ code:"ENOENT" });
    expect(await executeUnifiedHostTool(ctx,"pressmake_resume_media_operation",{...args,kind:"model3d"}))
      .toMatchObject({ok:false,details:{outcome:"game_asset_role_rejected"}});
    const source = "art-source/hero.glb";
    expect(await executeUnifiedHostTool(ctx,"pressmake_resume_media_operation",{
      ...args,kind:"model3d",assetUsage:"source",outputPath:source,
    })).toMatchObject({ok:true,details:{readiness:{status:"source-only"}}});
    expect(await readFile(path.join(root,source))).toEqual(glbBuffer);
    expect(await executeUnifiedHostTool(ctx,"pressmake_inspect_glb",{path:source,assetProfile:"static"}))
      .toMatchObject({ok:true,details:{readiness:{status:"eligible-for-scene-review",sceneReviewRequired:true}}});
    expect(generateModel3d).toHaveBeenCalledTimes(1);
  } finally { await rm(root,{recursive:true,force:true}); }
});

it("returns non-error pending status with elapsedSec, optional progressPct, and propagates mediaWaitBudgetMs", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-media-pending-"));
  try {
    const generateModel3d = vi.fn<NonNullable<UnifiedHostToolCallbacks["generateModel3d"]>>(async () => ({
      outcome: "pending",
      provider: "voxa3d",
      model: "textured",
      providerJobId: "task-1",
      progressPct: 62,
      elapsedMs: 90_000,
    }));
    const resumeMediaOperation = vi.fn<NonNullable<UnifiedHostToolCallbacks["resumeMediaOperation"]>>(
      async (_kind, operationId) => ({
        kind: "model3d",
        operationId,
        result: {
          outcome: "pending",
          provider: "future-sync-3d",
          model: "v1",
          providerJobId: operationId,
          elapsedMs: 120_000,
        },
      }),
    );
    const ctx = {
      workspaceDir: root,
      ops: createRestrictedWorkspaceOps(root),
      mode: "execute" as const,
      toolSurface: "unified" as const,
      mediaWaitBudgetMs: 90_000,
      callbacks: { generateModel3d, resumeMediaOperation },
    };

    const started = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "generate_3d_model",
      prompt: "Tactical soldier",
      outputPath: "art-source/soldier.glb",
      assetUsage: "source",
      operationId: "op-soldier-1",
    });
    expect(started).toMatchObject({
      ok: true,
      details: {
        operationId: "op-soldier-1",
        outputPath: "art-source/soldier.glb",
        kind: "model3d",
        outcome: "pending",
        workspaceFileWritten: false,
        progressPct: 62,
        elapsedSec: 90,
        nextStep: expect.stringContaining('assetUsage: "source"'),
      },
    });
    expect(generateModel3d).toHaveBeenCalledWith(expect.objectContaining({ waitBudgetMs: 90_000 }));

    const polled = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "resume_media",
      kind: "model3d",
      operationId: "op-soldier-1",
      outputPath: "art-source/soldier.glb",
      assetUsage: "source",
    });
    expect(polled).toMatchObject({
      ok: true,
      details: {
        operationId: "op-soldier-1",
        outcome: "pending",
        workspaceFileWritten: false,
        elapsedSec: 120,
      },
    });
    expect(polled.details?.progressPct).toBeUndefined();
    expect(resumeMediaOperation).toHaveBeenCalledWith("model3d", "op-soldier-1", undefined, {
      waitBudgetMs: 90_000,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("unifies image (with in-memory bg_remove + art direction), speech, waitSeconds defaults, conflict guard, and piggyback notices", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-unified-5kind-"));
  try {
    // 4x4 PNG with solid green border + red center sprite so in-memory bg_remove clears corners cleanly
    const rgba = new Uint8Array(4 * 4 * 4);
    for (let y = 0; y < 4; y++) {
      for (let x = 0; x < 4; x++) {
        const i = (y * 4 + x) * 4;
        const isCenter = x >= 1 && x <= 2 && y >= 1 && y <= 2;
        rgba[i] = isCenter ? 220 : 20;
        rgba[i + 1] = isCenter ? 40 : 230;
        rgba[i + 2] = 20;
        rgba[i + 3] = 255;
      }
    }
    const rawPng = encodePngRgba({ width: 4, height: 4, rgba });
    const wav = synthesizeProceduralWavBuffer({ preset: "coin" }).wavBuffer;

    const generateImage = vi.fn<NonNullable<UnifiedHostToolCallbacks["generateImage"]>>(async () => ({
      outcome: "pending",
      provider: "openai",
      model: "gpt-image-1",
      jobId: "job-img-1",
      elapsedMs: 1,
    }));
    const generateTts = vi.fn<NonNullable<UnifiedHostToolCallbacks["generateTts"]>>(async () => ({
      outcome: "pending",
      provider: "gemini",
      model: "gemini-tts",
      jobId: "job-tts-1",
      elapsedMs: 1,
    }));
    const generateModel3d = vi.fn<NonNullable<UnifiedHostToolCallbacks["generateModel3d"]>>(async () => ({
      outcome: "pending",
      provider: "voxa3d",
      model: "textured",
      jobId: "job-3d-1",
      elapsedMs: 0,
    }));
    const pendingNotices: Array<{
      jobId: string;
      projectId: string;
      kind: "image";
      operationId: string;
      outputPath: string;
      outcome: "completed";
      provider: string;
      model: string;
      settledAt: string;
      version: number;
    }> = [];
    const drainMediaReadyNotices = vi.fn(() => pendingNotices.splice(0));
    const resumeMediaOperation = vi.fn<NonNullable<UnifiedHostToolCallbacks["resumeMediaOperation"]>>(
      async (kind, operationId) => {
        if (kind === "image") {
          return {
            kind: "image",
            operationId,
            collectionOptions: {
              outputPath: "assets/hero.png",
              transparentBackground: true,
              appliedArtDirection: true,
              expectedOutputBaseHash: null,
            },
            result: {
              outcome: "completed",
              provider: "openai",
              model: "gpt-image-1",
              mediaType: "image/png",
              bytesBase64: rawPng.toString("base64"),
              costUsd: 0.04,
            },
          };
        }
        return {
          kind: "speech",
          operationId,
          collectionOptions: { outputPath: "assets/vo/intro.wav", expectedOutputBaseHash: null },
          result: {
            outcome: "completed",
            provider: "gemini",
            model: "gemini-tts",
            voice: "Leda",
            mediaType: "audio/wav",
            bytesBase64: wav.toString("base64"),
            sampleRate: 22050,
            durationSec: 0.4,
            costUsd: 0.01,
          },
        };
      },
    );

    const ctx = {
      workspaceDir: root,
      ops: createRestrictedWorkspaceOps(root),
      mode: "execute" as const,
      toolSurface: "unified" as const,
      mediaAsyncDefaults: true,
      callbacks: {
        generateImage,
        generateTts,
        generateModel3d,
        resumeMediaOperation,
        drainMediaReadyNotices,
      },
    };

    // 1. model3d defaults to waitBudgetMs: 0 under mediaAsyncDefaults
    const m3d = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "generate_3d_model",
      prompt: "Sci-fi crate",
      outputPath: "assets/crate.glb",
      operationId: "op-3d-zero",
    });
    expect(m3d).toMatchObject({ ok: true, details: { outcome: "pending", kind: "model3d" } });
    expect(generateModel3d).toHaveBeenCalledWith(expect.objectContaining({ waitBudgetMs: 0 }));

    // 2. image with explicit waitSeconds: 0 returns pending without writing raw file, then resumes with in-memory bg_remove!
    const imgStart = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "generate_image",
      prompt: "Hero sprite",
      outputPath: "assets/hero.png",
      transparentBackground: true,
      operationId: "op-img-1",
      waitSeconds: 0,
    });
    expect(imgStart).toMatchObject({ ok: true, details: { outcome: "pending", kind: "image", workspaceFileWritten: false } });
    expect(generateImage).toHaveBeenCalledWith(expect.objectContaining({ waitBudgetMs: 0 }));
    await expect(readFile(path.join(root, "assets/hero.png"))).rejects.toMatchObject({ code: "ENOENT" });

    // Simulate background image job finishing while agent continues calling other tools
    pendingNotices.push({
      jobId: "job-img-1",
      projectId: "proj-test",
      kind: "image",
      operationId: "op-img-1",
      outputPath: "assets/hero.png",
      outcome: "completed",
      provider: "openai",
      model: "gpt-image-1",
      settledAt: new Date().toISOString(),
      version: 1,
    });

    // 3. Unrelated tool call receives piggyback notice separately in result.notices while result.text stays pure JSON
    const listed = await executeUnifiedHostTool(ctx, "pressmake_asset", { action: "library_search" });
    expect(listed.ok).toBe(true);
    expect(() => JSON.parse(listed.text)).not.toThrow();
    expect(listed.notices).toHaveLength(1);
    expect(listed.notices?.[0]).toContain("op-img-1");

    // 4. resume_media defaults to waitBudgetMs: 0 and runs in-memory bg_remove + persists appliedArtDirection + returns inline preview!
    const imgDone = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "resume_media",
      kind: "image",
      operationId: "op-img-1",
      outputPath: "assets/hero.png",
    });
    expect(imgDone).toMatchObject({
      ok: true,
      details: {
        outcome: "completed",
        kind: "image",
        appliedArtDirection: true,
        backgroundRemoved: true,
      },
    });
    expect(imgDone.images).toHaveLength(1);
    expect(resumeMediaOperation).toHaveBeenCalledWith("image", "op-img-1", undefined, { waitBudgetMs: 0 });
    const writtenImg = decodeImageRgba(await readFile(path.join(root, "assets/hero.png")));
    expect(writtenImg.rgba[3]).toBe(0); // Top-left corner background removed in memory before write!
    expect(writtenImg.rgba[(1 * 4 + 1) * 4 + 3]).toBe(255); // Center sprite preserved!

    // 5. Late-overwrite guard catches modified target file on resume
    await writeFile(path.join(root, "assets/hero.png"), Buffer.from("user-edited-bytes"));
    const conflict = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "resume_media",
      kind: "image",
      operationId: "op-img-1",
      outputPath: "assets/hero.png",
    });
    expect(conflict).toMatchObject({
      ok: false,
      details: { outcome: "destination_modified_conflict", workspaceFileWritten: false },
    });

    // 6. speech waitSeconds: 0 -> resume_media(kind: "speech")
    const ttsStart = await executeUnifiedHostTool(ctx, "pressmake_audio", {
      action: "tts",
      text: "Mission ready",
      outputPath: "assets/vo/intro.wav",
      operationId: "op-tts-1",
      waitSeconds: 0,
    });
    expect(ttsStart).toMatchObject({ ok: true, details: { outcome: "pending", kind: "speech" } });
    const ttsDone = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "resume_media",
      kind: "speech",
      operationId: "op-tts-1",
      outputPath: "assets/vo/intro.wav",
      waitSeconds: 10,
    });
    expect(ttsDone).toMatchObject({ ok: true, details: { outcome: "completed", kind: "speech", voice: "Leda" } });
    expect(resumeMediaOperation).toHaveBeenLastCalledWith("speech", "op-tts-1", undefined, { waitBudgetMs: 10_000 });
    expect(await readFile(path.join(root, "assets/vo/intro.wav"))).toEqual(wav);

    // 7. Invalid waitSeconds fails fast
    const badWait = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "resume_media",
      kind: "speech",
      operationId: "op-tts-1",
      outputPath: "assets/vo/intro.wav",
      waitSeconds: 120,
    });
    expect(badWait.ok).toBe(false);
    expect(badWait.text).toContain("waitSeconds");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("auto-infers assetUsage='source' when writing 3D models under art-source/ without explicit assetUsage", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-art-source-infer-"));
  try {
    const oversized = makeOverBudgetSourceGlb();

    const providerResult = {
      outcome: "completed" as const,
      bytes: oversized,
      mediaType: "model/gltf-binary" as const,
      provider: "voxa3d",
      model: "sculpt",
      costUsd: 0.2,
    };
    const persisted = new Map<string, any>();
    const generateModel3d = vi.fn(async (args: any) => {
      persisted.set(args.operationId, args.collectionOptions);
      return providerResult;
    });
    const resumeMediaOperation = vi.fn(async (_kind: string, operationId: string) => ({
      kind: "model3d" as const,
      operationId,
      collectionOptions: persisted.get(operationId),
      result: providerResult,
    }));
    const ctx = {
      workspaceDir: root,
      ops: createRestrictedWorkspaceOps(root),
      mode: "execute" as const,
      callbacks: { generateModel3d, resumeMediaOperation },
    };

    // Windows-style input is normalized before intake and persistence.
    const directSource = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "generate_3d_model",
      prompt: "Chibi corgi brawler raw master",
      outputPath: "art-source\\corgi_raw.glb",
      operationId: "op-art-source-direct",
    });
    expect(directSource.ok, directSource.text).toBe(true);
    expect(directSource.details).toMatchObject({ outcome: "completed", assetUsage: "source", outputPath: "art-source/corgi_raw.glb" });
    expect(sha256Hex(await readFile(path.join(root, "art-source/corgi_raw.glb")))).toBe(sha256Hex(oversized));
    const unsafeOutput = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "generate_3d_model",
      prompt: "Reject traversal",
      outputPath: "art-source\\..\\outside.glb",
    });
    expect(unsafeOutput).toMatchObject({ ok: false, text: expect.stringContaining("unsafe segment") });

    // 2. Failed realtime attempt at assets/ -> resume_media to art-source/ WITHOUT assetUsage -> auto-infers "source"!
    const realtimeReject = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "generate_3d_model",
      prompt: "Chibi husky brawler",
      outputPath: "assets/models/husky.glb",
      operationId: "op-realtime-then-source",
    });
    expect(realtimeReject.ok).toBe(false);
    expect(realtimeReject.details).toMatchObject({ outcome: "game_asset_budget_rejected", readiness: { issues: ["byte-budget"] } });

    const recoveredToSource = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "resume_media",
      kind: "model3d",
      operationId: "op-realtime-then-source",
      outputPath: "art-source\\husky_raw.glb",
    });
    expect(recoveredToSource.ok, recoveredToSource.text).toBe(true);
    expect(recoveredToSource.details).toMatchObject({ outcome: "completed", assetUsage: "source", outputPath: "art-source/husky_raw.glb" });
    expect(sha256Hex(await readFile(path.join(root, "art-source/husky_raw.glb")))).toBe(sha256Hex(oversized));

    // 3. Explicit assetUsage: "realtime" under art-source/ is still honored (rejects oversized GLB)
    const explicitRealtime = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "generate_3d_model",
      prompt: "Explicit realtime check",
      outputPath: "art-source/strict_rt.glb",
      assetUsage: "realtime",
      operationId: "op-explicit-rt",
    });
    expect(explicitRealtime.ok).toBe(false);
    expect(explicitRealtime.details).toMatchObject({ outcome: "game_asset_budget_rejected", readiness: { issues: ["byte-budget"] } });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function makeMp3Fixture(payloadBytes = 4170): Buffer {
  const id3 = Buffer.from([0x49, 0x44, 0x33, 0x03, 0, 0, 0, 0, 0, 0]);
  const frameHeader = Buffer.from([0xff, 0xfb, 0x90, 0x00]);
  const frameBytes = 417;
  const bytes = Buffer.alloc(id3.length + Math.max(1, Math.round(payloadBytes / frameBytes)) * frameBytes);
  bytes.set(id3);
  for (let offset = id3.length; offset < bytes.length; offset += frameBytes) bytes.set(frameHeader, offset);
  return bytes;
}

it("aligns ready notice outputPath to mediaType and auto-normalizes mismatched resume_media audio extensions safely", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-audio-ext-align-"));
  try {
    const mp3Bytes = makeMp3Fixture();
    const ops = createRestrictedWorkspaceOps(root);
    const notices = [
      {
        jobId: "job-sfx-mp3",
        projectId: "proj-align",
        kind: "sfx" as const,
        operationId: "op-sfx-mp3",
        outputPath: "assets/audio/boost.wav",
        mediaType: "audio/mpeg",
        outcome: "completed" as const,
        provider: "elevenlabs",
        model: "sound_generation",
        settledAt: new Date().toISOString(),
        version: 1,
      },
      {
        jobId: "job-img-webp",
        projectId: "proj-align",
        kind: "image" as const,
        operationId: "op-img-webp",
        outputPath: "assets/ui/icon.png",
        mediaType: "image/webp",
        outcome: "completed" as const,
        provider: "gemini",
        model: "imagen",
        settledAt: new Date().toISOString(),
        version: 2,
      },
    ];
    const resumeMediaOperation = vi.fn<NonNullable<UnifiedHostToolCallbacks["resumeMediaOperation"]>>(
      async (_kind, operationId) => ({
        kind: "sfx",
        operationId,
        result: {
          outcome: "completed",
          provider: "elevenlabs",
          model: "sound_generation",
          bytesBase64: mp3Bytes.toString("base64"),
          mediaType: "audio/mpeg",
          sampleRate: 44100,
          durationSec: 1.2,
          costUsd: 0.01,
        },
      }),
    );
    const ctx = {
      workspaceDir: root,
      ops,
      mode: "execute" as const,
      toolSurface: "unified" as const,
      callbacks: {
        drainMediaReadyNotices: () => notices.splice(0),
        resumeMediaOperation,
      },
    };

    // 1. Piggyback ready notice automatically aligns .wav -> .mp3 and .png -> .webp
    const peek = await executeUnifiedHostTool(ctx, "pressmake_asset", { action: "library_search" });
    expect(peek.ok).toBe(true);
    const noticeText = peek.notices?.join("\n") ?? "";
    expect(noticeText).toContain('outputPath: "assets/audio/boost.mp3"');
    expect(noticeText).not.toContain('outputPath: "assets/audio/boost.wav"');
    expect(noticeText).toContain('outputPath: "assets/ui/icon.webp"');
    expect(noticeText).not.toContain('outputPath: "assets/ui/icon.png"');

    // 2. Even if caller passes .wav to resume_media for audio/mpeg, auto-normalize to .mp3 and write safely
    const resumed = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "resume_media",
      kind: "sfx",
      operationId: "op-sfx-mp3",
      outputPath: "assets/audio/boost.wav",
    });
    expect(resumed.ok, resumed.text).toBe(true);
    expect(resumed.details).toMatchObject({
      outcome: "completed",
      kind: "sfx",
      mediaType: "audio/mpeg",
      outputPath: "assets/audio/boost.mp3",
      normalizedFrom: "assets/audio/boost.wav",
      note: expect.stringContaining("assets/audio/boost.mp3"),
    });
    expect(await readFile(path.join(root, "assets/audio/boost.mp3"))).toEqual(mp3Bytes);
    await expect(readFile(path.join(root, "assets/audio/boost.wav"))).rejects.toMatchObject({ code: "ENOENT" });

    // 3. Guard: never silently overwrite an existing file at the normalized .mp3 target
    const existingBytes = Buffer.from("user-authored-track");
    await ops.writeBytes("assets/audio/existing.mp3", existingBytes);
    const conflict = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "resume_media",
      kind: "sfx",
      operationId: "op-sfx-mp3",
      outputPath: "assets/audio/existing.wav",
    });
    expect(conflict).toMatchObject({
      ok: false,
      details: {
        outcome: "destination_modified_conflict",
        outputPath: "assets/audio/existing.mp3",
        workspaceFileWritten: false,
      },
    });
    expect(await readFile(path.join(root, "assets/audio/existing.mp3"))).toEqual(existingBytes);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("surfaces plan-restricted HTTP 402 music degradation guidance in failure notices and resume_media without retry loops", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-music-402-"));
  try {
    const ops = createRestrictedWorkspaceOps(root);
    const failureMessage = "ElevenLabs music generation failed (HTTP 402): subscription_required";
    const notices = [
      {
        jobId: "job-bgm-402",
        projectId: "proj-402",
        kind: "music" as const,
        operationId: "op-bgm-402",
        outputPath: "assets/audio/arena.mp3",
        outcome: "failed" as const,
        provider: "elevenlabs",
        model: "music_v1",
        errorMessage: failureMessage,
        settledAt: new Date().toISOString(),
        version: 1,
      },
    ];
    const failedOutcome = {
      outcome: "failed" as const,
      provider: "elevenlabs",
      model: "music_v1",
      retryable: false,
      errorMessage: failureMessage,
    };
    const ctx = {
      workspaceDir: root,
      ops,
      mode: "execute" as const,
      toolSurface: "unified" as const,
      callbacks: {
        drainMediaReadyNotices: () => notices.splice(0),
        generateMusic: vi.fn(async () => failedOutcome),
        resumeMediaOperation: vi.fn(async (_kind: unknown, operationId: string) => ({
          kind: "music" as const,
          operationId,
          result: failedOutcome,
        })),
      },
    };

    // 1. Failure notice explicitly tells the model NOT to call resume_media and to use procedural BGM / WebAudio
    const peek = await executeUnifiedHostTool(ctx, "pressmake_asset", { action: "library_search" });
    const noticeText = peek.notices?.join("\n") ?? "";
    expect(noticeText).toContain("provider_plan_restricted");
    expect(noticeText).toContain("Do NOT call resume_media");
    expect(noticeText).toContain("procedural");

    // 2. Direct music submit still reports ok: false with structured degradation guidance
    const direct = await executeUnifiedHostTool(ctx, "pressmake_audio", {
      action: "music",
      prompt: "Energetic stadium synthwave loop",
      outputPath: "assets/audio/arena.mp3",
      operationId: "op-bgm-402",
    });
    expect(direct).toMatchObject({
      ok: false,
      details: {
        outcome: "failed",
        workspaceFileWritten: false,
        blockedBy: "provider_plan_restricted",
        retryable: false,
        capabilityDegraded: true,
        fallbackAction: "procedural_bgm_or_webaudio",
        nextStep: expect.stringContaining("Do NOT call resume_media"),
      },
    });

    // 3. Mistakenly calling resume_media on the already 402-failed music task returns structured degradation cleanly
    const resumed = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "resume_media",
      kind: "music",
      operationId: "op-bgm-402",
      outputPath: "assets/audio/arena.mp3",
    });
    expect(resumed).toMatchObject({
      ok: true,
      details: {
        outcome: "failed",
        workspaceFileWritten: false,
        blockedBy: "provider_plan_restricted",
        retryable: false,
        capabilityDegraded: true,
        fallbackAction: "procedural_bgm_or_webaudio",
        nextStep: expect.stringContaining("procedural"),
      },
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("supports optional limit on asset.library_search and enforces 1..50 bounds", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-lib-limit-"));
  try {
    const ops = createRestrictedWorkspaceOps(root);
    const wav = makeWavFixture("sfx");
    for (let i = 1; i <= 5; i++) {
      await ops.writeBytes(`assets/audio/sfx-${i}.wav`, wav);
    }
    const ctx = { workspaceDir: root, ops, mode: "execute" as const, toolSurface: "unified" as const };

    const allRes = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "library_search",
      kind: "audio",
    });
    expect(allRes.ok).toBe(true);
    expect(JSON.parse(allRes.text).count).toBe(5);

    const limitedRes = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "library_search",
      kind: "audio",
      limit: 2,
    });
    expect(limitedRes.ok, limitedRes.text).toBe(true);
    const limitedJson = JSON.parse(limitedRes.text) as { count: number; items: unknown[] };
    expect(limitedJson.count).toBe(2);
    expect(limitedJson.items).toHaveLength(2);

    const zeroRes = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "library_search",
      limit: 0,
    });
    expect(zeroRes.ok).toBe(false);
    expect(zeroRes.text).toContain("/limit");

    const hugeRes = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "library_search",
      limit: 51,
    });
    expect(hugeRes.ok).toBe(false);
    expect(hugeRes.text).toContain("/limit");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function buildSelfContainedVehicleTestGlb(kind: "fused-open-wheel" | "closed-body-block"): Buffer {
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  const partStarts: number[] = [];

  const addBox = (minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number, sub = 4) => {
    partStarts.push(positions.length / 3);
    const addQuad = (p0: number[], p1: number[], p2: number[], p3: number[], n: number[]) => {
      for (let a = 0; a < sub; a++) {
        for (let b = 0; b < sub; b++) {
          const u0 = a / sub, u1 = (a + 1) / sub, v0 = b / sub, v1 = (b + 1) / sub;
          const lerp = (u: number, v: number) => [
            (1 - u) * (1 - v) * p0[0]! + u * (1 - v) * p1[0]! + u * v * p2[0]! + (1 - u) * v * p3[0]!,
            (1 - u) * (1 - v) * p0[1]! + u * (1 - v) * p1[1]! + u * v * p2[1]! + (1 - u) * v * p3[1]!,
            (1 - u) * (1 - v) * p0[2]! + u * (1 - v) * p1[2]! + u * v * p2[2]! + (1 - u) * v * p3[2]!,
          ];
          const base = positions.length / 3;
          const pts: Array<[number[], number, number]> = [
            [lerp(u0, v0), u0, v0],
            [lerp(u1, v0), u1, v0],
            [lerp(u1, v1), u1, v1],
            [lerp(u0, v1), u0, v1],
          ];
          for (const [q, uu, vv] of pts) {
            positions.push(q[0]!, q[1]!, q[2]!);
            normals.push(n[0]!, n[1]!, n[2]!);
            uvs.push(uu, vv);
          }
          indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
        }
      }
    };
    addQuad([maxX, minY, maxZ], [maxX, minY, minZ], [maxX, maxY, minZ], [maxX, maxY, maxZ], [1, 0, 0]);
    addQuad([minX, minY, minZ], [minX, minY, maxZ], [minX, maxY, maxZ], [minX, maxY, minZ], [-1, 0, 0]);
    addQuad([minX, maxY, maxZ], [maxX, maxY, maxZ], [maxX, maxY, minZ], [minX, maxY, minZ], [0, 1, 0]);
    addQuad([minX, minY, minZ], [maxX, minY, minZ], [maxX, minY, maxZ], [minX, minY, maxZ], [0, -1, 0]);
    addQuad([minX, minY, maxZ], [maxX, minY, maxZ], [maxX, maxY, maxZ], [minX, maxY, maxZ], [0, 0, 1]);
    addQuad([maxX, minY, minZ], [minX, minY, minZ], [minX, maxY, minZ], [maxX, maxY, minZ], [0, 0, -1]);
  };

  const addCylX = (x0: number, x1: number, cy: number, cz: number, r: number, segs = 32, rings = 6) => {
    partStarts.push(positions.length / 3);
    const base = positions.length / 3;
    for (let rx = 0; rx <= rings; rx++) {
      const t = rx / rings;
      const x = x0 + (x1 - x0) * t;
      for (let s = 0; s < segs; s++) {
        const th = (s / segs) * Math.PI * 2;
        const ny = Math.sin(th);
        const nz = Math.cos(th);
        positions.push(x, cy + ny * r, cz + nz * r);
        normals.push(0, ny, nz);
        uvs.push(s / segs, t);
      }
    }
    for (let rx = 0; rx < rings; rx++) {
      for (let s = 0; s < segs; s++) {
        const sn = (s + 1) % segs;
        const a = base + rx * segs + s;
        const b = base + rx * segs + sn;
        const c = base + (rx + 1) * segs + s;
        const d = base + (rx + 1) * segs + sn;
        indices.push(a, c, b, b, c, d);
      }
    }
    return base;
  };

  if (kind === "closed-body-block") {
    addBox(-0.96, 0.0, -1.65, 0.96, 1.0, 1.65, 8);
  } else {
    addBox(-0.42, 0.14, -1.45, 0.42, 1.02, 1.45, 5);
    addBox(-0.64, 0.16, -0.44, -0.40, 0.56, 0.50, 4);
    addBox(0.40, 0.16, -0.44, 0.64, 0.56, 0.50, 4);
    const frontAxle = addCylX(-0.59, 0.59, 0.31, -0.82, 0.05, 16, 6);
    const rearAxle = addCylX(-0.65, 0.65, 0.33, 0.88, 0.05, 16, 6);
    const fl = addCylX(-0.88, -0.56, 0.31, -0.82, 0.31, 32, 6);
    const fr = addCylX(0.56, 0.88, 0.31, -0.82, 0.31, 32, 6);
    const rl = addCylX(-0.96, -0.62, 0.33, 0.88, 0.33, 32, 6);
    const rr = addCylX(0.62, 0.96, 0.33, 0.88, 0.33, 32, 6);
    // Fuse chassis, sidepods, and axles together.
    for (let i = 1; i < 5; i++) indices.push(0, partStarts[i]!, 1);
    // Connect each wheel's inner hub center concentrically to its axle end ring (r = 0.05m <= 0.16R)
    // and bridge the inner hub center radially to the wheel's inner sidewall ring inside the wheel.
    const weldWheelHub = (
      axleRingStart: number,
      wheelBase: number,
      hubX: number,
      cy: number,
      cz: number,
      isLeft: boolean,
    ) => {
      const hubCenter = positions.length / 3;
      positions.push(hubX, cy, cz);
      normals.push(isLeft ? 1 : -1, 0, 0);
      uvs.push(0.5, 0.5);
      // Inner wheel cylinder ring is rx=6 for left wheels (x = x1 = -0.56/-0.62), rx=0 for right wheels (x = x0 = +0.56/+0.62).
      const innerRingStart = wheelBase + (isLeft ? 6 * 32 : 0);
      for (let s = 0; s < 32; s++) {
        const a = innerRingStart + s;
        const b = innerRingStart + ((s + 1) % 32);
        if (isLeft) indices.push(hubCenter, a, b);
        else indices.push(hubCenter, b, a);
      }
      for (let s = 0; s < 16; s++) {
        const a = axleRingStart + s;
        const b = axleRingStart + ((s + 1) % 16);
        if (isLeft) indices.push(a, hubCenter, b);
        else indices.push(a, b, hubCenter);
      }
    };
    weldWheelHub(frontAxle, fl, -0.60, 0.31, -0.82, true);
    weldWheelHub(frontAxle + 6 * 16, fr, 0.60, 0.31, -0.82, false);
    weldWheelHub(rearAxle, rl, -0.66, 0.33, 0.88, true);
    weldWheelHub(rearAxle + 6 * 16, rr, 0.66, 0.33, 0.88, false);
  }

  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < positions.length; i += 3) {
    minX = Math.min(minX, positions[i]!); maxX = Math.max(maxX, positions[i]!);
    minY = Math.min(minY, positions[i + 1]!); maxY = Math.max(maxY, positions[i + 1]!);
    minZ = Math.min(minZ, positions[i + 2]!); maxZ = Math.max(maxZ, positions[i + 2]!);
  }

  const rgba = new Uint8Array(16 * 16 * 4);
  for (let i = 0; i < 16 * 16; i++) {
    rgba[i * 4] = 220;
    rgba[i * 4 + 1] = 48;
    rgba[i * 4 + 2] = 42;
    rgba[i * 4 + 3] = 255;
  }
  const pngBuf = encodePngRgba({ width: 16, height: 16, rgba });

  const posBuf = Buffer.from(new Float32Array(positions).buffer);
  const normBuf = Buffer.from(new Float32Array(normals).buffer);
  const uvBuf = Buffer.from(new Float32Array(uvs).buffer);
  const idxBuf = Buffer.from(new Uint32Array(indices).buffer);
  const pad4 = (b: Buffer) => Buffer.concat([b, Buffer.alloc((4 - (b.length % 4)) % 4)]);
  const chunks = [posBuf, normBuf, uvBuf, idxBuf, pngBuf];
  const views: Array<{ buffer: number; byteOffset: number; byteLength: number }> = [];
  const padded: Buffer[] = [];
  let offset = 0;
  for (const ch of chunks) {
    views.push({ buffer: 0, byteOffset: offset, byteLength: ch.length });
    const p = pad4(ch);
    padded.push(p);
    offset += p.length;
  }
  const bin = Buffer.concat(padded);
  const jsonText = Buffer.from(JSON.stringify({
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ name: kind === "closed-body-block" ? "ClosedBlock" : "FusedOpenKart", mesh: 0 }],
    meshes: [{
      name: kind === "closed-body-block" ? "ClosedBlock" : "FusedOpenKart",
      primitives: [{
        attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 },
        indices: 3,
        material: 0,
      }],
    }],
    materials: [{
      name: "kart_paint",
      pbrMetallicRoughness: {
        baseColorTexture: { index: 0 },
        metallicFactor: 0.25,
        roughnessFactor: 0.45,
      },
    }],
    textures: [{ source: 0 }],
    images: [{ bufferView: 4, mimeType: "image/png" }],
    buffers: [{ byteLength: bin.length }],
    bufferViews: views,
    accessors: [
      { bufferView: 0, componentType: 5126, count: positions.length / 3, type: "VEC3", min: [minX, minY, minZ], max: [maxX, maxY, maxZ] },
      { bufferView: 1, componentType: 5126, count: normals.length / 3, type: "VEC3" },
      { bufferView: 2, componentType: 5126, count: uvs.length / 2, type: "VEC2" },
      { bufferView: 3, componentType: 5125, count: indices.length, type: "SCALAR" },
    ],
  }));
  const jsonPad = Buffer.alloc((4 - (jsonText.length % 4)) % 4, 0x20);
  const jsonChunk = Buffer.concat([jsonText, jsonPad]);
  const header = Buffer.alloc(20);
  header.write("glTF", 0, "ascii");
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(20 + jsonChunk.length + 8 + bin.length, 8);
  header.writeUInt32LE(jsonChunk.length, 12);
  header.writeUInt32LE(0x4e4f534a, 16);
  const binHeader = Buffer.alloc(8);
  binHeader.writeUInt32LE(bin.length, 0);
  binHeader.writeUInt32LE(0x004e4942, 4);
  return Buffer.concat([header, jsonChunk, binHeader, bin]);
}

it("auto-separates fused open-wheel articulated-vehicle GLBs via cylindrical fallback in host-tools intake and rejects closed blocks fail-closed", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-host-cyl-wheels-"));
  try {
    const fusedKart = buildSelfContainedVehicleTestGlb("fused-open-wheel");
    const beforeTexShas = inspectGlbTextureAudit(fusedKart).map((t) => t.sha256);
    expect(beforeTexShas.length).toBe(1);
    expect(assessGlbRuntimeIntake(fusedKart, { profile: "articulated-vehicle" }).issues).toContain("missing-independent-wheels");

    const ops = createRestrictedWorkspaceOps(root);
    const okCtx = {
      workspaceDir: root,
      ops,
      mode: "execute" as const,
      toolSurface: "unified" as const,
      callbacks: {
        generateModel3d: vi.fn(async () => ({
          outcome: "completed" as const,
          bytes: fusedKart,
          mediaType: "model/gltf-binary" as const,
          provider: "voxa3d",
          model: "textured",
          costUsd: 0.2,
        })),
      },
    };

    const okRes = await executeUnifiedHostTool(okCtx, "pressmake_asset", {
      action: "generate_3d_model",
      prompt: "Open-wheel racing kart with four exposed wheels",
      assetProfile: "articulated-vehicle",
      outputPath: "assets/models/hero-kart.glb",
      operationId: "op-fused-open-kart",
    });
    expect(okRes.ok, okRes.text).toBe(true);
    expect(okRes.details).toMatchObject({
      outcome: "completed",
      outputPath: "assets/models/hero-kart.glb",
      readiness: {
        profile: "articulated-vehicle",
        status: "eligible-for-scene-review",
        issues: [],
        actual: { wheelNodes: 4 },
      },
    });

    const written = await readFile(path.join(root, "assets/models/hero-kart.glb"));
    expect(inspectGlbDracoCoverage(written).fullCoverage).toBe(true);
    expect(inspectGlbTextureAudit(written).map((t) => t.sha256)).toEqual(beforeTexShas);
    const writtenReport = await inspectGlbBufferAsync(written);
    const rigMeta = inspectGlbRigMetadata(written, "vehicle_prop", writtenReport);
    expect(rigMeta.rigStatus).toBe("articulated-wheels");
    expect(rigMeta.wheelNodes).toEqual(["Wheel_FL", "Wheel_FR", "Wheel_RL", "Wheel_RR"]);
    expect(
      assessGlbRuntimeIntake(written, { profile: "articulated-vehicle", inspection: writtenReport }).status,
    ).toBe("eligible-for-scene-review");

    // Negative control: solid closed-body block MUST fail closed and NEVER be written to assets/models/.
    const closedBlock = buildSelfContainedVehicleTestGlb("closed-body-block");
    const badCtx = {
      workspaceDir: root,
      ops,
      mode: "execute" as const,
      toolSurface: "unified" as const,
      callbacks: {
        generateModel3d: vi.fn(async () => ({
          outcome: "completed" as const,
          bytes: closedBlock,
          mediaType: "model/gltf-binary" as const,
          provider: "voxa3d",
          model: "textured",
          costUsd: 0.2,
        })),
      },
    };
    const badRes = await executeUnifiedHostTool(badCtx, "pressmake_asset", {
      action: "generate_3d_model",
      prompt: "Closed boxy vehicle block",
      assetProfile: "articulated-vehicle",
      outputPath: "assets/models/closed-block.glb",
      operationId: "op-closed-block",
    });
    expect(badRes.ok).toBe(false);
    expect(badRes.details).toMatchObject({
      outcome: "game_asset_role_rejected",
      workspaceFileWritten: false,
      readiness: {
        profile: "articulated-vehicle",
        status: "source-only",
        issues: expect.arrayContaining(["missing-independent-wheels"]),
      },
    });
    await expect(readFile(path.join(root, "assets/models/closed-block.glb"))).rejects.toMatchObject({ code: "ENOENT" });

    // Round 3 P1-5: Unknown optional & required primitive extensions MUST fail closed BEFORE
    // optimizeGlbZeroBlender strips them — never writing a stripped runtime GLB, and preserving
    // byte-identical original GLB when recovered with assetUsage="source".
    const injectPrimExt = (raw: Buffer, extName: string, required: boolean): Buffer => {
      const jsonLen = raw.readUInt32LE(12);
      const json = JSON.parse(raw.subarray(20, 20 + jsonLen).toString("utf8")) as {
        extensionsUsed?: string[];
        extensionsRequired?: string[];
        meshes: Array<{ primitives: Array<{ extensions?: Record<string, unknown> }> }>;
      };
      json.extensionsUsed = [...(json.extensionsUsed ?? []), extName];
      if (required) json.extensionsRequired = [...(json.extensionsRequired ?? []), extName];
      json.meshes[0]!.primitives[0]!.extensions = {
        ...(json.meshes[0]!.primitives[0]!.extensions ?? {}),
        [extName]: { custom: true },
      };
      const nextJsonBuf = Buffer.from(JSON.stringify(json));
      const jsonPad = Buffer.alloc((4 - (nextJsonBuf.length % 4)) % 4, 0x20);
      const nextJsonChunk = Buffer.concat([nextJsonBuf, jsonPad]);
      const binSection = raw.subarray(20 + jsonLen);
      const header = Buffer.alloc(20);
      header.write("glTF", 0, "ascii");
      header.writeUInt32LE(2, 4);
      header.writeUInt32LE(20 + nextJsonChunk.length + binSection.length, 8);
      header.writeUInt32LE(nextJsonChunk.length, 12);
      header.writeUInt32LE(0x4e4f534a, 16);
      return Buffer.concat([header, nextJsonChunk, binSection]);
    };

    for (const [label, extName, required] of [
      ["opt", "VENDOR_host_opt_ext", false],
      ["req", "VENDOR_host_req_ext", true],
    ] as const) {
      const extKart = injectPrimExt(fusedKart, extName, required);
      const opId = `op-ext-${label}`;
      const extProviderResult = {
        outcome: "completed" as const,
        bytes: extKart,
        mediaType: "model/gltf-binary" as const,
        provider: "voxa3d",
        model: "textured",
        costUsd: 0.2,
      };
      const extCtx = {
        workspaceDir: root,
        ops,
        mode: "execute" as const,
        toolSurface: "unified" as const,
        callbacks: {
          generateModel3d: vi.fn(async () => extProviderResult),
          resumeMediaOperation: vi.fn(async (_kind: string, operationId: string) => ({
            kind: "model3d" as const,
            operationId,
            result: extProviderResult,
          })),
        },
      };
      const rtRes = await executeUnifiedHostTool(extCtx, "pressmake_asset", {
        action: "generate_3d_model",
        prompt: "Open-wheel kart with custom primitive extension",
        assetProfile: "articulated-vehicle",
        outputPath: `assets/models/ext-${label}.glb`,
        operationId: opId,
      });
      expect(rtRes.ok, rtRes.text).toBe(false);
      expect(rtRes.details).toMatchObject({
        outcome: "game_asset_role_rejected",
        workspaceFileWritten: false,
        providerResultRetained: true,
        unsupportedExtension: extName,
        extensionReason: `unsupported-primitive-extension:${extName}`,
      });
      await expect(readFile(path.join(root, `assets/models/ext-${label}.glb`))).rejects.toMatchObject({ code: "ENOENT" });

      // Recovering the retained receipt to art-source/ writes exact untouched original bytes with extension intact.
      const srcRes = await executeUnifiedHostTool(extCtx, "pressmake_asset", {
        action: "resume_media",
        kind: "model3d",
        operationId: opId,
        assetUsage: "source",
        outputPath: `art-source/ext-${label}.glb`,
      });
      expect(srcRes.ok, srcRes.text).toBe(true);
      const recovered = await readFile(path.join(root, `art-source/ext-${label}.glb`));
      expect(recovered.equals(extKart)).toBe(true);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

it("registers and executes compile_environment_asset end-to-end with strict-original auto-lock, stream events, and workspace path-escape guards", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pressmake-env-tool-"));
  const workspaceDir = path.join(tempRoot, "ws");
  const outsideDir = path.join(tempRoot, "outside");
  try {
    await mkdir(path.join(workspaceDir, "assets"), { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    const ops = createRestrictedWorkspaceOps(workspaceDir);

    // 1. Unified schema registration: present in execute mode, absent in plan mode, matching Codex unified specs
    const execSpecs = buildUnifiedHostTools({ mode: "execute", engineId: "three-3d", callbacks: {} });
    const codexExecSpecs = buildCodexDynamicToolSpecs({ mode: "execute", engineId: "three-3d", toolSurface: "unified", callbacks: {} });
    expect(codexExecSpecs).toEqual(execSpecs);
    const assetExecSpec = execSpecs.find((s) => s.name === "pressmake_asset")!;
    const execActions = ((assetExecSpec.inputSchema.properties as Record<string, { enum?: string[] }>).action?.enum) ?? [];
    expect(execActions).toContain("compile_environment_asset");

    const planSpecs = buildUnifiedHostTools({ mode: "plan", engineId: "three-3d", callbacks: {} });
    const assetPlanSpec = planSpecs.find((s) => s.name === "pressmake_asset")!;
    const planActions = ((assetPlanSpec.inputSchema.properties as Record<string, { enum?: string[] }>).action?.enum) ?? [];
    expect(planActions).not.toContain("compile_environment_asset");

    expect(
      resolveUnifiedToolDispatch("pressmake_asset", { action: "compile_environment_asset", slotId: "tokyo-block" }),
    ).toMatchObject({
      unifiedToolName: "pressmake_asset",
      action: "compile_environment_asset",
      readOnly: false,
    });

    // Plan mode execution is strictly blocked
    const planBlocked = await executeUnifiedHostTool(
      { workspaceDir, ops, mode: "plan", engineId: "three-3d" },
      "pressmake_asset",
      {
        action: "compile_environment_asset",
        slotId: "tokyo-block",
        archetype: "street-block",
        seed: 77,
        dimensionsMeters: { width: 32, height: 18, depth: 14 },
        styleIntent: "rainy Tokyo commercial street block",
      },
    );
    expect(planBlocked.ok).toBe(false);
    expect(planBlocked.text).toContain("Plan Mode");

    // 2. End-to-end compilation via pressmake_asset (with strict-original auto-lock from blockedMediaKinds)
    const capturedEvents: EnvironmentAssetCompileStreamEvent[] = [];
    const strictCtx = {
      workspaceDir,
      ops,
      mode: "execute" as const,
      engineId: "three-3d",
      blockedMediaKinds: ["model3d" as const],
      callbacks: {
        onEnvironmentAssetEvent: (ev: EnvironmentAssetCompileStreamEvent) => capturedEvents.push(ev),
      },
    };
    const res = await executeUnifiedHostTool(strictCtx, "pressmake_asset", {
      action: "compile_environment_asset",
      slotId: "shinjuku-block-01",
      archetype: "street-block",
      originMode: "platform-licensed", // MUST be auto-locked to strict-original!
      seed: 1337,
      dimensionsMeters: { width: 34, height: 20, depth: 15 },
      styleIntent: "rainy midnight Tokyo street block with recessed shops and weathered concrete",
      variantCount: 3,
    });
    expect(res.ok, res.text).toBe(true);
    expect(res.details).toMatchObject({
      lockedStrictOriginal: true,
      outputDir: "assets/env/shinjuku-block-01",
      manifestRelPath: "assets/env/shinjuku-block-01/slot-manifest.json",
      receiptRelPath: "assets/env/shinjuku-block-01/receipt.json",
      statusLabel: "正在编译近景街区资产",
    });
    const receipt = CompiledEnvironmentAssetReceiptSchema.parse(res.details!.receipt);
    expect(receipt.status).toBe("compiled");
    expect(receipt.originMode).toBe("strict-original");
    expect(receipt.entries).toHaveLength(3);
    expect(capturedEvents.length).toBeGreaterThanOrEqual(4);
    expect(capturedEvents.some((e) => e.label.includes("正在编译近景街区资产"))).toBe(true);
    expect(capturedEvents.some((e) => e.phase === "done")).toBe(true);

    // Written GLB and manifest files exist inside workspace and pass inspection
    const nearGlbPath = path.join(workspaceDir, receipt.entries.find((e) => e.lodTier === "near-0-30m")!.glbRelPath);
    const glbBytes = await readFile(nearGlbPath);
    const inspected = inspectGlbBuffer(glbBytes);
    expect(inspected.valid).toBe(true);
    expect(inspected.selfContained).toBe(true);
    expect(inspected.pivotGrounded).toBe(true);
    expect(inspected.triangleCount).toBeGreaterThan(0);

    // 3. Direct tool invocation `compile_environment_asset` for road-corridor into custom safe outputDir
    const roadRes = await executeUnifiedHostTool(
      { workspaceDir, ops, mode: "execute", engineId: "three-3d" },
      "compile_environment_asset",
      {
        slotId: "bay-road-01",
        archetype: "road-corridor",
        seed: 99,
        dimensionsMeters: { width: 14, height: 6.5, depth: 36 },
        styleIntent: "wet asphalt bay highway with curbs and street lights",
        outputDir: "assets/env/custom-roads/bay-01",
      },
    );
    expect(roadRes.ok, roadRes.text).toBe(true);
    expect(roadRes.details).toMatchObject({
      outputDir: "assets/env/custom-roads/bay-01",
      collision: { kind: "spline-ribbon" },
    });

    // 4. Path escape & symlink escape attempts MUST be blocked with zero external writes
    await symlink(
      outsideDir,
      path.join(workspaceDir, "assets", "linked-escape"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const unsafeOutputDirs = [
      "../outside",
      "assets/../../outside",
      outsideDir,
      "C:/escape/env",
      "src/env-escape",
      "art-source/env-escape",
      "assets/linked-escape/sub",
    ];
    for (const badDir of unsafeOutputDirs) {
      const rejected = await executeUnifiedHostTool(
        { workspaceDir, ops, mode: "execute", engineId: "three-3d" },
        "pressmake_asset",
        {
          action: "compile_environment_asset",
          slotId: "escape-test",
          archetype: "signage-kit",
          seed: 1,
          dimensionsMeters: { width: 2, height: 3, depth: 1 },
          styleIntent: "steel sign",
          outputDir: badDir,
        },
      );
      expect(rejected.ok, `expected path escape "${badDir}" to be rejected`).toBe(false);
    }
    await expect(readFile(path.join(outsideDir, "sub", "receipt.json"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(path.join(outsideDir, "receipt.json"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
}, 30_000);

it("registers and executes blender_capabilities and run_blender_asset_job with strict sandbox fail-closed gates, Track A fallback, progress events, and path-escape guards", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pressmake-blender-job-tool-"));
  const workspaceDir = path.join(tempRoot, "ws");
  const outsideDir = path.join(tempRoot, "outside");
  try {
    await mkdir(path.join(workspaceDir, "assets"), { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    const ops = createRestrictedWorkspaceOps(workspaceDir);

    // 1. Unified schema registration: blender_capabilities in plan & execute; run_blender_asset_job strictly execute-only
    const execSpecs = buildUnifiedHostTools({ mode: "execute", engineId: "three-3d", callbacks: {} });
    const planSpecs = buildUnifiedHostTools({ mode: "plan", engineId: "three-3d", callbacks: {} });
    const execContextActions =
      ((execSpecs.find((s) => s.name === "pressmake_context")!.inputSchema.properties as Record<string, { enum?: string[] }>).action?.enum) ?? [];
    const planContextActions =
      ((planSpecs.find((s) => s.name === "pressmake_context")!.inputSchema.properties as Record<string, { enum?: string[] }>).action?.enum) ?? [];
    const execAssetActions =
      ((execSpecs.find((s) => s.name === "pressmake_asset")!.inputSchema.properties as Record<string, { enum?: string[] }>).action?.enum) ?? [];
    const planAssetActions =
      ((planSpecs.find((s) => s.name === "pressmake_asset")!.inputSchema.properties as Record<string, { enum?: string[] }>).action?.enum) ?? [];

    expect(execContextActions).toContain("blender_capabilities");
    expect(planContextActions).toContain("blender_capabilities");
    expect(execAssetActions).toContain("run_blender_asset_job");
    expect(planAssetActions).not.toContain("run_blender_asset_job");

    expect(resolveUnifiedToolDispatch("pressmake_context", { action: "blender_capabilities" })).toMatchObject({
      unifiedToolName: "pressmake_context",
      action: "blender_capabilities",
      readOnly: true,
    });
    expect(resolveUnifiedToolDispatch("pressmake_asset", { action: "run_blender_asset_job", slotId: "hero-car" })).toMatchObject({
      unifiedToolName: "pressmake_asset",
      action: "run_blender_asset_job",
      readOnly: false,
    });

    // 2. Plan Mode allows blender_capabilities (read-only) and strictly blocks run_blender_asset_job
    const planCapRes = await executeUnifiedHostTool(
      { workspaceDir, ops, mode: "plan", engineId: "three-3d" },
      "pressmake_context",
      { action: "blender_capabilities" },
    );
    expect(planCapRes.ok).toBe(true);
    expect(planCapRes.details).toMatchObject({
      available: false,
      sandboxMode: "unavailable",
      track: "zero-blender",
      fallbackTrackA: {
        recommendedTool: "pressmake_asset",
        recommendedAction: "compile_environment_asset",
      },
    });

    const planJobBlocked = await executeUnifiedHostTool(
      { workspaceDir, ops, mode: "plan", engineId: "three-3d" },
      "pressmake_asset",
      {
        action: "run_blender_asset_job",
        slotId: "hero-car",
        mode: "parametric-library",
        originMode: "strict-original",
        seed: 7,
        recipeId: "hero-sports-car-lod0",
      },
    );
    expect(planJobBlocked.ok).toBe(false);
    expect(planJobBlocked.text).toContain("Plan Mode");

    // 3. No injected blenderExecutor -> run_blender_asset_job fails closed with unavailable + Track A fallback
    const noExecRes = await executeUnifiedHostTool(
      { workspaceDir, ops, mode: "execute", engineId: "three-3d" },
      "pressmake_asset",
      {
        action: "run_blender_asset_job",
        slotId: "hero-car",
        mode: "parametric-library",
        originMode: "strict-original",
        seed: 42,
        recipeId: "hero-sports-car-lod0",
      },
    );
    expect(noExecRes.ok).toBe(false);
    expect(noExecRes.details).toMatchObject({
      status: "unavailable",
      errorCode: "BLENDER_UNAVAILABLE",
      fallbackTrackA: {
        recommendedAction: "compile_environment_asset",
        suggestedArgs: { slotId: "hero-car", track: "zero-blender" },
      },
    });

    // 4. library-only executor: parametric-library succeeds with observable progress & strict-original auto-lock,
    //    while sandboxed-script is STRICTLY rejected fail-closed with Track A fallback (never calling runAssetJob!)
    const libraryOnlyCap: BlenderCapabilityReport = BlenderCapabilityReportSchema.parse({
      available: true,
      executablePath: "/Applications/Blender.app/Contents/MacOS/Blender",
      version: "4.3.2",
      gltfExporterAvailable: true,
      sandboxMode: "library-only",
      supportedRecipes: ["hero-sports-car-lod0", "architectural-facade-block"],
      maxConcurrency: 2,
      defaultWallClockSec: 180,
    });
    const receivedOrders: BlenderAssetJobOrder[] = [];
    const runAssetJobMock = vi.fn<BlenderAssetExecutor["runAssetJob"]>(async (order, ctx) => {
      receivedOrders.push(order);
      ctx.onProgress?.("modeling", "生成车身曲面与四轮骨架");
      ctx.onProgress?.("export", "导出 Draco GLB LOD0");
      const outAbsDir = path.join(ctx.workspaceDir, ctx.outputRelDir);
      await mkdir(outAbsDir, { recursive: true });
      const { glbBuffer } = generateProceduralGlbBuffer({ preset: "crate" });
      await writeFile(path.join(outAbsDir, "raw.glb"), glbBuffer);
      await writeFile(path.join(outAbsDir, "lod0.glb"), glbBuffer);
      return BlenderAssetJobReceiptSchema.parse({
        receiptVersion: 1,
        jobKey: `key-${order.slotId}-${order.seed}`,
        jobId: order.jobId,
        slotId: order.slotId,
        status: "completed",
        mode: order.mode,
        sandboxMode: libraryOnlyCap.sandboxMode,
        originMode: order.originMode,
        blenderVersion: libraryOnlyCap.version,
        platform: process.platform,
        seed: order.seed,
        optimizerVersion: "1.0.0",
        rawGlbRelPath: `${ctx.outputRelDir}/raw.glb`,
        lodEntries: [
          {
            slotId: order.slotId,
            archetype: "landmark-prop",
            lodTier: "near-0-30m",
            glbRelPath: `${ctx.outputRelDir}/lod0.glb`,
            glbSha256Hex: "a".repeat(64),
            textureHashes: { albedo: "b".repeat(64) },
            boundsMeters: { min: [-1.0, 0.0, -2.25], max: [1.0, 1.3, 2.25] },
            pivot: [0, 0, 0],
            triangleCount: 18_500,
            materialCount: 4,
            colliderKind: "box",
            provenance: {
              track: "blender-managed",
              originMode: order.originMode,
              compilerVersion: "blender-4.3.2",
              seed: order.seed,
            },
          },
        ],
        totalBytes: 4096,
        validation: {
          zeroExternalUris: true,
          zeroSymlinkEscapes: true,
          boundsFinite: true,
          dracoVerified: true,
          preservedNodeNames: ["Wheel_FL", "Wheel_FR", "Wheel_RL", "Wheel_RR"],
          animationClipsVerified: true,
          licenseProvenance: "strict-original-blender-parametric",
        },
        wallTimeMs: 1250,
        reusedFromCache: false,
        warnings: [],
        completedAtIso: new Date().toISOString(),
      });
    });
    const libraryExecutor: BlenderAssetExecutor = {
      probeCapabilities: vi.fn(async () => libraryOnlyCap),
      runAssetJob: runAssetJobMock,
    };

    const capRes = await executeUnifiedHostTool(
      { workspaceDir, ops, mode: "execute", engineId: "three-3d", blenderExecutor: libraryExecutor },
      "blender_capabilities",
      {},
    );
    expect(capRes.ok).toBe(true);
    expect(capRes.details).toMatchObject({
      available: true,
      version: "4.3.2",
      sandboxMode: "library-only",
      allowedModes: ["parametric-library"],
      supportedRecipes: ["hero-sports-car-lod0", "architectural-facade-block"],
      maxConcurrency: 2,
      defaultWallClockSec: 180,
      track: "blender-managed",
    });

    const jobEvents: BlenderAssetJobStreamEvent[] = [];
    const paramRes = await executeUnifiedHostTool(
      {
        workspaceDir,
        ops,
        mode: "execute",
        engineId: "three-3d",
        blockedMediaKinds: ["model3d"],
        callbacks: {
          blenderExecutor: libraryExecutor,
          onBlenderAssetJobEvent: (ev) => jobEvents.push(ev),
        },
      },
      "pressmake_asset",
      {
        action: "run_blender_asset_job",
        slotId: "hero-car",
        mode: "parametric-library",
        originMode: "platform-licensed", // MUST be auto-locked to strict-original!
        seed: 77,
        recipeId: "hero-sports-car-lod0",
        preserveNodes: ["Wheel_FL", "Wheel_FR", "Wheel_RL", "Wheel_RR"],
      },
    );
    expect(paramRes.ok, paramRes.text).toBe(true);
    expect(runAssetJobMock).toHaveBeenCalledTimes(1);
    expect(receivedOrders[0]?.originMode).toBe("strict-original");
    expect(paramRes.details).toMatchObject({
      ok: true,
      status: "completed",
      lockedStrictOriginal: true,
      outputDir: "assets/blender/hero-car",
    });
    expect(jobEvents.some((e) => e.label.includes("正在通过 Blender 沙盒构建主车模型 LOD0"))).toBe(true);
    expect(jobEvents.some((e) => e.stage === "done")).toBe(true);

    // sandboxed-script MUST be rejected under library-only WITHOUT calling runAssetJob!
    const scriptText = "import bpy\n# procedural mesh";
    const scriptRejected = await executeUnifiedHostTool(
      { workspaceDir, ops, mode: "execute", engineId: "three-3d", blenderExecutor: libraryExecutor },
      "pressmake_asset",
      {
        action: "run_blender_asset_job",
        slotId: "custom-prop",
        mode: "sandboxed-script",
        originMode: "strict-original",
        seed: 9,
        scriptSource: scriptText,
      },
    );
    expect(scriptRejected.ok).toBe(false);
    expect(runAssetJobMock).toHaveBeenCalledTimes(1); // NOT incremented!
    expect(scriptRejected.details).toMatchObject({
      status: "sandbox_rejected",
      errorCode: "SANDBOX_REJECTED",
      sandboxMode: "library-only",
      fallbackTrackA: {
        recommendedTool: "pressmake_asset",
        recommendedAction: "compile_environment_asset",
      },
    });

    // 5. os-sandbox-verified executor permits sandboxed-script with SHA-256 verification
    const verifiedCap: BlenderCapabilityReport = BlenderCapabilityReportSchema.parse({
      ...libraryOnlyCap,
      sandboxMode: "os-sandbox-verified",
      sandboxVerification: {
        verifiedAtIso: new Date().toISOString(),
        platform: "darwin",
        engine: "macos-seatbelt",
        denyHomeRead: true,
        denyNetwork: true,
        denySubprocess: true,
        writeScopedToOutput: true,
      },
    });
    const verifiedExecutor: BlenderAssetExecutor = {
      probeCapabilities: vi.fn(async () => verifiedCap),
      runAssetJob: vi.fn(async (order, ctx) =>
        BlenderAssetJobReceiptSchema.parse({
          ...(await runAssetJobMock(order, ctx)),
          sandboxMode: "os-sandbox-verified",
        }),
      ),
    };
    const verifiedScriptRes = await executeUnifiedHostTool(
      { workspaceDir, ops, mode: "execute", engineId: "three-3d", blenderExecutor: verifiedExecutor },
      "run_blender_asset_job",
      {
        slotId: "verified-prop",
        mode: "sandboxed-script",
        originMode: "strict-original",
        seed: 12,
        scriptSource: scriptText,
        scriptSourceSha256: sha256Hex(Buffer.from(scriptText, "utf8")),
      },
    );
    expect(verifiedScriptRes.ok, verifiedScriptRes.text).toBe(true);
    expect(verifiedExecutor.runAssetJob).toHaveBeenCalledTimes(1);

    // 6. Path traversal & symlink escapes MUST be blocked before calling executor
    await symlink(
      outsideDir,
      path.join(workspaceDir, "assets", "linked-blender-escape"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const unsafeOutputDirs = [
      "../outside",
      "assets/../../outside",
      outsideDir,
      "C:/escape/blender",
      "src/blender-escape",
      "art-source/blender-escape",
      "assets/linked-blender-escape/sub",
    ];
    for (const badDir of unsafeOutputDirs) {
      const rejected = await executeUnifiedHostTool(
        { workspaceDir, ops, mode: "execute", engineId: "three-3d", blenderExecutor: libraryExecutor },
        "pressmake_asset",
        {
          action: "run_blender_asset_job",
          slotId: "escape-car",
          mode: "parametric-library",
          originMode: "strict-original",
          seed: 1,
          recipeId: "hero-sports-car-lod0",
          outputDir: badDir,
        },
      );
      expect(rejected.ok, `expected path escape "${badDir}" to be rejected`).toBe(false);
    }
    expect(runAssetJobMock).toHaveBeenCalledTimes(2); // only the 2 valid calls ran
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
}, 30_000);

it("rejects cross-directory stale cache receipts, missing output files, and symlinked outputs in run_blender_asset_job (P1-1 regression)", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pressmake-blender-p1-1-"));
  const workspaceDir = path.join(tempRoot, "ws");
  const outsideDir = path.join(tempRoot, "outside");
  try {
    await mkdir(path.join(workspaceDir, "assets", "one"), { recursive: true });
    await mkdir(path.join(workspaceDir, "assets", "two"), { recursive: true });
    await mkdir(path.join(workspaceDir, "assets", "sym-out"), { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    const ops = createRestrictedWorkspaceOps(workspaceDir);
    const { glbBuffer } = generateProceduralGlbBuffer({ preset: "crate" });

    // Materialize real files ONLY inside assets/one (simulating a stale cached run from an earlier directory)
    await writeFile(path.join(workspaceDir, "assets", "one", "raw.glb"), glbBuffer);
    await writeFile(path.join(workspaceDir, "assets", "one", "lod0.glb"), glbBuffer);
    await writeFile(path.join(outsideDir, "escaped.glb"), glbBuffer);
    await symlink(
      path.join(outsideDir, "escaped.glb"),
      path.join(workspaceDir, "assets", "sym-out", "lod0.glb"),
    );

    const baseCap: BlenderCapabilityReport = BlenderCapabilityReportSchema.parse({
      available: true,
      version: "5.3.0",
      gltfExporterAvailable: true,
      sandboxMode: "library-only",
      supportedRecipes: ["street-prop-hero"],
      maxConcurrency: 2,
      defaultWallClockSec: 180,
    });

    const makeReceipt = (
      order: BlenderAssetJobOrder,
      rawGlbRelPath: string,
      lod0RelPath: string,
      reusedFromCache: boolean,
    ) =>
      BlenderAssetJobReceiptSchema.parse({
        receiptVersion: 1,
        jobKey: `key-${order.slotId}-${order.seed}`,
        jobId: order.jobId,
        slotId: order.slotId,
        status: "completed",
        mode: order.mode,
        sandboxMode: "library-only",
        originMode: order.originMode,
        blenderVersion: "5.3.0",
        platform: process.platform,
        seed: order.seed,
        optimizerVersion: "1.0.0",
        rawGlbRelPath,
        lodEntries: [
          {
            slotId: order.slotId,
            archetype: "landmark-prop",
            lodTier: "near-0-30m",
            glbRelPath: lod0RelPath,
            glbSha256Hex: "a".repeat(64),
            textureHashes: { albedo: "b".repeat(64) },
            boundsMeters: { min: [-1, 0, -1], max: [1, 2, 1] },
            pivot: [0, 0, 0],
            triangleCount: 1200,
            materialCount: 1,
            colliderKind: "box",
            provenance: {
              track: "blender-managed",
              originMode: order.originMode,
              compilerVersion: "blender-5.3.0",
              seed: order.seed,
            },
          },
        ],
        totalBytes: glbBuffer.byteLength,
        validation: {
          zeroExternalUris: true,
          zeroSymlinkEscapes: true,
          boundsFinite: true,
          dracoVerified: true,
          preservedNodeNames: [],
          animationClipsVerified: true,
          licenseProvenance: "strict-original-blender-parametric",
        },
        wallTimeMs: 4,
        reusedFromCache,
        warnings: [],
        completedAtIso: new Date().toISOString(),
      });

    // 1. Cross-directory stale cache receipt: caller requested assets/two, executor returns assets/one/...
    const staleCacheExecutor: BlenderAssetExecutor = {
      probeCapabilities: vi.fn(async () => baseCap),
      runAssetJob: vi.fn(async (order) =>
        makeReceipt(order, "assets/one/raw.glb", "assets/one/lod0.glb", true),
      ),
    };
    const crossDirRes = await executeUnifiedHostTool(
      { workspaceDir, ops, mode: "execute", engineId: "three-3d", blenderExecutor: staleCacheExecutor },
      "pressmake_asset",
      {
        action: "run_blender_asset_job",
        slotId: "city-prop",
        mode: "parametric-library",
        originMode: "strict-original",
        seed: 7,
        recipeId: "street-prop-hero",
        outputDir: "assets/two",
      },
    );
    expect(crossDirRes.ok).toBe(false);
    expect(crossDirRes.details).toMatchObject({
      ok: false,
      errorCode: "BLENDER_OUTPUT_SCOPE_MISMATCH",
      outputDir: "assets/two",
      offendingPath: "assets/one/raw.glb",
    });

    // 2. Missing output file on disk inside requested outputDir -> BLENDER_OUTPUT_MISSING
    const missingFileExecutor: BlenderAssetExecutor = {
      probeCapabilities: vi.fn(async () => baseCap),
      runAssetJob: vi.fn(async (order, ctx) =>
        makeReceipt(order, `${ctx.outputRelDir}/raw.glb`, `${ctx.outputRelDir}/lod0.glb`, false),
      ),
    };
    const missingRes = await executeUnifiedHostTool(
      { workspaceDir, ops, mode: "execute", engineId: "three-3d", blenderExecutor: missingFileExecutor },
      "pressmake_asset",
      {
        action: "run_blender_asset_job",
        slotId: "city-prop",
        mode: "parametric-library",
        originMode: "strict-original",
        seed: 8,
        recipeId: "street-prop-hero",
        outputDir: "assets/two",
      },
    );
    expect(missingRes.ok).toBe(false);
    expect(missingRes.details).toMatchObject({
      ok: false,
      errorCode: "BLENDER_OUTPUT_MISSING",
      outputDir: "assets/two",
      offendingPath: "assets/two/raw.glb",
    });

    // 3. Symlinked artifact inside requested outputDir -> BLENDER_OUTPUT_SCOPE_MISMATCH
    await writeFile(path.join(workspaceDir, "assets", "sym-out", "raw.glb"), glbBuffer);
    const symlinkExecutor: BlenderAssetExecutor = {
      probeCapabilities: vi.fn(async () => baseCap),
      runAssetJob: vi.fn(async (order, ctx) =>
        makeReceipt(order, `${ctx.outputRelDir}/raw.glb`, `${ctx.outputRelDir}/lod0.glb`, false),
      ),
    };
    const symlinkRes = await executeUnifiedHostTool(
      { workspaceDir, ops, mode: "execute", engineId: "three-3d", blenderExecutor: symlinkExecutor },
      "pressmake_asset",
      {
        action: "run_blender_asset_job",
        slotId: "city-prop",
        mode: "parametric-library",
        originMode: "strict-original",
        seed: 9,
        recipeId: "street-prop-hero",
        outputDir: "assets/sym-out",
      },
    );
    expect(symlinkRes.ok).toBe(false);
    expect(symlinkRes.details).toMatchObject({
      ok: false,
      errorCode: "BLENDER_OUTPUT_SCOPE_MISMATCH",
      outputDir: "assets/sym-out",
      offendingPath: "assets/sym-out/lod0.glb",
    });
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
}, 30_000);

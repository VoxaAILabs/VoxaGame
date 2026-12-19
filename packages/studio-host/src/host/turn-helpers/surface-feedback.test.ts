import { describe, expect, it } from "vitest";
import type { VerifiedSourceSnapshot } from "@pressmake/core";
import { BlenderSourceProvenanceSchema, type PlaytestEvidence } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import type { OpenProjectSession } from "../types.js";
import {
  findNewLightingGap,
  inspectStructuredLightingGaps,
  refinementModels,
  surfaceFeedback,
  surfaceNotes,
} from "./surface-feedback.js";

function makeSurfaceEvidence(intent: "unspecified" | "stylized" | "procedural" | "custom", positionSample: string, offset = 0) {
  return {
    artifactDigestHex: "a".repeat(64),
    sceneAudit: {
      viewports: [{
        viewportId: "desktop",
        probeDetected: true,
        modelSurfaces: [{
          mesh: "Shell",
          material: "Glaze",
          intent,
          positionSample,
          triangles: 64,
          bounds: [offset, 0, 1, 1],
          missingMaps: ["normalMap"],
          sourceMaps: ["normalMap"],
        }],
      }],
    },
  } as unknown as PlaytestEvidence;
}

describe("surface-feedback", () => {
  it("reports unexplained missing maps and framing-independent shape hints while respecting stylized/procedural/custom intents", () => {
    const original = makeSurfaceEvidence("unspecified", "ff");
    expect(surfaceNotes(original).join(" ")).toContain("normalMap");
    const moved = surfaceNotes(makeSurfaceEvidence("unspecified", "ff", 0.2), original);
    expect(moved.join(" ")).toContain("unchanged mesh samples");
    // Explicit custom intent suppresses missing-map warning, keeping only the unchanged-sample hint.
    expect(surfaceNotes(makeSurfaceEvidence("custom", "ff", 0.2), original)).toHaveLength(1);
    expect(surfaceNotes(makeSurfaceEvidence("procedural", "aa"), original)).toEqual([]);
    expect(surfaceNotes(makeSurfaceEvidence("stylized", "ff"))).toEqual([]);
    expect(surfaceNotes({} as PlaytestEvidence, original)).toEqual([]);
    expect(surfaceFeedback(original)).toHaveLength(1);
  });

  it("joins models by viewport + jobKey, prefers explicit editable scriptPath, and keeps offline retained copies read-only", async () => {
    const scriptText = "bpy.ops.mesh.primitive_cube_add(size=1)";
    const scriptHash = sha256Hex(scriptText);
    const glbHash = "b".repeat(64);
    const jobKey = "c".repeat(64);
    const artifactDigestHex = "d".repeat(64);
    const glbPath = `assets/blender/jobs/hero_prop/${jobKey}/hero_prop_lod0.glb`;
    const retainedScriptPath = `art-source/blender-hero_prop/v-${jobKey.slice(0, 16)}/source.py`;
    const provPath = `art-source/blender-hero_prop/v-${jobKey.slice(0, 16)}/provenance.json`;
    const provJson = JSON.stringify(BlenderSourceProvenanceSchema.parse({
      schemaVersion: 1,
      assetId: "blender-hero_prop",
      version: `v-${jobKey.slice(0, 16)}`,
      origin: "blender",
      track: "blender-managed",
      jobId: "job-1",
      jobKey,
      slotId: "hero_prop",
      mode: "sandboxed-script",
      originMode: "strict-original",
      seed: 42,
      scriptRelPath: retainedScriptPath,
      scriptSourceSha256: scriptHash,
      params: { actual: {} },
      inputs: [],
      preserveNodes: ["HeroProp"],
      coordinateConvention: { upAxis: "Z", forwardAxis: "-Y", units: "meters", groundedAtZ0: true },
      toolVersions: { blenderVersion: "5.3", optimizerVersion: "opt-1", runnerVersion: "run-1", platform: "darwin" },
      category: "prop",
      purpose: { role: "environment_prop", profile: "static", archetype: "landmark-prop" },
      budget: { lod0MaxTris: 12000, lod1MaxTris: 4000, lod2MaxTris: 1200, maxOutputBytes: 16777216, preserveArticulatedNodes: true },
      policy: { policyDigest: null, sandboxMode: "os-sandbox-verified", offlineOnly: true },
      source: { licenseProvenance: "pressmake-sandboxed-script:test", originMode: "strict-original" },
      artifacts: {
        primaryGlbRelPath: glbPath,
        primaryGlbSha256Hex: glbHash,
        lodEntries: [{
          lodTier: "near-0-30m",
          glbRelPath: glbPath,
          glbSha256Hex: glbHash,
          triangleCount: 12,
          materialCount: 1,
        }],
        artifactDigestHex,
      },
      createdAtIso: new Date().toISOString(),
    }));
    const provHash = sha256Hex(provJson);

    const makeSessionAndSource = (withEditableScript: boolean) => {
      const slotAdoptions = JSON.stringify({
        schemaVersion: 1,
        slots: {
          hero_prop: {
            slotId: "hero_prop",
            jobId: "job-1",
            jobKey,
            track: "blender-managed",
            outputRelDir: `assets/blender/jobs/hero_prop/${jobKey}`,
            artifactDigestHex,
            primaryGlbRelPath: glbPath,
            ...(withEditableScript ? { scriptPath: "scripts/hero_prop.py" } : {}),
            provenanceRelPath: provPath,
            provenanceSha256Hex: provHash,
            entries: [{ lodTier: "near-0-30m", glbRelPath: glbPath, glbSha256Hex: glbHash }],
            adoptedAtIso: new Date().toISOString(),
          },
        },
        updatedAtIso: new Date().toISOString(),
      });
      const manifest = JSON.stringify({
        schemaVersion: 1,
        slots: [{
          slotId: "hero_prop",
          label: "Hero Prop",
          kind: "model3d",
          adoptedPath: glbPath,
          adoptedHash: glbHash,
          provenance: { source: "procedural", license: "CC0" },
        }],
      });
      const filesMap = new Map<string, Buffer>([
        ["assets/slot-adoptions.json", Buffer.from(slotAdoptions)],
        ["src/assets.manifest.json", Buffer.from(manifest)],
        [glbPath, Buffer.from("glb")],
        [retainedScriptPath, Buffer.from(scriptText)],
        [provPath, Buffer.from(provJson)],
        ...(withEditableScript ? [["scripts/hero_prop.py", Buffer.from(scriptText)] as [string, Buffer]] : []),
      ]);
      const source: VerifiedSourceSnapshot = {
        files: [
          { path: "assets/slot-adoptions.json", sha256Hex: sha256Hex(slotAdoptions), bytes: slotAdoptions.length },
          { path: "src/assets.manifest.json", sha256Hex: sha256Hex(manifest), bytes: manifest.length },
          { path: glbPath, sha256Hex: glbHash, bytes: 3 },
          { path: retainedScriptPath, sha256Hex: scriptHash, bytes: scriptText.length },
          { path: provPath, sha256Hex: provHash, bytes: provJson.length },
          ...(withEditableScript
            ? [{ path: "scripts/hero_prop.py", sha256Hex: scriptHash, bytes: scriptText.length }]
            : []),
        ],
        readFile: async (rel) => filesMap.get(rel) ?? null,
      };
      const ctx = {
        assetProductionJobs: {
          getPersistedRecords: () => [{
            jobKey,
            slotId: "hero_prop",
            track: "blender-managed",
            artifactDigestHex,
            entries: [{ lodTier: "near-0-30m", glbRelPath: glbPath, glbSha256Hex: glbHash }],
            assetReceipt: { scriptSourceSha256: scriptHash },
            blenderReceipt: { seed: 42 },
          }],
        },
      } as unknown as OpenProjectSession;
      return { ctx, source };
    };

    const evidence = {
      artifactDigestHex: "f".repeat(64),
      sceneAudit: {
        viewports: [
          {
            viewportId: "desktop",
            probeDetected: true,
            visibleModelHashes: [glbHash],
            modelSurfaces: [{
              mesh: "HeroProp",
              material: "PaintedMetal",
              triangles: 12,
              positionSample: "abc123",
              modelHash: glbHash,
              bounds: [0.1, 0.2, 0.5, 0.8],
              sourceMaps: ["map"],
              missingMaps: [],
              intent: "unspecified",
            }],
          },
          {
            viewportId: "mobile",
            probeDetected: true,
            visibleModelHashes: [glbHash],
            modelSurfaces: [],
          },
        ],
      },
    } as unknown as PlaytestEvidence;

    const editable = makeSessionAndSource(true);
    const editableOut = await refinementModels(editable.ctx, editable.source, evidence, ["hero_prop"]);
    expect(editableOut.models).toHaveLength(1);
    expect(editableOut.models![0]).toMatchObject({
      jobKey,
      slotId: "hero_prop",
      scriptPath: "scripts/hero_prop.py",
      scriptReadOnly: false,
      observed: [glbPath],
      observedByViewport: [
        { viewport: "desktop", lodPath: glbPath, hash: glbHash },
        { viewport: "mobile", lodPath: glbPath, hash: glbHash },
      ],
    });
    expect(editableOut.models![0]!.retainedScriptPath).toBeUndefined();
    expect(editableOut.models![0]!.surfaceRefs).toHaveLength(1);

    // Without an editable workspace copy, offline art-source/ copy is exposed ONLY as read-only retainedScriptPath.
    const readOnly = makeSessionAndSource(false);
    const readOnlyOut = await refinementModels(readOnly.ctx, readOnly.source, evidence, ["hero_prop"]);
    expect(readOnlyOut.models![0]!.scriptPath).toBeUndefined();
    expect(readOnlyOut.models![0]!.retainedScriptPath).toBe(retainedScriptPath);
    expect(readOnlyOut.models![0]!.scriptReadOnly).toBe(true);
    const withCopy = { ...readOnly.source, files: [
      ...readOnly.source.files, { path: "unrelated.py", sha256Hex: scriptHash, bytes: scriptText.length },
    ] };
    const inline = await refinementModels(readOnly.ctx, withCopy, evidence, []);
    expect(inline.models![0]!.scriptPath).toBeUndefined();
    expect(inline.models![0]!.scriptReadOnly).toBe(true);
    const wrongProof = { ...withCopy, files: withCopy.files.map(file =>
      file.path === provPath ? { ...file, sha256Hex: "0".repeat(64) } : file) };
    expect((await refinementModels(readOnly.ctx, wrongProof, evidence, [])).models![0]!.retainedScriptPath).toBeUndefined();
    const stale = { ...evidence, sceneAudit: undefined, visualAssessment: {
      artifactDigestHex: "0".repeat(64), sceneAudit: evidence.sceneAudit,
    } } as PlaytestEvidence;
    expect(surfaceFeedback(stale)).toEqual([]);
    expect((await refinementModels(editable.ctx, editable.source, stale, [])).models![0]!.observed).toEqual([]);
  });

  it("classifies new lighting and dual-viewport probe gaps with stable structured (viewport, code) keys", () => {
    const makeEv = (viewports: Array<Record<string, unknown>>, envViewports: Array<"desktop" | "mobile"> = ["desktop", "mobile"]) => ({
      artifactDigestHex: "a".repeat(64),
      environments: envViewports.map((viewportId) => ({ viewportId })),
      sceneAudit: {
        probeDetected: viewports.some((v) => v.probeDetected === true),
        viewports,
      },
    }) as unknown as PlaytestEvidence;

    const litView = (viewportId: "desktop" | "mobile") => ({
      viewportId,
      probeDetected: true,
      shadowMapEnabled: true,
      activeShadowLightCount: 1,
      visibleShadowCasterCount: 2,
      visibleShadowReceiverCount: 2,
      activeLightCount: 2,
      environmentActive: true,
      roughnessLayers: 3,
      unlitOpaqueWorldTriangleRatio: 0.05,
    });
    const unlitView = (viewportId: "desktop" | "mobile", ratio: number) => ({
      viewportId,
      probeDetected: true,
      shadowMapEnabled: false,
      activeShadowLightCount: 0,
      visibleShadowCasterCount: 0,
      visibleShadowReceiverCount: 0,
      activeLightCount: 0,
      environmentActive: false,
      roughnessLayers: 1,
      unlitOpaqueWorldTriangleRatio: ratio,
    });

    // Percentage drift (80% -> 82%) on the SAME (viewport, code) is NOT treated as a brand-new lighting gap!
    const baseUnlit = makeEv([unlitView("desktop", 0.8), litView("mobile")]);
    const nextUnlit = makeEv([unlitView("desktop", 0.82), litView("mobile")]);
    expect(inspectStructuredLightingGaps(baseUnlit)[0]).toMatchObject({
      viewport: "desktop",
      code: "unlit_world_without_shadows_or_ibl",
    });
    expect(findNewLightingGap(baseUnlit, nextUnlit)).toBeUndefined();

    // Desktop stays lit, mobile regresses lighting -> detected cleanly by (mobile, unlit_world_without_shadows_or_ibl).
    const baseLit = makeEv([litView("desktop"), litView("mobile")]);
    const mobileLostLighting = makeEv([litView("desktop"), unlitView("mobile", 0.9)]);
    expect(findNewLightingGap(baseLit, mobileLostLighting)).toMatchObject({
      viewport: "mobile",
      code: "unlit_world_without_shadows_or_ibl",
    });

    // Different failures must not cancel out under a shared "lighting pending" label.
    const layered = { ...litView("mobile"), environmentActive: false, shadowReceiverDeltaRatio: 0.03 };
    const previous = makeEv([litView("desktop"), layered]);
    expect(findNewLightingGap(previous, makeEv([litView("desktop"), { ...layered, shadowReceiverDeltaRatio: 0 }])))
      .toMatchObject({ viewport: "mobile", code: "shadow_response_lost", status: "confirmed" });
    expect(findNewLightingGap(previous, makeEv([litView("desktop"), { ...layered, roughnessLayers: 1 }])))
      .toMatchObject({ viewport: "mobile", code: "material_layers_lost", status: "confirmed" });
    expect(inspectStructuredLightingGaps(makeEv([litView("desktop"), { ...litView("mobile"), activeLightCount: 0 }])))
      .toEqual([]);

    // Mobile viewport missing from candidate audit -> detected cleanly as (mobile, viewport_missing).
    const mobileMissing = makeEv([litView("desktop")], ["desktop"]);
    expect(findNewLightingGap(baseLit, mobileMissing)).toMatchObject({
      viewport: "mobile",
      code: "viewport_missing",
    });
  });
});

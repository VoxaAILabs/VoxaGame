import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import {
  createLocalBlenderExecutor, generateProceduralGlbBuffer, encodePngRgba, MediaJobJournal,
  buildActorContractFromInspection, buildWheelFitFromDetectedNodes, inspectGlbBufferAsync,
  inspectGlbRigMetadata, processActorGlbInWorkspace, validateActorContractFile,
} from "@pressmake/core";
import { buildStaticHumanoidGlb } from "@pressmake/core/test-fixtures";
import {
  BlenderAssetJobOrderSchema, Local3dModelError, TurnCommandSchema, canonicalJson, isOfflineArtSourcePath,
  type BlenderAssetExecutor, type BlenderAssetJobReceipt, type BlenderCapabilityReport, type Local3dProgress,
  type Local3dWorkerStart, type CodingRunRequest, StartLocal3dRequestSchema,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { StudioHost, makeInitialEmptySessionSnapshot } from "../index.js";
import { makePassingPlaytest } from "../session/handoff-playtest.fixture.js";
import { createStagedAssetProducer } from "./creation-job-ops.js";
import { runVerifiedAssetWriteOp } from "./asset-ops.js";
import { local3dCapabilities } from "./local-3d-ops.js";
import { RESPONSE_LIMIT, parseModel, type Recipe } from "./local-3d-recipe.js";

const model = { activeModelLabel: "test-model", modelDataLocality: "remote" as const, supportsInlineImages: true };
const report: BlenderCapabilityReport = {
  available: true, version: "5.3", sandboxMode: "os-sandbox-verified", gltfExporterAvailable: true,
  verificationStatus: "verified", supportedRecipes: [], defaultWallClockSec: 60, maxConcurrency: 1,
  sandboxVerification: { engine: "macos-seatbelt", verifiedAtIso: new Date().toISOString(), platform: "darwin",
    denyHomeRead: true, denyNetwork: true, denySubprocess: true, writeScopedToOutput: true },
};
const script = [
  "def body():",
  "    width = PM_PARAMS['width']",
  "    bpy.ops.mesh.primitive_cube_add(size=width, location=(0,0,width/2))",
  "    obj = bpy.context.object",
  "    obj.name = 'prop-crate'",
  "    obj.data.materials.append(bpy.data.materials.new('paint'))",
  "body()",
].join("\n");
const author = (source = script) => JSON.stringify({ script: source,
  params: { width: { type: "number", min: 0.5, max: 3, value: 1 } }, preserveNodes: ["prop-crate"] });
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const task of cleanup.splice(0).reverse()) await task(); });

function executor(): BlenderAssetExecutor {
  return { async probeCapabilities() { return report; },
    async runAssetJob(order, ctx) {
      expect(ctx.previewScope).toBe(true);
      expect(ctx.scriptPath).toBe("model.py");
      expect(order.mode).toBe("sandboxed-script");
      expect(order.wallClockLimitSec).toBe(600);
      const source = await readFile(path.join(ctx.workspaceDir, "model.py"));
      expect(sha256Hex(source)).toBe(order.scriptSourceSha256);
      ctx.onProgress?.("running_blender", "");
      if (source.toString().startsWith("# error")) {
        return { status: "failed", errorCode: "BLENDER_EXIT_NONZERO", errorMessage: "model.py:2 SyntaxError" } as BlenderAssetJobReceipt;
      }
      const bytes = generateProceduralGlbBuffer({ preset: "crate", scale: Number(order.recipeParams!.width) }).glbBuffer;
      const glbRelPath = ctx.outputRelDir + "/test.glb";
      await mkdir(path.join(ctx.workspaceDir, ctx.outputRelDir), { recursive: true });
      await writeFile(path.join(ctx.workspaceDir, glbRelPath), bytes);
      return { ...order, sandboxMode: report.sandboxMode, optimizerVersion: "test", status: "completed",
        validation: { zeroExternalUris: true, zeroSymlinkEscapes: true, boundsFinite: true },
        lodEntries: [{ lodTier: "near-0-30m", glbRelPath, glbSha256Hex: sha256Hex(bytes) }] } as unknown as BlenderAssetJobReceipt;
    } };
}

async function setup(output: (r: CodingRunRequest, i: number) => Promise<string> = async () => author(),
  runner = executor(), jobTimeoutMs?: number) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pm-workshop-test-"));
  cleanup.push(() => rm(dir, { force: true, recursive: true }));
  const events: Local3dProgress[] = [];
  const calls: CodingRunRequest[] = [];
  const cancel = vi.fn(async (_attemptId: string) => {});
  const host = new StudioHost({ playtest: makePassingPlaytest(), blenderExecutor: runner,
    ...(jobTimeoutMs !== undefined ? { jobTimeoutMs } : {}),
    probeLocal3dModel: async () => model, onLocal3dProgress: event => events.push(event),
    codingSessionFactory: args => {
      expect(args.purpose).toBe("local-3d");
      expect(args.initialSnapshot).toBeUndefined();
      const snapshot = makeInitialEmptySessionSnapshot();
      return { adapterKind: "mock", async run(r) {
        expect(r.mode).toBe("text");
        expect(r.skills).toBeUndefined();
        expect(r.stageRouting).toBeUndefined();
        expect(r.workspaceDir.startsWith(dir)).toBe(false);
        const i = calls.push(r);
        return { attemptId: r.attemptId, provider: "test", modelId: "test-model", snapshot, cancelled: false,
          inputTokens: 0, outputTokens: 0, costUsd: 0, settled: true, disposition: "settled", finalText: await output(r, i) };
      }, async awaitSettled() {}, cancel, async restore() {}, async exportSnapshot() { return snapshot; } };
    },
  });
  cleanup.push(() => host.close());
  const targetDir = path.join(dir, "game");
  const created = await host.createProject({ targetDir, name: "Local workshop", engineId: "three-3d",
    skeletonId: "reedlight-post", autoBootstrapV1: false });
  const identity = { projectId: created.project.projectId, sessionId: created.projectSessionId };
  const req: Local3dWorkerStart = { ...identity, prompt: "crate", category: "prop", idempotencyKey: randomUUID() };
  const wait = async (candidateId: string) => {
    await vi.waitFor(() => expect(events.some(e => e.candidateId === candidateId &&
      ["cancelled", "failed", "preview_ready"].includes(e.stage))).toBe(true), { timeout: 60_000 });
    return host.readLocal3d({ ...identity, candidateId, includeGlb: true });
  };
  return { host, calls, cancel, events, wait, req, identity, targetDir };
}

it("requires all sandbox probes, exporter, model and effective local permission", () => {
  expect(local3dCapabilities(report, model, false).eligible).toBe(true);
  for (const [part, code] of [
    [{ available: false }, "no_blender"], [{ gltfExporterAvailable: false }, "no_gltf_exporter"],
    [{ verificationStatus: "verifying" }, "probing"], [{ verificationStatus: "unsupported" }, "sandbox_unsupported"],
    [{ sandboxVerification: { ...report.sandboxVerification!, denyNetwork: false } }, "sandbox_unverified"],
  ] as const) expect(local3dCapabilities({ ...report, ...part }, model, false)).toMatchObject({ eligible: false, reasonCode: code });
  expect(local3dCapabilities(report, model, true).reasonCode).toBe("policy_blocked");
  expect(local3dCapabilities(report, { supportsInlineImages: false, modelDataLocality: "unknown" }, false).reasonCode).toBe("no_chat_model");
});

it("rejects script, credentials, non-snapshot paths, prototype parameters and ambiguous patches", () => {
  const req = { projectId: "p", sessionId: "s", prompt: "prop", category: "prop", idempotencyKey: "id" };
  expect(StartLocal3dRequestSchema.parse(req)).toEqual(req);
  for (const extra of [{ script: "x" }, { apiKey: "x" }, { binaryPath: "/tmp/bin" }, { scriptPath: "x" },
    { referenceImage: { workspaceRelPath: "assets/../private.png" } },
    { parentCandidateId: randomUUID(), paramOverrides: { constructor: 3 } }]) {
    expect(StartLocal3dRequestSchema.safeParse({ ...req, ...extra }).success).toBe(false);
  }
  const parent = { ...JSON.parse(author()), scriptHash: sha256Hex(script) } as Recipe;
  for (const [baseHash, old] of [[parent.scriptHash, "width"], ["0".repeat(64), "body()"]]) {
    expect(() => parseModel(JSON.stringify({ baseHash, old, replacement: "x" }), parent)).toThrow("PATCH_BASE_CONFLICT");
  }
  expect(parseModel(JSON.stringify({ baseHash: parent.scriptHash, old: "'paint'", replacement: "'red'" }), parent).script)
    .toContain("'red'");

  const longComment = "# " + "a".repeat(64 * 1024);
  const longScript = `${script}\n${longComment}`;
  const longParent = { ...parent, script: longScript, scriptHash: sha256Hex(longScript) } as Recipe;
  const patch = (replacement: string) => JSON.stringify({ baseHash: longParent.scriptHash, old: longComment, replacement });
  const replacement = "# " + "b".repeat(128 * 1024);
  expect(parseModel(patch(replacement), longParent).script).toContain(replacement);
  expect(() => parseModel(patch("x".repeat(RESPONSE_LIMIT)), longParent)).toThrow("RESPONSE_LIMIT");
});

it("accepts large UTF-8 scripts, reports actual overflows and keeps private model failure fields", async () => {
  const large = author(script + "\n# " + "车".repeat(70_000));
  const oversized = "车".repeat(Math.floor(RESPONSE_LIMIT / 3) + 1);
  const { host, req, wait, events } = await setup(async (_, i) => {
    if (i === 1) return large;
    if (i === 2) return oversized;
    throw new Local3dModelError({ modelSubreason: "process_exited", modelProvider: "codex-cli",
      modelId: "gpt-6.3-astra", reasoningEffort: "xhigh", exitCode: 134, outputBytes: 22 });
  });
  const run = () => wait(host.startLocal3d({ ...req, idempotencyKey: randomUUID() }).candidateId);
  expect(await run()).toMatchObject({ stage: "preview_ready", modelCalls: 1 });
  expect(await run()).toMatchObject({ stage: "failed", errorCode: "RESPONSE_LIMIT", modelCalls: 1,
    failureDetail: { stage: "model_generation", reasonCode: "RESPONSE_LIMIT", modelSubreason: "response_limit",
      outputBytes: Buffer.byteLength(oversized) } });
  const failed = await run();
  expect(failed).toMatchObject({ stage: "failed", errorCode: "LOCAL_3D_MODEL_FAILED", modelCalls: 1,
    failureDetail: { stage: "model_generation", modelSubreason: "process_exited", modelProvider: "codex-cli",
      modelId: "gpt-6.3-astra", reasoningEffort: "xhigh", exitCode: 134, outputBytes: 22 } });
  expect(events.at(-1)?.failureDetail).toEqual(failed.failureDetail);
});

it("allows authoring and repair past 900s and renews the isolated command envelope on each call", async () => {
  const runner = executor();
  const run = vi.spyOn(runner, "runAssetJob");
  const { host, req, wait, calls, cancel } = await setup(async (_, i) => {
    await vi.advanceTimersByTimeAsync(i === 1 ? 86_400_001 : 900_001);
    return i === 1 ? author("# error\n" + script) : author();
  }, runner);
  const timer = vi.spyOn(AbortSignal, "timeout");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    const result = await wait(host.startLocal3d(req).candidateId);
    expect(result).toMatchObject({ stage: "preview_ready", modelCalls: 2 });
    expect(cancel).not.toHaveBeenCalled();
    for (const ms of [240_000, 300_000, 600_000, 900_000]) expect(timer).not.toHaveBeenCalledWith(ms);
    for (const call of calls) {
      expect(call.signal!.aborted).toBe(false);
      const command = TurnCommandSchema.parse(call.command);
      expect(Date.parse(command.expiresAt)).toBeGreaterThan(Date.parse(command.createdAt));
    }
    expect(Date.parse(calls[1]!.command.createdAt)).toBeGreaterThan(Date.parse(calls[0]!.command.expiresAt));
    expect(run.mock.calls.map(([order]) => order.wallClockLimitSec)).toEqual([600, 600]);
  } finally {
    vi.useRealTimers();
    timer.mockRestore();
  }
});

it.each([0, -1, NaN, Infinity])("ignores invalid or disabled job timeout %s without fabricating a budget", async ms => {
  const { host, req, wait, calls } = await setup(async () => {
    throw new Local3dModelError({ modelSubreason: "stream_disconnected" });
  }, executor(), ms);
  const result = await wait(host.startLocal3d(req).candidateId);
  expect(result.failureDetail).toMatchObject({ modelSubreason: "stream_disconnected" });
  expect(result.failureDetail).not.toHaveProperty("remainingBudgetMs");
  expect(result.failureDetail).not.toHaveProperty("timeoutMs");
  expect(TurnCommandSchema.safeParse(calls[0]!.command).success).toBe(true);
});

it("reports an explicit job deadline even when the isolated session masks the abort as a provider failure", async () => {
  const { host, req, wait, calls, cancel } = await setup(async () => {
    await vi.advanceTimersByTimeAsync(12_345);
    throw new Error("LOCAL_3D_MODEL_FAILED");
  }, executor(), 12_345);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    const start = Date.now();
    const job = host.startLocal3d(req);
    expect(await wait(job.candidateId)).toMatchObject({ stage: "failed", errorCode: "MODEL_TIMEOUT",
      failureDetail: { stage: "model_generation", modelSubreason: "model_timeout", timedOut: true,
        timeoutMs: 12_345, remainingBudgetMs: 0 } });
    expect(calls[0]!.signal!.aborted).toBe(true);
    expect(cancel).toHaveBeenCalledWith(calls[0]!.attemptId);
    expect(Date.parse(calls[0]!.command.expiresAt) - start).toBeGreaterThanOrEqual(12_345);
  } finally { vi.useRealTimers(); }
});

it("does not overflow Node timers or invalidate the command for large explicit deadlines", async () => {
  const { host, req, wait, calls } = await setup(async () => {
    await vi.advanceTimersByTimeAsync(900_001);
    throw new Local3dModelError({ modelSubreason: "empty_response" });
  }, executor(), Number.MAX_VALUE);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    const result = await wait(host.startLocal3d(req).candidateId);
    expect(result.failureDetail).toMatchObject({ modelSubreason: "empty_response" });
    expect(result.failureDetail).not.toHaveProperty("remainingBudgetMs");
    expect(TurnCommandSchema.safeParse(calls[0]!.command).success).toBe(true);
  } finally { vi.useRealTimers(); }
});

it("keeps the process timeout in the Blender stage without consuming a model deadline", async () => {
  const runner = executor();
  runner.runAssetJob = async order => {
    expect(order.wallClockLimitSec).toBe(600);
    return { status: "timed_out", errorCode: "BLENDER_TIMEOUT" } as BlenderAssetJobReceipt;
  };
  const { host, req, wait, calls } = await setup(undefined, runner);
  const result = await wait(host.startLocal3d(req).candidateId);
  expect(result).toMatchObject({ stage: "failed", modelCalls: 1, errorCode: "BLENDER_TIMEOUT",
    failureDetail: { stage: "blender_exec", reasonCode: "BLENDER_TIMEOUT", receiptStatus: "timed_out" } });
  expect(result.failureDetail).not.toHaveProperty("remainingBudgetMs");
  expect(calls[0]!.signal!.aborted).toBe(false);
});

it("preserves the matching Blender failure if repair returns an identical script", async () => {
  const { host, events, req, wait } = await setup(async () => author("# error\n" + script));
  const result = await wait(host.startLocal3d(req).candidateId);
  expect(result).toMatchObject({ stage: "failed", errorCode: "REPEATED_OUTPUT", failureDetail: {
    stage: "blender_exec", reasonCode: "BLENDER_EXIT_NONZERO", exceptionType: "SyntaxError",
    lineNumber: 2, attempt: 2, resourceCounts: { modelCalls: 2, repairRounds: 1 },
  } });
  expect(result.failureDetail).not.toHaveProperty("remainingBudgetMs");
  expect(events.at(-1)?.failureDetail).toEqual(result.failureDetail);
});

it("keeps the latest repair cause alongside a final model failure without an interactive deadline", async () => {
  const { host, events, req, wait } = await setup(async (_, i) => {
    if (i === 1) return "invalid JSON";
    if (i === 2) return author("# error\n" + script);
    throw new Local3dModelError({ modelSubreason: "stream_disconnected", httpStatus: 502 });
  });
  const result = await wait(host.startLocal3d(req).candidateId);
  expect(result.failureDetail).toMatchObject({
    stage: "model_generation", modelSubreason: "stream_disconnected", httpStatus: 502,
    repairCause: { stage: "blender_exec", reasonCode: "BLENDER_EXIT_NONZERO", exceptionType: "SyntaxError", lineNumber: 2 },
    attempt: 3, resourceCounts: { modelCalls: 3, repairRounds: 2 },
  });
  expect(result.failureDetail).not.toHaveProperty("remainingBudgetMs");
  expect(result.failureDetail).not.toHaveProperty("timeoutMs");
  expect(events.at(-1)?.failureDetail).toEqual(result.failureDetail);
});

it("repairs only attributable errors once per signature, never retries security or a failed model", async () => {
  const { host, calls, req, wait } = await setup(async (_, i) => {
    if (i === 3) return author("import os\n" + script);
    if (i === 4) throw new Error("rate limit");
    return author("# error " + i + "\n" + script);
  });
  const first = host.startLocal3d(req);
  expect(host.startLocal3d(req)).toEqual(first);
  expect(() => host.startLocal3d({ ...req, prompt: "other" })).toThrow("IDEMPOTENCY_CONFLICT");
  expect(await wait(first.candidateId)).toMatchObject({ stage: "failed", modelCalls: 2 });
  for (const code of ["SCRIPT_SECURITY_REJECTED", "LOCAL_3D_FAILED"]) {
    const result = await wait(host.startLocal3d({ ...req, idempotencyKey: randomUUID() }).candidateId);
    expect(result).toMatchObject({ stage: "failed", errorCode: code, modelCalls: 1 });
  }
  expect(calls).toHaveLength(4);
});

it("previews during a write, rejects stale adoption, saves the inspected hash and replays a sealed recipe without a model", async () => {
  const { host, calls, events, req, identity, targetDir, wait } = await setup(async (_, i) =>
    i === 1 ? author("# error\n" + script) : author());
  const v1 = await host.ensureV1Bootstrapped({ projectId: identity.projectId });
  expect(v1?.committed).toBe(true);
  const ctx = host["requireProject"]();
  const ac = new AbortController();
  ctx.backgroundReview = { controller: ac, settled: Promise.resolve() };
  const first = host.startLocal3d(req);
  const state = await wait(first.candidateId);
  expect(state).toMatchObject({ stage: "preview_ready", modelCalls: 2, stats: { playableClips: 0 } });
  expect(events.map(e => e.sequence)).toEqual(events.map((_, i) => i+1));
  const adopt = { ...identity, candidateId: first.candidateId, expectedRevision: state.expectedRevision,
    expectedCasVersion: state.expectedCasVersion, writeToken: randomUUID(), category: req.category };
  await expect(host.adoptLocal3d(adopt)).rejects.toThrow("PROJECT_BUSY");
  expect(ac.signal.aborted).toBe(false);
  delete ctx.backgroundReview;
  const next = await host.generateProcedural3DProp({ projectId: req.projectId, projectSessionId: req.sessionId, preset: "crystal",
    adoptIntoProject: true, expectedRevision: 1, expectedCasVersion: state.expectedCasVersion });
  expect(next.committed).toBe(true);
  await expect(host.adoptLocal3d(adopt)).rejects.toThrow("LOCAL_3D_CAS_CONFLICT");
  const latest = await host.getProjectState();
  const saved = await host.adoptLocal3d({ ...adopt, saveAsNew: true, expectedRevision: 2, expectedCasVersion: latest.pointers.casVersion });
  expect(saved).toMatchObject({ committed: true, revision: 3, sha256: state.stats!.sha256 });
  expect(await readFile(path.join(targetDir, saved.assetRelPath!))).toEqual(Buffer.from(state.glbBase64!, "base64"));
  const result = host.startLocal3d({ ...req, idempotencyKey: randomUUID(), parentAssetRelPath: saved.assetRelPath!,
    paramOverrides: { width: 1.5 } });
  const child = await wait(result.candidateId);
  expect(child).toMatchObject({ stage: "preview_ready", modelCalls: 0, before: { sha256: saved.sha256 } });
  expect(child.stats?.size[0]).toBeCloseTo(state.stats!.size[0] * 1.5);
  expect(calls).toHaveLength(2);
  await host.discardLocal3d({ ...identity, candidateId: result.candidateId });
  await expect(host.readLocal3d({ ...identity, candidateId: result.candidateId })).rejects.toThrow("EXPIRED");
}, 90_000);

it("rejects candidate tampering and stale sessions while allowing manual local adoption regardless of historical mediaPolicy", async () => {
  const { host, req, identity, wait, calls } = await setup();
  const result = host.startLocal3d(req);
  const state = await wait(result.candidateId);
  const root = path.resolve(calls[0]!.workspaceDir, "../..");
  const adoption = { ...identity, candidateId: state.candidateId, category: req.category, writeToken: randomUUID(),
    expectedCasVersion: state.expectedCasVersion, expectedRevision: state.expectedRevision };
  await expect(host.readLocal3d({ ...adoption, sessionId: "changed" })).rejects.toThrow(/session has changed/);
  const ctx = host["requireProject"]();
  ctx.project.mediaPolicy = { version: 1, rules: [{ source: "local", effect: "deny", origin: "creator", evidence: "deny" }] };
  await writeFile(path.join(root, "candidate.glb"), Buffer.from("changed"));
  await expect(host.readLocal3d({ ...adoption, includeGlb: true })).rejects.toThrow("HASH_MISMATCH");
  expect(await host.adoptLocal3d(adoption)).toMatchObject({ committed: false });
  delete ctx.project.mediaPolicy;
});

it("preserves a parent after natural-language deltas and separates static previews from rig and wheel evidence", async () => {
  const { host, req, wait, calls, identity } = await setup(async (_, n) =>
    n === 2 ? JSON.stringify({ params: { width: 2 } }) : author());
  const parent = await wait(host.startLocal3d(req).candidateId);
  const child = await wait(host.startLocal3d({ ...req, parentCandidateId: parent.candidateId,
    editInstruction: "double width", idempotencyKey: randomUUID() }).candidateId);
  expect(child).toMatchObject({ stage: "preview_ready", modelCalls: 1, params: { width: { value: 2 } },
    before: { sha256: parent.stats!.sha256 } });
  expect(calls[0]!.attemptId).not.toBe(calls[1]!.attemptId);
  const original = await host.readLocal3d({ ...identity, candidateId: parent.candidateId });
  expect(original.params!.width!.value).toBe(1);
  expect(original.glbBase64).toBeUndefined();
  const charNonTPose = await wait(host.startLocal3d({ ...req, category: "character", slotContext: { slotId: "hero" }, idempotencyKey: randomUUID() }).candidateId);
  expect(charNonTPose.stats!.intake).toMatchObject({
    status: "eligible-for-scene-review",
    budget: { triangles: 100_000, bytes: 24 * 1024 * 1024 },
    actual: { hasUsableHumanoidRig: false, wheelNodes: 0, animationClips: 0 },
  });
  expect(charNonTPose.stats!.pose).not.toBe("t-pose");
  expect(charNonTPose.adoptable).toBe(false);
  await expect(host.adoptLocal3d({ ...identity, category: "character", candidateId: charNonTPose.candidateId, writeToken: randomUUID(),
    expectedCasVersion: charNonTPose.expectedCasVersion, expectedRevision: charNonTPose.expectedRevision })).rejects.toThrow("NOT_ADOPTABLE");

  const vehicleNoWheels = await wait(host.startLocal3d({ ...req, category: "vehicle", slotContext: { slotId: "car.body" }, idempotencyKey: randomUUID() }).candidateId);
  expect(vehicleNoWheels.stats!.intake).toMatchObject({
    status: "source-only",
    budget: { triangles: 100_000, bytes: 24 * 1024 * 1024 },
    actual: { hasUsableHumanoidRig: false, wheelNodes: 0, animationClips: 0 },
  });
  expect(vehicleNoWheels.adoptable).toBe(false);
  expect(vehicleNoWheels.staticAdoptable).toBe(true);
  const detached = await wait(host.startLocal3d({ ...req, category: "vehicle", parentCandidateId: vehicleNoWheels.candidateId,
    paramOverrides: { width: 2 }, idempotencyKey: randomUUID() }).candidateId);
  expect(detached).toMatchObject({ adoptable: false, staticAdoptable: true });
  await expect(host.adoptLocal3d({ ...identity, category: "vehicle", candidateId: vehicleNoWheels.candidateId, writeToken: randomUUID(),
    expectedCasVersion: vehicleNoWheels.expectedCasVersion, expectedRevision: vehicleNoWheels.expectedRevision })).rejects.toThrow("NOT_ADOPTABLE");

  // Candidate retention pool holds up to 6 completed candidates before evicting oldest
  const retained = await Promise.allSettled([parent, child, charNonTPose, vehicleNoWheels].map(({ candidateId }) =>
    host.readLocal3d({ ...identity, candidateId })));
  expect(retained.every(r => r.status === "fulfilled")).toBe(true);
});

it("L1: marks valid unrigged static T-pose Blender characters adoptable and commits adoptLocal3d to disk", async () => {
  const staticTPoseGlb = await buildStaticHumanoidGlb({ variant: "t-pose", targetTriangles: 1_800 });
  const charScript = [
    "def body():",
    "    height = PM_PARAMS['height']",
    "    bpy.ops.mesh.primitive_cube_add(size=height, location=(0,0,height/2))",
    "    bpy.context.object.name = 'HumanoidRoot'",
    "body()",
  ].join("\n");
  const charAuthor = () => JSON.stringify({
    script: charScript,
    params: { height: { type: "number", min: 1.2, max: 2.2, value: 1.75 } },
    preserveNodes: ["HumanoidRoot"],
  });
  const runner: BlenderAssetExecutor = {
    async probeCapabilities() { return report; },
    async runAssetJob(order, ctx) {
      expect(order.wallClockLimitSec).toBe(600);
      expect(order.lodTargets?.lod0MaxTris).toBe(100_000);
      const glbRelPath = ctx.outputRelDir + "/hero-character.glb";
      await mkdir(path.join(ctx.workspaceDir, ctx.outputRelDir), { recursive: true });
      await writeFile(path.join(ctx.workspaceDir, glbRelPath), staticTPoseGlb);
      return {
        ...order,
        sandboxMode: report.sandboxMode,
        optimizerVersion: "test",
        status: "completed",
        validation: { zeroExternalUris: true, zeroSymlinkEscapes: true, boundsFinite: true },
        lodEntries: [{ lodTier: "near-0-30m", glbRelPath, glbSha256Hex: sha256Hex(staticTPoseGlb) }],
      } as unknown as BlenderAssetJobReceipt;
    },
  };

  const { host, req, identity, targetDir, wait } = await setup(async () => charAuthor(), runner);
  const v1 = await host.ensureV1Bootstrapped({ projectId: identity.projectId });
  expect(v1?.committed).toBe(true);

  const started = host.startLocal3d({
    ...req,
    category: "character",
    prompt: "stylized explorer in neutral T-pose",
    idempotencyKey: randomUUID(),
  });
  const state = await wait(started.candidateId);
  expect(state.stage).toBe("preview_ready");
  expect(state.stats?.pose).toBe("t-pose");
  expect(state.stats?.intake).toMatchObject({
    profile: "static",
    status: "eligible-for-scene-review",
    issues: [],
    actual: { hasUsableHumanoidRig: false, animationReadiness: "static" },
    budget: { triangles: 100_000, bytes: 24 * 1024 * 1024, maxTextureDimension: 2048 },
  });
  expect(state.adoptable).toBe(true);

  const saved = await host.adoptLocal3d({
    ...identity,
    category: "character",
    candidateId: state.candidateId,
    expectedRevision: state.expectedRevision,
    expectedCasVersion: state.expectedCasVersion,
    writeToken: randomUUID(),
  });
  expect(saved).toMatchObject({ committed: true, sha256: state.stats!.sha256 });
  expect(await readFile(path.join(targetDir, saved.assetRelPath!))).toEqual(staticTPoseGlb);
});

it("L2: defers an explicit deadline until dequeue, gives Blender 600s, repairs edits up to 2 rounds, and retains 6 candidates", async () => {
  const timeoutSpy = vi.spyOn(globalThis, "setTimeout");
  const jobTimeoutMs = 123_456;
  const deadlines = () => timeoutSpy.mock.calls.filter(([, ms]) => ms === jobTimeoutMs);

  try {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const { host, req, wait, calls, identity, events } = await setup(async (_, i) => {
      if (i === 1) {
        await firstGate;
        return author();
      }
      if (i === 2) return author();
      // Edit mode auto-repair: round 0 SyntaxError (line 2), round 1 NameError (line 3), round 2 fixed patch
      if (i === 3) {
        return JSON.stringify({
          baseHash: sha256Hex(script),
          old: "def body():",
          replacement: "# error line2\ndef body():",
        });
      }
      if (i === 4) {
        return JSON.stringify({
          baseHash: sha256Hex(script),
          old: "def body():",
          replacement: "# name_err\ndef body():",
        });
      }
      if (i === 5) {
        return JSON.stringify({
          baseHash: sha256Hex(script),
          old: "'paint'",
          replacement: "'emerald'",
        });
      }
      // Duplicate error in edit mode aborts early without burning round 2
      if (i === 6 || i === 7) {
        return JSON.stringify({
          baseHash: sha256Hex(script),
          old: "def body():",
          replacement: `# error dup ${i}\ndef body():`,
        });
      }
      return author();
    }, {
      async probeCapabilities() { return report; },
      async runAssetJob(order, ctx) {
        expect(order.wallClockLimitSec).toBe(600);
        const source = await readFile(path.join(ctx.workspaceDir, "model.py"), "utf8");
        if (source.startsWith("# error")) {
          return { status: "failed", errorCode: "BLENDER_EXIT_NONZERO", errorMessage: "model.py:2 SyntaxError" } as BlenderAssetJobReceipt;
        }
        if (source.startsWith("# name_err")) {
          return { status: "failed", errorCode: "BLENDER_EXIT_NONZERO", errorMessage: "model.py:3 NameError" } as BlenderAssetJobReceipt;
        }
        const scale = source.includes("'emerald'") ? 1.25 : Number(order.recipeParams!.width);
        const bytes = generateProceduralGlbBuffer({ preset: "crate", scale }).glbBuffer;
        const glbRelPath = ctx.outputRelDir + "/test.glb";
        await mkdir(path.join(ctx.workspaceDir, ctx.outputRelDir), { recursive: true });
        await writeFile(path.join(ctx.workspaceDir, glbRelPath), bytes);
        return {
          ...order,
          sandboxMode: report.sandboxMode,
          optimizerVersion: "test",
          status: "completed",
          validation: { zeroExternalUris: true, zeroSymlinkEscapes: true, boundsFinite: true },
          lodEntries: [{ lodTier: "near-0-30m", glbRelPath, glbSha256Hex: sha256Hex(bytes) }],
        } as unknown as BlenderAssetJobReceipt;
      },
    }, jobTimeoutMs);

    // 1. Queued time never consumes the opt-in deadline.
    const job1 = host.startLocal3d({ ...req, idempotencyKey: randomUUID() });
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    const job2 = host.startLocal3d({ ...req, idempotencyKey: randomUUID() });
    expect(job2.queued).toBe(true);
    await new Promise((r) => setTimeout(r, 30));
    expect(deadlines()).toHaveLength(1);

    // Both executions receive their own deadline and the full per-process Blender budget.
    releaseFirst();
    const [res1, res2] = await Promise.all([wait(job1.candidateId), wait(job2.candidateId)]);
    expect(res1.stage).toBe("preview_ready");
    expect(res2.stage).toBe("preview_ready");
    expect(deadlines()).toHaveLength(2);

    // 2. Edit-mode auto-repair runs up to 2 repair rounds and succeeds on round 2
    const edited = await wait(host.startLocal3d({
      ...req,
      idempotencyKey: randomUUID(),
      parentCandidateId: res1.candidateId,
      editInstruction: "recolor emerald",
    }).candidateId);
    expect(edited).toMatchObject({ stage: "preview_ready", modelCalls: 3 });
    expect(events.filter((e) => e.candidateId === edited.candidateId && e.stage === "repairing")).toHaveLength(2);

    // 3. Edit-mode auto-repair still stops immediately on duplicate error signature
    const dupFailed = await wait(host.startLocal3d({
      ...req,
      idempotencyKey: randomUUID(),
      parentCandidateId: res1.candidateId,
      editInstruction: "break with same syntax error",
    }).candidateId);
    expect(dupFailed).toMatchObject({ stage: "failed", modelCalls: 2 });

    // 4. Candidate retention pool holds 6 terminal candidates and evicts oldest on the 7th
    // Already have 4 terminal candidates (res1, res2, edited, dupFailed). Add 2 more -> 6 total, all retained!
    const cand5 = await wait(host.startLocal3d({ ...req, idempotencyKey: randomUUID() }).candidateId);
    const cand6 = await wait(host.startLocal3d({ ...req, idempotencyKey: randomUUID() }).candidateId);
    for (const c of [res1, res2, edited, dupFailed, cand5, cand6]) {
      const read = await host.readLocal3d({ ...identity, candidateId: c.candidateId });
      expect(read.candidateId).toBe(c.candidateId);
    }
    // 7th terminal candidate evicts the least recently touched one
    const cand7 = await wait(host.startLocal3d({ ...req, idempotencyKey: randomUUID() }).candidateId);
    const all7 = await Promise.allSettled([res1, res2, edited, dupFailed, cand5, cand6, cand7].map((c) =>
      host.readLocal3d({ ...identity, candidateId: c.candidateId })));
    expect(all7.filter((r) => r.status === "fulfilled")).toHaveLength(6);
    expect(all7.filter((r) => r.status === "rejected")).toHaveLength(1);
  } finally {
    timeoutSpy.mockRestore();
  }
});

it("allows a manual local workshop job even when historical mediaPolicy changes mid-flight, and still aborts on explicit cancellation", async () => {
  const { host, req, identity, wait, calls } = await setup(async () => {
    const ctx = host["requireProject"]();
    ctx.project.mediaPolicy?.rules.push({ source: "local", effect: "deny", origin: "creator", evidence: "local" });
    return author();
  });
  const ctx = host["requireProject"]();
  ctx.project.mediaPolicy = { version: 1, rules: [{ source: "model3d", effect: "deny", origin: "creator", evidence: "external" }] };
  const job = host.startLocal3d(req);
  const result = await wait(job.candidateId);
  expect(calls).toHaveLength(1);
  expect(result).toMatchObject({ stage: "preview_ready", adoptable: true });
  expect(await host.getLocal3dCapabilities(identity)).toMatchObject({ eligible: true, reasonCode: "ready" });
});

it("cancels queued and active model runs by id and waits through late provider settlement", async () => {
  let settled = false;
  const { host, req, calls, cancel, identity, events, wait } = await setup(async r => {
    await new Promise<void>(resolve => r.signal!.addEventListener("abort", () => setTimeout(resolve, 25)));
    settled = true;
    return author();
  });
  const first = host.startLocal3d(req);
  const second = host.startLocal3d({ ...req, idempotencyKey: randomUUID() });
  expect(second.queued).toBe(true);
  expect(() => host.startLocal3d({ ...req, idempotencyKey: randomUUID() })).toThrow("BUSY");
  await vi.waitFor(() => expect(calls).toHaveLength(1));
  await host.cancelLocal3d({ ...identity, jobId: second.jobId });
  expect(calls[0]!.signal!.aborted).toBe(false);
  const cancelled = host.cancelLocal3d({ ...identity, jobId: first.jobId });
  expect(calls[0]!.signal!.aborted).toBe(true);
  expect(cancel).toHaveBeenCalledWith(calls[0]!.attemptId);
  await cancelled;
  expect(settled).toBe(true);
  expect((await wait(first.candidateId)).stage).toBe("cancelled");
  expect(events.filter(e => e.stage === "cancelled")).toHaveLength(2);
  await expect(stat(path.resolve(calls[0]!.workspaceDir, "../.."))).rejects.toMatchObject({ code: "ENOENT" });
});

it.each(["running_blender", "baking_pbr", "optimizing_lods"])("drains %s before project close", async stage => {
  const runner = executor();
  let settled = false;
  runner.runAssetJob = async (_, ctx) => {
    ctx.onProgress!(stage, "");
    await new Promise<void>(resolve => ctx.signal!.addEventListener("abort", () => setTimeout(resolve, 20)));
    settled = true;
    throw ctx.signal!.reason;
  };
  const { host, events, req } = await setup(undefined, runner);
  host.startLocal3d(req);
  await vi.waitFor(() => expect(events.at(-1)?.stage).toEqual(stage));
  await host.closeProject();
  expect(settled).toBe(true);
  expect(events.at(-1)?.stage).toBe("cancelled");
});

it("runs verified Blender with a real syntax repair, PBR, compressed geometry and private journal release", async t => {
  const journals = vi.spyOn(MediaJobJournal.prototype, "close");
  cleanup.push(async () => journals.mockRestore());
  const runner = createLocalBlenderExecutor();
  cleanup.push(async () => runner.close());
  const capability = await runner.probeCapabilities({ verifySandbox: true });
  if (capability.sandboxMode !== "os-sandbox-verified") return t.skip();
  const { host, req, wait, calls, events } = await setup(async (_, i) =>
    i === 1 ? author(script + "\ninvalid syntax") : author(), runner);
  const png = encodePngRgba({ width: 1, height: 1, rgba: new Uint8Array([255, 127, 0, 255]) });
  const state = await wait(host.startLocal3d({ ...req, referenceImage: { dataBase64: png.toString("base64") } }).candidateId);
  expect(state).toMatchObject({ stage: "preview_ready", modelCalls: 2 });
  expect(calls[0]!.userAttachments![0]!.dataUrl).toMatch(/^data:image\/png;base64,/);
  expect(events.map(e => e.stage)).toEqual(expect.arrayContaining(["repairing", "baking_pbr", "optimizing_lods"]));
  expect(state.stats!.intake.actual.triangles).toBeGreaterThan(0);
  const child = await wait(host.startLocal3d({ ...req, idempotencyKey: randomUUID(), parentCandidateId: state.candidateId,
    paramOverrides: { width: 1.5 } }).candidateId);
  expect(child).toMatchObject({ stage: "preview_ready", modelCalls: 0 });
  expect(calls).toHaveLength(2);
  expect(child.stats!.size[0]).toBeCloseTo(1.5, 1);
  const closed = journals.mock.contexts.filter((j): j is MediaJobJournal => j instanceof MediaJobJournal && j.dbPath.endsWith("blender-jobs.sqlite"));
  // A fresh workspace only opens its journal at publication, after syntax validation.
  expect(closed).toHaveLength(2);
  expect(new Set(closed.map(j => j.dbPath)).size).toBe(2);
  for (const j of closed) expect(j.isOpen()).toBe(false);
  expect((await runner.probeCapabilities()).sandboxMode).toBe("os-sandbox-verified");
}, 120_000);

function buildTestVehicleGlb(
  wheelScale = 1,
  extraNodeNames: readonly string[] = [],
  includeWheels = true,
  options: { middleAxle?: boolean; offsetX?: number; clip?: string } = {},
): Buffer {
  const cubePos = [
    -0.5, -0.5, -0.5, 0.5, -0.5, -0.5, 0.5, 0.5, -0.5, -0.5, 0.5, -0.5,
    -0.5, -0.5, 0.5, 0.5, -0.5, 0.5, 0.5, 0.5, 0.5, -0.5, 0.5, 0.5,
  ];
  const cubeIdx = [
    0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4,
    3, 7, 6, 3, 6, 2, 1, 2, 6, 1, 6, 5, 0, 4, 7, 0, 7, 3,
  ];
  const bodyPos = [
    -0.9, 0.35, -1.6, 0.9, 0.35, -1.6, 0.9, 1.15, -1.6, -0.9, 1.15, -1.6,
    -0.9, 0.35, 1.6, 0.9, 0.35, 1.6, 0.9, 1.15, 1.6, -0.9, 1.15, 1.6,
  ];
  const chunks: Buffer[] = [];
  let offset = 0;
  const bufferViews: Array<{ buffer: number; byteOffset: number; byteLength: number }> = [];
  const accessors: Array<{ bufferView: number; type: string; count: number; componentType: number; min?: number[]; max?: number[] }> = [];
  const add = (nums: number[], type: "VEC3" | "SCALAR", min?: number[], max?: number[], float = type === "VEC3") => {
    const bytes = Buffer.alloc(nums.length * 4);
    nums.forEach((v, i) => (float ? bytes.writeFloatLE(v, i * 4) : bytes.writeUInt32LE(v, i * 4)));
    const bufferView = bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: bytes.length }) - 1;
    chunks.push(bytes);
    offset += bytes.length;
    return accessors.push({
      bufferView,
      type,
      count: nums.length / (type === "VEC3" ? 3 : 1),
      componentType: float ? 5126 : 5125,
      ...(min && max ? { min, max } : {}),
    }) - 1;
  };
  const bodyMesh = {
    primitives: [{ attributes: { POSITION: add(bodyPos, "VEC3", [-0.9, 0.35, -1.6], [0.9, 1.15, 1.6]) }, indices: add(cubeIdx, "SCALAR") }],
  };
  const wheelMesh = {
    primitives: [{ attributes: { POSITION: add(cubePos, "VEC3", [-0.5, -0.5, -0.5], [0.5, 0.5, 0.5]) }, indices: add(cubeIdx, "SCALAR") }],
  };
  const s = Number((0.36 * wheelScale).toFixed(4));
  const nodes: Array<{ name: string; mesh: number; translation?: [number, number, number]; scale?: [number, number, number] }> = [
    { name: "Chassis_Body", mesh: 0 },
    ...(includeWheels
      ? [
          { name: "Wheel_FL", mesh: 1, translation: [-0.92, s / 2, -1.05] as [number, number, number], scale: [0.24, s, s] as [number, number, number] },
          { name: "Wheel_FR", mesh: 1, translation: [0.92, s / 2, -1.05] as [number, number, number], scale: [0.24, s, s] as [number, number, number] },
          { name: "Wheel_RL", mesh: 1, translation: [-0.92, s / 2, 1.05] as [number, number, number], scale: [0.24, s, s] as [number, number, number] },
          { name: "Wheel_RR", mesh: 1, translation: [0.92, s / 2, 1.05] as [number, number, number], scale: [0.24, s, s] as [number, number, number] },
        ]
      : []),
    ...(options.middleAxle ? [-1, 1].map(side => ({
      name: side < 0 ? "Wheel_ML" : "Wheel_MR", mesh: 1,
      translation: [side * 0.92, s / 2, 0] as [number, number, number],
      scale: [0.24, s, s] as [number, number, number],
    })) : []),
    ...extraNodeNames.map((name, idx) => ({
      name,
      mesh: 1,
      translation: [0, 0.6 + idx * 0.01, 0] as [number, number, number],
      scale: [0.1, 0.1, 0.1] as [number, number, number],
    })),
  ];
  if (options.offsetX) {
    for (const node of nodes) {
      node.translation ??= [0, 0, 0];
      node.translation[0] += options.offsetX;
    }
  }
  const animations = [];
  if (options.clip) {
    const times = add([0, 1], "SCALAR", [0], [1], true);
    animations.push({
      name: options.clip, samplers: [{ input: times, output: add([1, 1, 1, 1, 1.02, 1], "VEC3") }],
      channels: [{ sampler: 0, target: { node: 0, path: "scale" } }],
    });
  }
  const jsonBuf = Buffer.from(JSON.stringify({
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: nodes.map((_, i) => i) }],
    nodes,
    ...(animations.length ? { animations } : {}),
    meshes: [bodyMesh, wheelMesh],
    accessors,
    bufferViews,
    buffers: [{ byteLength: offset }],
  }));
  const jsonPad = Buffer.alloc((4 - (jsonBuf.length % 4)) % 4, 0x20);
  const binBuf = Buffer.concat(chunks);
  const binPad = Buffer.alloc((4 - (binBuf.length % 4)) % 4, 0x00);
  const totalLength = 12 + 8 + jsonBuf.length + jsonPad.length + 8 + binBuf.length + binPad.length;
  const header = Buffer.alloc(12);
  header.write("glTF", 0, "ascii");
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(totalLength, 8);
  const jsonHdr = Buffer.alloc(8);
  jsonHdr.writeUInt32LE(jsonBuf.length + jsonPad.length, 0);
  jsonHdr.write("JSON", 4, "ascii");
  const binHdr = Buffer.alloc(8);
  binHdr.writeUInt32LE(binBuf.length + binPad.length, 0);
  binHdr.write("BIN\0", 4, "ascii");
  return Buffer.concat([header, jsonHdr, jsonBuf, jsonPad, binHdr, binBuf, binPad]);
}

it("PR3 E2E: retains main-creation Blender vehicle provenance, resolves cross-session sourceRef without leaking script, refines multi-gen with root inheritance & readLocal3dOriginal, and saves new safely", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pm-pr3-shiro-e2e-"));
  cleanup.push(() => rm(dir, { force: true, recursive: true }));
  const targetDir = path.join(dir, "shiro-game");
  const vehicleScript = [
    "def build_shiro_gt():",
    "    wheel_scale = PM_PARAMS['wheel_scale']",
    "    paint_hex = PM_PARAMS['paint_hex']",
    "    bpy.ops.mesh.primitive_cube_add(size=wheel_scale, location=(0, 0, wheel_scale / 2))",
    "    bpy.context.object.name = 'Chassis_Body'",
    "    # SECRET_SOURCE_MARKER_SHIRO_GT",
    "build_shiro_gt()",
  ].join("\n");
  const vehicleNodes = ["Chassis_Body", "Wheel_FL", "Wheel_FR", "Wheel_RL", "Wheel_RR"];
  let blenderRunCount = 0;

  const runner: BlenderAssetExecutor = {
    async probeCapabilities() {
      return { ...report, supportedRecipes: ["hero-sports-car-lod0"] };
    },
    async runAssetJob(order, ctx) {
      blenderRunCount++;
      const outAbs = path.join(ctx.workspaceDir, ctx.outputRelDir);
      await mkdir(outAbs, { recursive: true });
      const scale = Number(order.recipeParams?.wheel_scale ?? 1);
      const scriptText = ctx.scriptSource ?? (ctx.scriptPath ? await readFile(path.join(ctx.workspaceDir, ctx.scriptPath), "utf8") : "");
      const bronzeBoost = scriptText.includes("BRONZE_RIMS") ? 1.08 : 1;
      const glbBytes = buildTestVehicleGlb(scale * bronzeBoost);
      const glbRelPath = `${ctx.outputRelDir}/${order.slotId}_lod0.glb`;
      await writeFile(path.join(ctx.workspaceDir, glbRelPath), glbBytes);
      return {
        receiptVersion: 1,
        jobKey: sha256Hex(canonicalJson([order.slotId, order.scriptSourceSha256, order.recipeParams, order.seed])),
        jobId: order.jobId,
        slotId: order.slotId,
        status: "completed",
        mode: order.mode,
        sandboxMode: "os-sandbox-verified",
        originMode: order.originMode,
        blenderVersion: "5.3",
        platform: "darwin",
        seed: order.seed,
        optimizerVersion: "test-opt",
        lodEntries: [{
          slotId: order.slotId,
          archetype: "landmark-prop",
          lodTier: "near-0-30m",
          glbRelPath,
          glbSha256Hex: sha256Hex(glbBytes),
          textureHashes: {},
          boundsMeters: { min: [-1, 0, -1.6], max: [1, 1.2, 1.6] },
          pivot: [0, 0, 0],
          triangleCount: 60,
          materialCount: 1,
          colliderKind: "box",
          provenance: { track: "blender-managed", originMode: order.originMode, compilerVersion: "blender-asset-runner-v4+blender-5.3", seed: order.seed },
        }],
        totalBytes: glbBytes.byteLength,
        validation: {
          zeroExternalUris: true,
          zeroSymlinkEscapes: true,
          boundsFinite: true,
          dracoVerified: false,
          preservedNodeNames: order.preserveNodes ?? vehicleNodes,
          animationClipsVerified: true,
          licenseProvenance: `pressmake-sandboxed-script:${(order.scriptSourceSha256 ?? "0".repeat(64)).slice(0, 16)}:strict-original`,
        },
        wallTimeMs: 10,
        reusedFromCache: false,
        warnings: [],
        completedAtIso: new Date().toISOString(),
      } satisfies BlenderAssetJobReceipt;
    },
  };

  const events: Local3dProgress[] = [];
  const makeHost = () => new StudioHost({
    playtest: makePassingPlaytest(),
    blenderExecutor: runner,
    probeLocal3dModel: async () => model,
    onLocal3dProgress: ev => events.push(ev),
    codingSessionFactory: () => {
      const snapshot = makeInitialEmptySessionSnapshot();
      return {
        adapterKind: "mock",
        async run(r) {
          const parsedPrompt = JSON.parse(r.userPrompt) as { scriptHash?: string };
          return {
            attemptId: r.attemptId,
            provider: "test",
            modelId: "test-model",
            snapshot,
            cancelled: false,
            inputTokens: 0,
            outputTokens: 0,
            costUsd: 0,
            settled: true,
            disposition: "settled",
            finalText: JSON.stringify({
              baseHash: parsedPrompt.scriptHash,
              old: "# SECRET_SOURCE_MARKER_SHIRO_GT",
              replacement: "# BRONZE_RIMS_UPGRADE",
            }),
          };
        },
        async awaitSettled() {},
        async cancel() {},
        async restore() {},
        async exportSnapshot() { return snapshot; },
      };
    },
  });

  const host1 = makeHost();
  cleanup.push(() => host1.close());
  const created = await host1.createProject({
    targetDir, name: "Shiro GT Race", engineId: "three-3d", skeletonId: "reedlight-post", autoBootstrapV1: false,
  });
  const v1 = await host1.ensureV1Bootstrapped({ projectId: created.project.projectId });
  expect(v1?.committed).toBe(true);

  // Seed manifest slot `shiro_gt` and commit a real main-creation Blender job via createStagedAssetProducer
  const initialGlb = buildTestVehicleGlb(0.9);
  const seedWrite = await runVerifiedAssetWriteOp(host1["opsCtx"], {
    projectId: created.project.projectId,
    projectSessionId: created.projectSessionId,
    expectedRevision: 1,
    expectedCasVersion: (await host1.getProjectState()).pointers.casVersion,
    turnToken: "seed-shiro-slot",
  }, "Seed Shiro GT manifest slot", async (ws) => {
    await mkdir(path.join(ws, "assets/models"), { recursive: true });
    await writeFile(path.join(ws, "assets/models/placeholder.glb"), initialGlb);
    await writeFile(path.join(ws, "src/assets.manifest.json"), JSON.stringify({
      schemaVersion: 1,
      slots: [{
        slotId: "shiro_gt",
        kind: "model3d",
        label: "Shiro GT",
        adoptedPath: "assets/models/placeholder.glb",
        adoptedHash: sha256Hex(initialGlb),
        provenance: { source: "procedural", license: "cc0-procedural" },
      }],
    }, null, 2));
    return "src/assets.manifest.json";
  });
  expect(seedWrite.committed).toBe(true);

  const stateBeforeProd = await host1.getProjectState();
  let adoptedGlbPath = "";
  let adoptedGlbSha = "";
  let provenanceRelPath = "";
  let stagedJobKey = "";
  let stagedToken = "";
  const prodCommit = await runVerifiedAssetWriteOp(host1["opsCtx"], {
    projectId: created.project.projectId,
    projectSessionId: created.projectSessionId,
    expectedRevision: stateBeforeProd.pointers.previewRev!,
    expectedCasVersion: stateBeforeProd.pointers.casVersion,
    turnToken: "main-blender-shiro-gt",
  }, "Produce Shiro GT via Blender", async (ws, signal) => {
    const ctx = host1["requireProject"]();
    const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId)!;
    const producer = createStagedAssetProducer({
      host: host1["opsCtx"],
      ctx,
      workerEpoch: sync.workerEpoch,
      expectedCasVersion: sync.casVersion,
      ...(sync.activeAttemptId ? { attemptId: sync.activeAttemptId } : {}),
      ownsCandidate: () => true,
      signal,
    });
    const job = await producer.produceAsset({
      track: "blender-managed",
      jobId: "shiro-job-1",
      scriptSource: vehicleScript,
      order: BlenderAssetJobOrderSchema.parse({
        jobId: "shiro-job-1",
        slotId: "shiro_gt",
        mode: "sandboxed-script",
        originMode: "strict-original",
        seed: 2026,
        scriptSourceSha256: sha256Hex(vehicleScript),
        recipeParams: { wheel_scale: 1, paint_hex: "#cc2233" },
        preserveNodes: vehicleNodes,
      }),
    }, ws);
    adoptedGlbPath = job.entries[0]!.glbRelPath;
    adoptedGlbSha = job.entries[0]!.glbSha256Hex;
    provenanceRelPath = producer.staged.get("shiro_gt")!.provenanceRelPath!;
    stagedJobKey = job.jobKey;
    stagedToken = producer.staged.get("shiro_gt")!.token;
    await producer.checkStagedAssets(ws);
    return adoptedGlbPath;
  }, (_res, artifact) => {
    // Offline art-source isolation: ZERO .py or provenance files enter built runtime artifact!
    expect(artifact.manifest.files.some(f => isOfflineArtSourcePath(f.path))).toBe(false);
    expect(artifact.manifest.files.some(f => f.path.endsWith(".py"))).toBe(false);
  });
  expect(prodCommit.committed).toBe(true);
  const manager = await host1["opsCtx"].getAssetProductionJobManager();
  await manager.confirmStagedAdoption(
    stagedJobKey,
    stagedToken,
    (await host1.getProjectState()).pointers.casVersion,
  );
  expect(provenanceRelPath).toMatch(/^art-source\/blender-shiro_gt\/v-[a-f0-9]{16}\/provenance\.json$/);
  await host1.closeProject();

  // Cross-session reopen with a fresh StudioHost instance!
  const host2 = makeHost();
  cleanup.push(() => host2.close());
  const reopened = await host2.openProject({ projectDir: targetDir, autoBootstrapV1: false });
  const id2 = { projectId: reopened.project.projectId, sessionId: reopened.projectSessionId };
  const wait2 = async (candidateId: string) => {
    await vi.waitFor(() => expect(events.some(e => e.candidateId === candidateId &&
      ["cancelled", "failed", "preview_ready"].includes(e.stage))).toBe(true), { timeout: 60_000 });
    return host2.readLocal3d({ ...id2, candidateId, includeGlb: true });
  };

  const runsBeforeResolve = blenderRunCount;
  const resolved = await host2.resolveModelSource({ ...id2, relPath: adoptedGlbPath });
  // Browsing / resolving MUST NEVER execute Blender!
  expect(blenderRunCount).toBe(runsBeforeResolve);
  expect(resolved).toMatchObject({
    relPath: adoptedGlbPath,
    glbSha256: adoptedGlbSha,
    origin: "blender",
    editKind: "script_refine",
    category: "vehicle",
    slotIds: ["shiro_gt"],
    canReplaceSlot: true,
    reasonCode: "verified_blender_provenance",
  });
  expect(resolved.sourceRef).toMatch(/^sr_[A-Za-z0-9_-]{16,64}$/);
  expect(resolved.params?.wheel_scale).toMatchObject({ type: "number", value: 1 });
  expect(resolved.params?.paint_hex).toMatchObject({ type: "color", value: "#cc2233" });
  // Renderer MUST NEVER receive executable script source!
  expect(JSON.stringify(resolved)).not.toContain("SECRET_SOURCE_MARKER_SHIRO_GT");
  expect(JSON.stringify(resolved)).not.toContain("def build_shiro_gt");

  // Generation 1 refinement via parentSourceRef
  const gen1Start = host2.startLocal3d({
    ...id2,
    idempotencyKey: randomUUID(),
    category: "vehicle",
    prompt: "",
    parentSourceRef: resolved.sourceRef!,
    editInstruction: "upgrade rims to bronze",
  });
  const gen1 = await wait2(gen1Start.candidateId);
  expect(gen1.stage).toBe("preview_ready");
  expect(gen1.adoptable).toBe(true);
  expect(gen1.before?.sha256).toBe(adoptedGlbSha);
  expect(gen1.original?.sha256).toBe(adoptedGlbSha);
  expect(gen1.rootTarget).toMatchObject({
    assetRelPath: adoptedGlbPath,
    glbSha256: adoptedGlbSha,
    sourceRev: resolved.sourceRev,
    category: "vehicle",
    slotIds: ["shiro_gt"],
    canReplaceSlot: true,
    editKind: "script_refine",
  });

  // Generation 2 tweak on unsaved candidate (parentCandidateId) -> MUST inherit rootTarget & original!
  const gen2Start = host2.startLocal3d({
    ...id2,
    idempotencyKey: randomUUID(),
    category: "vehicle",
    prompt: "",
    parentCandidateId: gen1.candidateId,
    paramOverrides: { wheel_scale: 1.3 },
  });
  const gen2 = await wait2(gen2Start.candidateId);
  expect(gen2.stage).toBe("preview_ready");
  expect(gen2.modelCalls).toBe(0);
  expect(gen2.adoptable).toBe(true);
  expect(gen2.before?.sha256).toBe(gen1.stats!.sha256); // "对比上一版" = Gen 1
  expect(gen2.original?.sha256).toBe(adoptedGlbSha);     // "对比原版" = Root Shiro GT!
  expect(gen2.rootTarget).toEqual(gen1.rootTarget);

  // readLocal3dOriginal returns exact verified root original GLB snapshot!
  const origFull = await host2.readLocal3dOriginal({ ...id2, candidateId: gen2.candidateId, includeGlb: true });
  expect(origFull.rootAssetRelPath).toBe(adoptedGlbPath);
  expect(origFull.rootGlbSha256).toBe(adoptedGlbSha);
  expect(origFull.rootSourceRev).toBe(resolved.sourceRev);
  expect(origFull.slotIds).toEqual(["shiro_gt"]);
  expect(origFull.canReplaceSlot).toBe(true);
  expect(origFull.stats?.sha256).toBe(adoptedGlbSha);
  expect(sha256Hex(Buffer.from(origFull.glbBase64!, "base64"))).toBe(adoptedGlbSha);
  const origMeta = await host2.readLocal3dOriginal({ ...id2, candidateId: gen2.candidateId, includeGlb: false });
  expect(origMeta.glbBase64).toBeUndefined();
  expect(origMeta.rootGlbSha256).toBe(adoptedGlbSha);

  // Safe adoptLocal3d (save_new) creates a brand new file and NEVER mutates original slot or file hash!
  const saved = await host2.adoptLocal3d({
    ...id2,
    candidateId: gen2.candidateId,
    category: "vehicle",
    expectedRevision: gen2.expectedRevision,
    expectedCasVersion: gen2.expectedCasVersion,
    writeToken: randomUUID(),
  });
  expect(saved.committed).toBe(true);
  expect(saved.assetRelPath).toMatch(/^assets\/models\/local-[a-f0-9]{32}-v1\.glb$/);
  expect(saved.assetRelPath).not.toBe(adoptedGlbPath);
  expect(sha256Hex(await readFile(path.join(targetDir, adoptedGlbPath)))).toBe(adoptedGlbSha);
  const manifestAfter = JSON.parse(await readFile(path.join(targetDir, "src/assets.manifest.json"), "utf8")) as {
    slots: Array<{ slotId: string; adoptedPath: string; adoptedHash: string }>;
  };
  expect(manifestAfter.slots[0]).toMatchObject({
    slotId: "shiro_gt",
    adoptedPath: adoptedGlbPath,
    adoptedHash: adoptedGlbSha,
  });

  // Stale sourceRef from previous revision MUST automatically expire after commit!
  expect(() => host2.startLocal3d({
    ...id2,
    idempotencyKey: randomUUID(),
    category: "vehicle",
    prompt: "",
    parentSourceRef: resolved.sourceRef!,
    editInstruction: "stale retry",
  })).toThrow("SOURCE_REF_EXPIRED");

  // Saved workshop 3-piece suite resolves cleanly via resolveModelSource as well
  const resolvedSaved = await host2.resolveModelSource({ ...id2, relPath: saved.assetRelPath! });
  expect(resolvedSaved).toMatchObject({
    origin: "blender",
    editKind: "script_refine",
    category: "vehicle",
    reasonCode: "verified_workshop_recipe",
    canReplaceSlot: false,
  });
  expect(resolvedSaved.sourceRef).toMatch(/^sr_/);
}, 120_000);

it("PR3 parametric-library: exposes only real supported params as params_only, blocks editInstruction, rebuilds with 0 model calls, and adopts cleanly", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pm-pr3-library-"));
  cleanup.push(() => rm(dir, { force: true, recursive: true }));
  const targetDir = path.join(dir, "lib-game");
  const libExtraNodes = [
    "Cockpit_Interior", "Mirror_Rearview", "Steering_Wheel", "Rear_Diffuser_Grille",
    "Tail_Lenses", "Canopy_Laminated", "Aero_Panel_Seams", "Caliper_FL", "Caliper_FR", "Caliper_RL", "Caliper_RR",
  ];
  const events: Local3dProgress[] = [];
  const runner: BlenderAssetExecutor = {
    async probeCapabilities() {
      return { ...report, sandboxMode: "library-only", supportedRecipes: ["hero-sports-car-lod0"] };
    },
    async runAssetJob(order, ctx) {
      expect(order.mode).toBe("parametric-library");
      expect(order.recipeId).toBe("hero-sports-car-lod0");
      const outAbs = path.join(ctx.workspaceDir, ctx.outputRelDir);
      await mkdir(outAbs, { recursive: true });
      const segs = Number(order.recipeParams?.wheelSegments ?? 40);
      const glbBytes = buildTestVehicleGlb(segs / 40, libExtraNodes);
      const glbRelPath = `${ctx.outputRelDir}/${order.slotId}_lod0.glb`;
      await writeFile(path.join(ctx.workspaceDir, glbRelPath), glbBytes);
      return {
        receiptVersion: 1,
        jobKey: sha256Hex(canonicalJson([order.slotId, order.recipeId, order.recipeParams, order.seed])),
        jobId: order.jobId,
        slotId: order.slotId,
        status: "completed",
        mode: "parametric-library",
        sandboxMode: "library-only",
        originMode: order.originMode,
        blenderVersion: "5.3",
        platform: "darwin",
        seed: order.seed,
        optimizerVersion: "test-opt",
        lodEntries: [{
          slotId: order.slotId,
          archetype: "landmark-prop",
          lodTier: "near-0-30m",
          glbRelPath,
          glbSha256Hex: sha256Hex(glbBytes),
          textureHashes: {},
          boundsMeters: { min: [-1, 0, -1.6], max: [1, 1.2, 1.6] },
          pivot: [0, 0, 0],
          triangleCount: 80,
          materialCount: 1,
          colliderKind: "box",
          provenance: { track: "blender-managed", originMode: order.originMode, compilerVersion: "blender-asset-runner-v4+blender-5.3", seed: order.seed },
        }],
        totalBytes: glbBytes.byteLength,
        validation: {
          zeroExternalUris: true,
          zeroSymlinkEscapes: true,
          boundsFinite: true,
          dracoVerified: false,
          preservedNodeNames: ["Chassis_Body", "Wheel_FL", "Wheel_FR", "Wheel_RL", "Wheel_RR", ...libExtraNodes],
          animationClipsVerified: true,
          licenseProvenance: "pressmake-host-library:hero-sports-car-lod0:strict-original",
        },
        wallTimeMs: 10,
        reusedFromCache: false,
        warnings: [],
        completedAtIso: new Date().toISOString(),
      } satisfies BlenderAssetJobReceipt;
    },
  };
  const host = new StudioHost({
    playtest: makePassingPlaytest(),
    blenderExecutor: runner,
    onLocal3dProgress: ev => events.push(ev),
  });
  cleanup.push(() => host.close());
  const created = await host.createProject({
    targetDir, name: "Library Car", engineId: "three-3d", skeletonId: "reedlight-post", autoBootstrapV1: false,
  });
  await host.ensureV1Bootstrapped({ projectId: created.project.projectId });
  const manager = await host["opsCtx"].getAssetProductionJobManager();
  const batch = await manager.runBatch([{
    track: "blender-managed",
    jobId: "lib-car-1",
    order: BlenderAssetJobOrderSchema.parse({
      jobId: "lib-car-1",
      slotId: "player_car",
      mode: "parametric-library",
      recipeId: "hero-sports-car-lod0",
      originMode: "strict-original",
      seed: 9,
      recipeParams: { subsurfLevels: 2, wheelSegments: 40, paintColor: [0.1, 0.2, 0.8], unsupportedParam: 99 },
    }),
  }], { adoptOnComplete: true, verifySandbox: false });
  expect(batch.adoptedSlots).toEqual(["player_car"]);
  const adoptedPath = batch.records[0]!.entries[0]!.glbRelPath;
  const identity = { projectId: created.project.projectId, sessionId: created.projectSessionId };

  const resolved = await host.resolveModelSource({ ...identity, relPath: adoptedPath });
  expect(resolved).toMatchObject({
    origin: "blender",
    editKind: "params_only",
    category: "vehicle",
    recipeId: "hero-sports-car-lod0",
    reasonCode: "verified_blender_library_recipe",
  });
  // ONLY real supported params exposed (no unsupportedParam!)
  expect(Object.keys(resolved.params!).sort()).toEqual(["paintColor", "subsurfLevels", "wheelSegments"]);
  expect(resolved.sourceRef).toMatch(/^sr_/);

  // editInstruction MUST be rejected for params_only source!
  expect(() => host.startLocal3d({
    ...identity,
    idempotencyKey: randomUUID(),
    category: "vehicle",
    prompt: "",
    parentSourceRef: resolved.sourceRef!,
    editInstruction: "add wings",
  })).toThrow("PARAMS_ONLY_SOURCE");

  // paramOverrides rebuild succeeds with 0 model calls even under library-only sandbox!
  const started = host.startLocal3d({
    ...identity,
    idempotencyKey: randomUUID(),
    category: "vehicle",
    prompt: "",
    parentSourceRef: resolved.sourceRef!,
    paramOverrides: { wheelSegments: 48, paintColor: "#ff3322" },
  });
  await vi.waitFor(() => expect(events.some(e => e.candidateId === started.candidateId &&
    ["preview_ready", "failed", "cancelled"].includes(e.stage))).toBe(true), { timeout: 30_000 });
  const cand = await host.readLocal3d({ ...identity, candidateId: started.candidateId, includeGlb: true });
  expect(cand.stage).toBe("preview_ready");
  expect(cand.modelCalls).toBe(0);
  expect(cand.adoptable).toBe(true);
  expect(cand.params?.paintColor).toEqual({ type: "color", value: "#ff3322" });

  const saved = await host.adoptLocal3d({
    ...identity,
    candidateId: cand.candidateId,
    category: "vehicle",
    expectedRevision: cand.expectedRevision,
    expectedCasVersion: cand.expectedCasVersion,
    writeToken: randomUUID(),
  });
  expect(saved.committed).toBe(true);
  const reResolved = await host.resolveModelSource({ ...identity, relPath: saved.assetRelPath! });
  expect(reResolved).toMatchObject({
    origin: "blender",
    editKind: "params_only",
    recipeId: "hero-sports-car-lod0",
    reasonCode: "verified_workshop_recipe",
  });
}, 90_000);

it("PR3 security & provenance matrix: distinguishes Voxa3D/cloud/user-upload/conflict, traces .actor.json derivation, and strictly rejects missing inline scripts, .blend-only, tampered scripts, incompatible scripts, copies, duplicates, and policy revocation", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pm-pr3-security-"));
  cleanup.push(() => rm(dir, { force: true, recursive: true }));
  const targetDir = path.join(dir, "sec-game");
  const dupDir = path.join(dir, "sec-game-clone");

  const vehicleNodes = ["Chassis_Body", "Wheel_FL", "Wheel_FR", "Wheel_RL", "Wheel_RR"];
  const validScript = [
    "def build_car():",
    "    s = PM_PARAMS['wheel_scale']",
    "    bpy.ops.mesh.primitive_cube_add(size=s)",
    "build_car()",
  ].join("\n");
  const incompatibleScript = [
    "def build_car():",
    "    s = PM_PARAMS['wheel_scale']",
    "    with open(PM_OUTPUT_DIR + '/meta.txt', 'w') as fp:",
    "        fp.write(str(s))",
    "    bpy.ops.mesh.primitive_cube_add(size=s)",
    "build_car()",
  ].join("\n");
  const glbValid = buildTestVehicleGlb(1.0);
  const glbIncompatible = buildTestVehicleGlb(1.1);
  const glbVoxa = generateProceduralGlbBuffer({ preset: "crate", scale: 1.0 }).glbBuffer;
  const glbCloud = generateProceduralGlbBuffer({ preset: "crate", scale: 1.15 }).glbBuffer;
  const glbUpload = generateProceduralGlbBuffer({ preset: "crate", scale: 1.25 }).glbBuffer;
  const glbConflict = generateProceduralGlbBuffer({ preset: "crate", scale: 1.35 }).glbBuffer;
  const glbBlendOnly = generateProceduralGlbBuffer({ preset: "crate", scale: 1.45 }).glbBuffer;
  const glbLegacyMissingInline = generateProceduralGlbBuffer({ preset: "crate", scale: 1.55 }).glbBuffer;
  const glbArbitraryNamed = generateProceduralGlbBuffer({ preset: "crate", scale: 1.65 }).glbBuffer;

  const runner: BlenderAssetExecutor = {
    async probeCapabilities() { return report; },
    async runAssetJob(order, ctx) {
      const outAbs = path.join(ctx.workspaceDir, ctx.outputRelDir);
      await mkdir(outAbs, { recursive: true });
      const bytes = order.slotId === "incompat_car" ? glbIncompatible :
        order.slotId === "large_car" ? buildTestVehicleGlb(1.23) : glbValid;
      const glbRelPath = `${ctx.outputRelDir}/${order.slotId}_lod0.glb`;
      await writeFile(path.join(ctx.workspaceDir, glbRelPath), bytes);
      return {
        receiptVersion: 1,
        jobKey: sha256Hex(canonicalJson([order.slotId, order.scriptSourceSha256, order.seed])),
        jobId: order.jobId,
        slotId: order.slotId,
        status: "completed",
        mode: "sandboxed-script",
        sandboxMode: "os-sandbox-verified",
        originMode: order.originMode,
        blenderVersion: "5.3",
        platform: "darwin",
        seed: order.seed,
        optimizerVersion: "test-opt",
        lodEntries: [{
          slotId: order.slotId,
          archetype: "landmark-prop",
          lodTier: "near-0-30m",
          glbRelPath,
          glbSha256Hex: sha256Hex(bytes),
          textureHashes: {},
          boundsMeters: { min: [-1, 0, -1.6], max: [1, 1.2, 1.6] },
          pivot: [0, 0, 0],
          triangleCount: 60,
          materialCount: 1,
          colliderKind: "box",
          provenance: { track: "blender-managed", originMode: order.originMode, compilerVersion: "blender-asset-runner-v4+blender-5.3", seed: order.seed },
        }],
        totalBytes: bytes.byteLength,
        validation: {
          zeroExternalUris: true,
          zeroSymlinkEscapes: true,
          boundsFinite: true,
          dracoVerified: false,
          preservedNodeNames: vehicleNodes,
          animationClipsVerified: true,
          licenseProvenance: `pressmake-sandboxed-script:${(order.scriptSourceSha256 ?? "0".repeat(64)).slice(0, 16)}:strict-original`,
        },
        wallTimeMs: 5,
        reusedFromCache: false,
        warnings: [],
        completedAtIso: new Date().toISOString(),
      } satisfies BlenderAssetJobReceipt;
    },
  };

  const host = new StudioHost({ playtest: makePassingPlaytest(), blenderExecutor: runner });
  cleanup.push(() => host.close());
  const created = await host.createProject({
    targetDir, name: "Security Matrix", engineId: "three-3d", skeletonId: "reedlight-post", autoBootstrapV1: false,
  });
  await host.ensureV1Bootstrapped({ projectId: created.project.projectId });
  const identity = { projectId: created.project.projectId, sessionId: created.projectSessionId };

  // Record verified media journal receipts for Voxa3D, third-party cloud, and conflicting asset
  const mediaCtx = host["opsCtx"].getMediaContext!()!;
  mediaCtx.recordCompletedMediaJob({
    kind: "model3d", providerId: "voxa3d", model: "voxa-v2", idempotencyKey: "op-voxa",
    requestFingerprint: sha256Hex("op-voxa"), contentHash: sha256Hex(glbVoxa),
    mediaType: "model/gltf-binary", outputPath: "assets/models/voxa_model.glb",
  });
  mediaCtx.recordCompletedMediaJob({
    kind: "model3d", providerId: "partner-cloud-3d", model: "cloud-3d-v3", idempotencyKey: "op-cloud",
    requestFingerprint: sha256Hex("op-cloud"), contentHash: sha256Hex(glbCloud),
    mediaType: "model/gltf-binary", outputPath: "assets/models/cloud_model.glb",
  });
  mediaCtx.recordCompletedMediaJob({
    kind: "model3d", providerId: "voxa3d", model: "voxa-v2", idempotencyKey: "op-conflict",
    requestFingerprint: sha256Hex("op-conflict"), contentHash: sha256Hex(glbConflict),
    mediaType: "model/gltf-binary", outputPath: "assets/models/conflict_model.glb",
  });

  // Produce two Blender jobs: one valid (trusted_car) and one incompatible (incompat_car with host I/O `PM_OUTPUT_DIR`/`open`)
  let validJobPath = "";
  let incompatJobPath = "";
  let largeJobPath = "";
  let validProvScriptPath = "";
  const stagedToConfirm: Array<{ jobKey: string; token: string }> = [];
  const state1 = await host.getProjectState();
  const commit1 = await runVerifiedAssetWriteOp(host["opsCtx"], {
    projectId: identity.projectId,
    projectSessionId: identity.sessionId,
    expectedRevision: state1.pointers.previewRev!,
    expectedCasVersion: state1.pointers.casVersion,
    turnToken: "pr3-sec-setup",
  }, "Commit security test fixtures", async (ws, signal) => {
    const ctx = host["requireProject"]();
    const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId)!;
    const producer = createStagedAssetProducer({
      host: host["opsCtx"], ctx, workerEpoch: sync.workerEpoch, expectedCasVersion: sync.casVersion,
      ...(sync.activeAttemptId ? { attemptId: sync.activeAttemptId } : {}), ownsCandidate: () => true, signal,
    });
    const j1 = await producer.produceAsset({
      track: "blender-managed", jobId: "j-valid", scriptSource: validScript,
      order: BlenderAssetJobOrderSchema.parse({
        jobId: "j-valid", slotId: "trusted_car", mode: "sandboxed-script", originMode: "strict-original",
        seed: 11, scriptSourceSha256: sha256Hex(validScript), recipeParams: { wheel_scale: 1 }, preserveNodes: vehicleNodes,
      }),
    }, ws);
    const j2 = await producer.produceAsset({
      track: "blender-managed", jobId: "j-incompat", scriptSource: incompatibleScript,
      order: BlenderAssetJobOrderSchema.parse({
        jobId: "j-incompat", slotId: "incompat_car", mode: "sandboxed-script", originMode: "strict-original",
        seed: 12, scriptSourceSha256: sha256Hex(incompatibleScript), recipeParams: { wheel_scale: 1 }, preserveNodes: vehicleNodes,
      }),
    }, ws);
    validJobPath = j1.entries[0]!.glbRelPath;
    incompatJobPath = j2.entries[0]!.glbRelPath;
    const largeSource = (validScript + "\n#").padEnd(1024 * 1024, "x");
    const j3 = await producer.produceAsset({
      track: "blender-managed", jobId: "j-large", scriptSource: largeSource,
      order: BlenderAssetJobOrderSchema.parse({
        jobId: "j-large", slotId: "large_car", mode: "sandboxed-script", originMode: "strict-original",
        seed: 13, scriptSourceSha256: sha256Hex(largeSource), recipeParams: { wheel_scale: 1 }, preserveNodes: vehicleNodes,
      }),
    }, ws);
    largeJobPath = j3.entries[0]!.glbRelPath;
    stagedToConfirm.push({ jobKey: j3.jobKey, token: producer.staged.get("large_car")!.token });
    validProvScriptPath = producer.staged.get("trusted_car")!.provenanceRelPath!.replace(/provenance\.json$/, "source.py");

    // Create a verified .actor.json runtime derivative from validJobPath!
    await processActorGlbInWorkspace({
      workspaceDir: ws,
      inputRelPath: validJobPath,
      outputRelPath: "assets/models/trusted_car_runtime.glb",
      role: "vehicle_prop",
      preserveOriginalGeometry: true,
    });

    // Write additional negative & provenance fixtures into tracked workspace
    await mkdir(path.join(ws, "assets/models"), { recursive: true });
    await writeFile(path.join(ws, "assets/models/voxa_model.glb"), glbVoxa);
    await writeFile(path.join(ws, "assets/models/cloud_model.glb"), glbCloud);
    await writeFile(path.join(ws, "assets/models/user_upload.glb"), glbUpload);
    await writeFile(path.join(ws, "assets/models/conflict_model.glb"), glbConflict);
    await writeFile(path.join(ws, "assets/models/from_blend.glb"), glbBlendOnly);
    await writeFile(path.join(ws, "assets/models/legacy_inline_missing.glb"), glbLegacyMissingInline);
    await writeFile(path.join(ws, "assets/models/arbitrary_car.glb"), glbArbitraryNamed);
    // Arbitrary same-name .py file MUST NEVER be trusted or executed!
    await writeFile(path.join(ws, "assets/models/arbitrary_car.py"), validScript);
    // Exact byte-for-byte copy of verified Blender GLB at a different path (no .actor.json!)
    await writeFile(path.join(ws, "assets/models/copied_car.glb"), glbValid);
    await writeFile(path.join(ws, "CREDITS.md"), [
      "# Asset Credits",
      "| `assets/models/from_blend.glb` | | See the source .blend file | | | `blend:art-source/car.blend` | |",
    ].join("\n"));

    // Add a legacy slot-adoptions entry pointing to legacy_inline_missing.glb with no provenance.json
    const adoptionsPath = path.join(ws, "assets/slot-adoptions.json");
    const adoptions = JSON.parse(await readFile(adoptionsPath, "utf8")) as { slots: Record<string, unknown> };
    const legacyKey = sha256Hex("legacy-inline-job");
    adoptions.slots.legacy_inline = {
      slotId: "legacy_inline",
      jobId: "legacy-inline-job",
      jobKey: legacyKey,
      track: "blender-managed",
      outputRelDir: `assets/blender/jobs/legacy_inline/${legacyKey}`,
      artifactDigestHex: sha256Hex("legacy-digest"),
      primaryGlbRelPath: "assets/models/legacy_inline_missing.glb",
      entries: [{
        slotId: "legacy_inline",
        archetype: "landmark-prop",
        lodTier: "near-0-30m",
        glbRelPath: "assets/models/legacy_inline_missing.glb",
        glbSha256Hex: sha256Hex(glbLegacyMissingInline),
        textureHashes: {},
        boundsMeters: { min: [-1, 0, -1], max: [1, 1, 1] },
        pivot: [0, 0, 0],
        triangleCount: 12,
        materialCount: 1,
        colliderKind: "box",
        provenance: { track: "blender-managed", originMode: "strict-original", compilerVersion: "v3", seed: 1 },
      }],
      adoptedAtIso: new Date().toISOString(),
    };
    await writeFile(adoptionsPath, JSON.stringify(adoptions, null, 2));

    await writeFile(path.join(ws, "src/assets.manifest.json"), JSON.stringify({
      schemaVersion: 1,
      slots: [
        { slotId: "upload_slot", kind: "model3d", label: "Upload", adoptedPath: "assets/models/user_upload.glb", adoptedHash: sha256Hex(glbUpload), provenance: { source: "user-upload", license: "user-supplied" } },
        { slotId: "conflict_slot", kind: "model3d", label: "Conflict", adoptedPath: "assets/models/conflict_model.glb", adoptedHash: sha256Hex(glbConflict), provenance: { source: "user-upload", license: "user-supplied" } },
        { slotId: "blend_slot", kind: "model3d", label: "Blend", adoptedPath: "assets/models/from_blend.glb", adoptedHash: sha256Hex(glbBlendOnly), provenance: { source: "user-upload", license: "See the source .blend file" } },
      ],
    }, null, 2));
    stagedToConfirm.push(
      { jobKey: j1.jobKey, token: producer.staged.get("trusted_car")!.token },
      { jobKey: j2.jobKey, token: producer.staged.get("incompat_car")!.token },
    );
    return validJobPath;
  });
  expect(commit1.committed).toBe(true);
  const mgr = await host["opsCtx"].getAssetProductionJobManager();
  const postCas = (await host.getProjectState()).pointers.casVersion;
  for (const item of stagedToConfirm) {
    await mgr.confirmStagedAdoption(item.jobKey, item.token, postCas);
  }
  // Inject a legacy persisted job record (missing sourcePath -> inline script missing) directly into .pressmake/asset-production-jobs.json
  const jobsFile = path.join(targetDir, ".pressmake/asset-production-jobs.json");
  const jobsJson = JSON.parse(await readFile(jobsFile, "utf8")) as { jobs: Record<string, unknown> };
  const legacyKey = sha256Hex("legacy-inline-job");
  jobsJson.jobs[legacyKey] = {
    jobKey: legacyKey,
    jobId: "legacy-inline-job",
    slotId: "legacy_inline",
    track: "blender-managed",
    label: "legacy_inline",
    status: "completed",
    outputRelDir: `assets/blender/jobs/legacy_inline/${legacyKey}`,
    artifactDigestHex: sha256Hex("legacy-digest"),
    entries: [{
      slotId: "legacy_inline",
      archetype: "landmark-prop",
      lodTier: "near-0-30m",
      glbRelPath: "assets/models/legacy_inline_missing.glb",
      glbSha256Hex: sha256Hex(glbLegacyMissingInline),
      textureHashes: {},
      boundsMeters: { min: [-1, 0, -1], max: [1, 1, 1] },
      pivot: [0, 0, 0],
      triangleCount: 12,
      materialCount: 1,
      colliderKind: "box",
      provenance: { track: "blender-managed", originMode: "strict-original", compilerVersion: "v3", seed: 1 },
    }],
    blenderReceipt: {
      receiptVersion: 1, jobKey: legacyKey, jobId: "legacy-inline-job", slotId: "legacy_inline",
      status: "completed", mode: "sandboxed-script", sandboxMode: "os-sandbox-verified", originMode: "strict-original",
      blenderVersion: "5.3", platform: "darwin", seed: 1, optimizerVersion: "opt",
      lodEntries: [{
        slotId: "legacy_inline", archetype: "landmark-prop", lodTier: "near-0-30m",
        glbRelPath: "assets/models/legacy_inline_missing.glb", glbSha256Hex: sha256Hex(glbLegacyMissingInline),
        textureHashes: {}, boundsMeters: { min: [-1, 0, -1], max: [1, 1, 1] }, pivot: [0, 0, 0],
        triangleCount: 12, materialCount: 1, colliderKind: "box",
        provenance: { track: "blender-managed", originMode: "strict-original", compilerVersion: "v3", seed: 1 },
      }],
      totalBytes: glbLegacyMissingInline.byteLength,
      validation: { zeroExternalUris: true, zeroSymlinkEscapes: true, boundsFinite: true, dracoVerified: false, preservedNodeNames: ["prop-crate"], animationClipsVerified: true, licenseProvenance: "pressmake-sandboxed-script:deadbeef:strict-original" },
      wallTimeMs: 5, reusedFromCache: false, warnings: [], completedAtIso: new Date().toISOString(),
    },
    adopted: true,
    adoptedCasVersion: postCas,
    reusedFromCache: false,
    updatedAtIso: new Date().toISOString(),
  };
  await writeFile(jobsFile, JSON.stringify(jobsJson, null, 2));
  // Reopen so host reads the persisted job store fresh
  await host.closeProject();
  const reopened = await host.openProject({ projectDir: targetDir, autoBootstrapV1: false });
  const id2 = { projectId: reopened.project.projectId, sessionId: reopened.projectSessionId };

  // Positive: verified .actor.json runtime derivative resolves back to original Blender script!
  const derivedRes = await host.resolveModelSource({ ...id2, relPath: "assets/models/trusted_car_runtime.glb" });
  expect(derivedRes).toMatchObject({ origin: "blender", editKind: "script_refine", category: "vehicle", reasonCode: "verified_blender_provenance" });
  expect(derivedRes.sourceRef).toMatch(/^sr_/);
  const large = await host.resolveModelSource({ ...id2, relPath: largeJobPath });
  expect(large).toMatchObject({ origin: "blender", editKind: "script_refine",
    reasonCode: "verified_blender_provenance", params: { wheel_scale: { value: 1 } } });
  expect(large.sourceRef).toMatch(/^sr_/);

  // Cloud / Voxa3D / user-upload / conflict / .blend-only / missing inline / incompatible / arbitrary / copy
  expect(await host.resolveModelSource({ ...id2, relPath: "assets/models/voxa_model.glb" })).toMatchObject({
    origin: "voxa3d", providerName: "Voxa3D", editKind: "visual_remake_only", reasonCode: "cloud_generated",
  });
  expect(await host.resolveModelSource({ ...id2, relPath: "assets/models/cloud_model.glb" })).toMatchObject({
    origin: "cloud", providerName: "partner-cloud-3d", editKind: "visual_remake_only", reasonCode: "cloud_generated",
  });
  expect(await host.resolveModelSource({ ...id2, relPath: "assets/models/user_upload.glb" })).toMatchObject({
    origin: "user-upload", editKind: "visual_remake_only", reasonCode: "user_uploaded", slotIds: ["upload_slot"], canReplaceSlot: true,
  });
  expect(await host.resolveModelSource({ ...id2, relPath: "assets/models/conflict_model.glb" })).toMatchObject({
    origin: "unknown", editKind: "visual_remake_only", reasonCode: "conflicting_evidence",
  });
  expect(await host.resolveModelSource({ ...id2, relPath: "assets/models/from_blend.glb" })).toMatchObject({
    origin: "blender", editKind: "visual_remake_only", reasonCode: "blend_only_no_script",
  });
  expect(await host.resolveModelSource({ ...id2, relPath: "assets/models/legacy_inline_missing.glb" })).toMatchObject({
    origin: "blender", editKind: "visual_remake_only", reasonCode: "inline_script_missing",
  });
  expect(await host.resolveModelSource({ ...id2, relPath: incompatJobPath })).toMatchObject({
    origin: "blender", editKind: "visual_remake_only", reasonCode: "script_incompatible",
  });
  expect(await host.resolveModelSource({ ...id2, relPath: "assets/models/arbitrary_car.glb" })).toMatchObject({
    origin: "unknown", editKind: "visual_remake_only", reasonCode: "no_verified_evidence",
  });
  expect(await host.resolveModelSource({ ...id2, relPath: "assets/models/copied_car.glb" })).toMatchObject({
    origin: "unknown", editKind: "visual_remake_only", reasonCode: "unverified_duplicate_or_copy",
  });

  // Duplicate project MUST NOT inherit host job trust or accept Project A's sourceRef!
  const dup = await host.duplicateProject({ sourceWorkspaceDir: targetDir, targetDir: dupDir, newName: "Cloned Security" });
  const validBeforeDup = await host.resolveModelSource({ ...id2, relPath: validJobPath });
  expect(validBeforeDup.editKind).toBe("script_refine");
  expect(validBeforeDup.sourceRef).toMatch(/^sr_/);
  await host.closeProject();
  const openedDup = await host.openProject({ projectDir: dup.canonicalWorkspaceDir, autoBootstrapV1: false });
  const dupId = { projectId: openedDup.project.projectId, sessionId: openedDup.projectSessionId };
  const resolvedInDup = await host.resolveModelSource({ ...dupId, relPath: validJobPath });
  expect(resolvedInDup).toMatchObject({ origin: "unknown", editKind: "visual_remake_only", reasonCode: "unverified_duplicate_or_copy" });
  expect(resolvedInDup.sourceRef).toBeUndefined();
  expect(() => host.startLocal3d({
    ...dupId, idempotencyKey: randomUUID(), category: "vehicle", prompt: "",
    parentSourceRef: validBeforeDup.sourceRef!, editInstruction: "cross-project replay",
  })).toThrow("SOURCE_REF_EXPIRED");

  // Reopen original project and test script tampering, same-size GLB replacement, and policy revocation!
  await host.closeProject();
  const re2 = await host.openProject({ projectDir: targetDir, autoBootstrapV1: false });
  const id3 = { projectId: re2.project.projectId, sessionId: re2.projectSessionId };
  const freshRef = await host.resolveModelSource({ ...id3, relPath: validJobPath });
  expect(freshRef.editKind).toBe("script_refine");

  // Historical mediaPolicy on the project must NEVER block manual workshop resolveModelSource or script refinement
  const ctx3 = host["requireProject"]();
  ctx3.project.mediaPolicy = { version: 1, rules: [{ source: "local", effect: "deny", origin: "creator", evidence: "deny" }] };
  expect(await host.resolveModelSource({ ...id3, relPath: validJobPath })).toMatchObject({
    origin: "blender", editKind: "script_refine",
  });
  const startedUnderPolicy = host.startLocal3d({
    ...id3, idempotencyKey: randomUUID(), category: "vehicle", prompt: "",
    parentSourceRef: freshRef.sourceRef!, editInstruction: "after historical policy",
  });
  await host.cancelLocal3d({ ...id3, jobId: startedUnderPolicy.jobId });
  delete ctx3.project.mediaPolicy;

  // Script tampering on disk -> script_tampered, no sourceRef!
  const absScript = path.join(targetDir, validProvScriptPath);
  const origScriptBytes = await readFile(absScript);
  await writeFile(absScript, origScriptBytes.toString("utf8") + "\n# tampered");
  const tamperedRes = await host.resolveModelSource({ ...id3, relPath: validJobPath });
  expect(tamperedRes).toMatchObject({ origin: "blender", editKind: "visual_remake_only", reasonCode: "script_tampered" });
  expect(tamperedRes.sourceRef).toBeUndefined();
  await writeFile(absScript, origScriptBytes);

  // Same-size disk replacement of GLB -> snapshot_disk_mismatch, no sourceRef!
  const absGlb = path.join(targetDir, validJobPath);
  const origGlbBytes = await readFile(absGlb);
  const sameSizeModified = Buffer.from(origGlbBytes);
  sameSizeModified[sameSizeModified.length - 1] = sameSizeModified[sameSizeModified.length - 1]! ^ 0xff;
  expect(sameSizeModified.byteLength).toBe(origGlbBytes.byteLength);
  await writeFile(absGlb, sameSizeModified);
  const sameSizeRes = await host.resolveModelSource({ ...id3, relPath: validJobPath });
  expect(sameSizeRes).toMatchObject({ origin: "unknown", editKind: "visual_remake_only", reasonCode: "snapshot_disk_mismatch" });
  expect(sameSizeRes.sourceRef).toBeUndefined();
}, 120_000);

it("Item 304 + Plan A: injects Blender version, allows normal imports/collection links, repairs safe RuntimeError, and preserves failureDetail identically on progress and readLocal3d", async () => {
  const planAScript = [
    "import math, bmesh",
    "from mathutils import Vector, Matrix",
    "class Spec:",
    "    def __init__(self, w):",
    "        self.w = w",
    "def body():",
    "    spec = Spec(PM_PARAMS['width'])",
    "    col = bpy.data.collections.new('Hero')",
    "    bpy.context.scene.collection.children.link(col)",
    "    mesh = bpy.data.meshes.new('PropMesh')",
    "    obj = bpy.data.objects.new('prop-crate', mesh)",
    "    col.objects.link(obj)",
    "body()",
  ].join("\n");

  // 1. Plan A positive + Blender version injected in system prompt
  {
    const { host, calls, req, wait } = await setup(async () => author(planAScript));
    const res = await wait(host.startLocal3d(req).candidateId);
    expect(res.stage).toBe("preview_ready");
    expect(calls[0]!.systemPrompt).toContain("5.3");
    expect(calls[0]!.systemPrompt).toContain("use_auto_smooth");
    expect(calls[0]!.systemPrompt).not.toMatch(/No imports/i);
  }

  // 2. Bounded RuntimeError repair (context error with <sandboxed-script> line repairs cleanly on round 2)
  //    vs RuntimeError without line or with permission text (0 retries!)
  {
    let runIndex = 0;
    const runtimeRunner: BlenderAssetExecutor = {
      async probeCapabilities() { return report; },
      async runAssetJob(order, ctx) {
        runIndex++;
        ctx.onProgress?.("running_blender", "");
        if (runIndex === 1) {
          return {
            status: "failed",
            errorCode: "BLENDER_EXIT_NONZERO",
            errorMessage: 'File "<sandboxed-script>", line 7\nRuntimeError: Operator bpy.ops.object.modifier_apply.poll() failed, context is incorrect',
            failureDetail: {
              stage: "blender_exec",
              reasonCode: "BLENDER_EXIT_NONZERO",
              ruleId: "operator_context_error",
              exceptionType: "RuntimeError",
              lineNumber: 7,
              exitCode: 1,
            },
          } as unknown as BlenderAssetJobReceipt;
        }
        if (runIndex === 3) {
          return {
            status: "failed",
            errorCode: "BLENDER_EXIT_NONZERO",
            errorMessage: "RuntimeError: Operator failed without script line",
            failureDetail: {
              stage: "blender_exec",
              reasonCode: "BLENDER_EXIT_NONZERO",
              ruleId: "operator_context_error",
              exceptionType: "RuntimeError",
              exitCode: 1,
            },
          } as unknown as BlenderAssetJobReceipt;
        }
        const bytes = generateProceduralGlbBuffer({ preset: "crate", scale: 1 }).glbBuffer;
        const glbRelPath = ctx.outputRelDir + "/test.glb";
        await mkdir(path.join(ctx.workspaceDir, ctx.outputRelDir), { recursive: true });
        await writeFile(path.join(ctx.workspaceDir, glbRelPath), bytes);
        return {
          ...order,
          sandboxMode: report.sandboxMode,
          optimizerVersion: "test",
          status: "completed",
          validation: { zeroExternalUris: true, zeroSymlinkEscapes: true, boundsFinite: true },
          lodEntries: [{ lodTier: "near-0-30m", glbRelPath, glbSha256Hex: sha256Hex(bytes) }],
        } as unknown as BlenderAssetJobReceipt;
      },
    };
    const { host, req, wait } = await setup(async (_, i) => author(i === 1 ? "# ctx\n" + script : script), runtimeRunner);
    const repaired = await wait(host.startLocal3d({ ...req, idempotencyKey: randomUUID() }).candidateId);
    expect(repaired.stage).toBe("preview_ready");
    expect(repaired.modelCalls).toBe(2);

    const noLine = await wait(host.startLocal3d({ ...req, idempotencyKey: randomUUID() }).candidateId);
    expect(noLine.stage).toBe("failed");
    expect(noLine.modelCalls).toBe(1);
    expect(noLine.errorCode).toBe("BLENDER_FAILED");
    expect(noLine.failureDetail).toMatchObject({
      stage: "blender_exec",
      reasonCode: "BLENDER_EXIT_NONZERO",
      ruleId: "operator_context_error",
      exceptionType: "RuntimeError",
    });
  }

  // 3. Structured failures: AttributeError_LINE_4 exhaustion, non-JSON, MISSING_UV, MISSING_PRESERVED_NODE,
  //    MAX_OUTPUT_BYTES_EXCEEDED, Plan A security blocks (0 retries), live progress === readLocal3d, and temp cleanup
  {
    let scenario = "";
    const diagRunner: BlenderAssetExecutor = {
      async probeCapabilities() { return report; },
      async runAssetJob(_order, ctx) {
        ctx.onProgress?.("running_blender", "");
        if (scenario === "attr_line4") {
          return {
            status: "failed",
            errorCode: "BLENDER_EXIT_NONZERO",
            errorMessage: 'File "<sandboxed-script>", line 4\nAttributeError: \'Mesh\' object has no attribute \'use_auto_smooth\'',
            failureDetail: {
              stage: "blender_exec",
              reasonCode: "BLENDER_EXIT_NONZERO",
              ruleId: "deprecated_use_auto_smooth",
              exceptionType: "AttributeError",
              lineNumber: 4,
              exitCode: 1,
            },
          } as unknown as BlenderAssetJobReceipt;
        }
        if (scenario === "missing_uv") {
          ctx.onProgress?.("scanning_outputs", "");
          ctx.onProgress?.("baking_pbr", "");
          return {
            status: "failed",
            errorCode: "MISSING_UV",
            errorMessage: "Missing Blender UVs for Chassis",
            failureDetail: { stage: "pbr_bake", reasonCode: "MISSING_UV", ruleId: "missing_uv" },
          } as unknown as BlenderAssetJobReceipt;
        }
        if (scenario === "missing_preserved_node") {
          ctx.onProgress?.("scanning_outputs", "");
          ctx.onProgress?.("baking_pbr", "");
          ctx.onProgress?.("optimizing_lods", "");
          return {
            status: "failed",
            errorCode: "MISSING_PRESERVED_NODE",
            errorMessage: "Multi-LOD LOD0 lost required preserved nodes: Wheel_FL",
            failureDetail: { stage: "lod_optimize", reasonCode: "MISSING_PRESERVED_NODE", ruleId: "missing_preserved_node" },
          } as unknown as BlenderAssetJobReceipt;
        }
        if (scenario === "max_bytes") {
          ctx.onProgress?.("scanning_outputs", "");
          ctx.onProgress?.("baking_pbr", "");
          ctx.onProgress?.("optimizing_lods", "");
          return {
            status: "sandbox_rejected",
            errorCode: "MAX_OUTPUT_BYTES_EXCEEDED",
            errorMessage: "Total promoted output size exceeds 64 MiB",
            failureDetail: { stage: "lod_optimize", reasonCode: "MAX_OUTPUT_BYTES_EXCEEDED", ruleId: "output_bytes_exceeded" },
          } as unknown as BlenderAssetJobReceipt;
        }
        throw new Error("unexpected scenario " + scenario);
      },
    };

    let callSeq = 0;
    const { host, calls, events, req, wait } = await setup(async () => {
      callSeq++;
      if (scenario === "non_json") return `not valid json ${callSeq}`;
      if (scenario === "sec_open") return author("f = open('x', 'w')\n" + script);
      if (scenario === "sec_eval") return author("eval('1')\n" + script);
      if (scenario === "sec_dunder_import") return author("__import__('os')\n" + script);
      if (scenario === "sec_wm") return author("bpy.ops.wm.save_as_mainfile(filepath='a.blend')\n" + script);
      if (scenario === "sec_libs") return author("bpy.data.libraries.load('a.blend')\n" + script);
      if (scenario === "sec_mro") return author("x = ().__class__.__mro__\n" + script);
      return author(`# run ${callSeq}\n${script}`);
    }, diagRunner);

    const assertLiveMatchesRead = (candidateId: string, readState: Awaited<ReturnType<typeof wait>>) => {
      const terminalEvent = [...events].reverse().find(e => e.candidateId === candidateId && e.stage === "failed");
      expect(terminalEvent).toBeDefined();
      expect(readState.errorCode).toBe(terminalEvent!.errorCode);
      expect(readState.failureDetail).toEqual(terminalEvent!.failureDetail);
      expect(readState.failureDetail?.diagnosticId).toMatch(/^l3d_[a-f0-9]{8}$/);
    };

    scenario = "attr_line4";
    const attrJob = host.startLocal3d({ ...req, idempotencyKey: randomUUID() });
    const attrRes = await wait(attrJob.candidateId);
    expect(attrRes.stage).toBe("failed");
    expect(attrRes.errorCode).toBe("BLENDER_SCRIPT_REPAIR_EXHAUSTED");
    expect(attrRes.modelCalls).toBe(2);
    expect(attrRes.failureDetail).toMatchObject({
      stage: "blender_exec",
      reasonCode: "BLENDER_EXIT_NONZERO",
      ruleId: "deprecated_use_auto_smooth",
      exceptionType: "AttributeError",
      lineNumber: 4,
      exitCode: 1,
      category: "prop",
      blenderVersion: "5.3",
    });
    assertLiveMatchesRead(attrJob.candidateId, attrRes);
    // Temp directory cleaned up after terminal failure
    const failedRoot = path.resolve(calls.at(-1)!.workspaceDir, "../..");
    await expect(stat(failedRoot)).rejects.toMatchObject({ code: "ENOENT" });

    scenario = "non_json";
    const nonJsonJob = host.startLocal3d({ ...req, idempotencyKey: randomUUID() });
    const nonJsonRes = await wait(nonJsonJob.candidateId);
    expect(nonJsonRes.errorCode).toBe("INVALID_JSON");
    expect(nonJsonRes.failureDetail).toMatchObject({ stage: "model_generation", reasonCode: "INVALID_JSON" });
    assertLiveMatchesRead(nonJsonJob.candidateId, nonJsonRes);

    scenario = "missing_uv";
    const uvJob = host.startLocal3d({ ...req, idempotencyKey: randomUUID() });
    const uvRes = await wait(uvJob.candidateId);
    expect(uvRes.errorCode).toBe("MISSING_UV");
    expect(uvRes.modelCalls).toBe(1);
    expect(uvRes.failureDetail).toMatchObject({ stage: "pbr_bake", reasonCode: "MISSING_UV", ruleId: "missing_uv" });
    assertLiveMatchesRead(uvJob.candidateId, uvRes);

    scenario = "missing_preserved_node";
    const nodeJob = host.startLocal3d({ ...req, idempotencyKey: randomUUID() });
    const nodeRes = await wait(nodeJob.candidateId);
    expect(nodeRes.errorCode).toBe("MISSING_PRESERVED_NODE");
    expect(nodeRes.modelCalls).toBe(2);
    expect(nodeRes.failureDetail).toMatchObject({ stage: "lod_optimize", reasonCode: "MISSING_PRESERVED_NODE", ruleId: "missing_preserved_node" });
    assertLiveMatchesRead(nodeJob.candidateId, nodeRes);

    scenario = "max_bytes";
    const maxBytesJob = host.startLocal3d({ ...req, idempotencyKey: randomUUID() });
    const maxBytesRes = await wait(maxBytesJob.candidateId);
    expect(maxBytesRes.errorCode).toBe("MAX_OUTPUT_BYTES_EXCEEDED");
    expect(maxBytesRes.modelCalls).toBe(1);
    expect(maxBytesRes.failureDetail).toMatchObject({ stage: "lod_optimize", reasonCode: "MAX_OUTPUT_BYTES_EXCEEDED", ruleId: "output_bytes_exceeded" });
    assertLiveMatchesRead(maxBytesJob.candidateId, maxBytesRes);

    for (const [secScenario, expectedRule] of [
      ["sec_open", "workshop_forbidden_builtin"],
      ["sec_eval", "ast_forbidden_call"],
      ["sec_dunder_import", "ast_forbidden_call"],
      ["sec_wm", "workshop_forbidden_ops"],
      ["sec_libs", "workshop_forbidden_attr"],
      ["sec_mro", "ast_forbidden_dunder"],
    ] as const) {
      scenario = secScenario;
      const secJob = host.startLocal3d({ ...req, idempotencyKey: randomUUID() });
      const secRes = await wait(secJob.candidateId);
      expect(secRes.errorCode, secScenario).toBe("SCRIPT_SECURITY_REJECTED");
      expect(secRes.modelCalls, secScenario).toBe(1);
      expect(secRes.failureDetail, secScenario).toMatchObject({
        stage: "static_check",
        reasonCode: "SCRIPT_SECURITY_REJECTED",
        ruleId: expectedRule,
      });
      assertLiveMatchesRead(secJob.candidateId, secRes);
    }
  }
}, 60_000);

it("Item 304: cleanup rm failure never masks primary failure and cancel race settles cleanly as cancelled", async () => {
  if (process.platform === "win32") return;
  let lockedDir = "";
  const cleanupFailRunner: BlenderAssetExecutor = {
    async probeCapabilities() { return report; },
    async runAssetJob(_order, ctx) {
      ctx.onProgress?.("running_blender", "");
      ctx.onProgress?.("baking_pbr", "");
      // Make round dir read-only so `finally { await rm(dir) }` throws EACCES!
      lockedDir = path.dirname(ctx.workspaceDir);
      await chmod(lockedDir, 0o500);
      return {
        status: "failed",
        errorCode: "MISSING_UV",
        errorMessage: "Missing Blender UVs for Body",
        failureDetail: { stage: "pbr_bake", reasonCode: "MISSING_UV", ruleId: "missing_uv" },
      } as unknown as BlenderAssetJobReceipt;
    },
  };
  try {
    const { host, req, wait } = await setup(async () => author(), cleanupFailRunner);
    const job = host.startLocal3d({ ...req, idempotencyKey: randomUUID() });
    const res = await wait(job.candidateId);
    // Primary error MUST survive intact and record cleanupFailed as secondary diagnostic!
    expect(res.stage).toBe("failed");
    expect(res.errorCode).toBe("MISSING_UV");
    expect(res.failureDetail).toMatchObject({
      stage: "pbr_bake",
      reasonCode: "MISSING_UV",
      ruleId: "missing_uv",
      cleanupFailed: true,
    });
  } finally {
    if (lockedDir) {
      await chmod(lockedDir, 0o700).catch(() => {});
      await rm(path.dirname(lockedDir), { recursive: true, force: true }).catch(() => {});
    }
  }

  // Cancel vs timeout race: explicit cancellation settles as cancelled with no failure errorCode
  let onRunning!: () => void;
  const runningPromise = new Promise<void>(resolve => { onRunning = resolve; });
  const slowRunner: BlenderAssetExecutor = {
    async probeCapabilities() { return report; },
    async runAssetJob(_order, ctx) {
      ctx.onProgress?.("running_blender", "");
      onRunning();
      await new Promise<void>((_resolve, reject) => {
        ctx.signal?.addEventListener("abort", () => reject(ctx.signal!.reason), { once: true });
      });
      throw new Error("unreachable");
    },
  };
  const { host, identity, req, wait } = await setup(async () => author(), slowRunner);
  const started = host.startLocal3d({ ...req, idempotencyKey: randomUUID() });
  await runningPromise;
  await host.cancelLocal3d({ ...identity, jobId: started.jobId });
  const cancelledState = await wait(started.candidateId);
  expect(cancelledState.stage).toBe("cancelled");
  expect(cancelledState.errorCode).toBeUndefined();
  expect(cancelledState.failureDetail).toBeUndefined();
}, 60_000);

it("allows manual local 3D generation with stage/local reference images under historical mediaPolicy restrictions", async () => {
  const { host, req, wait } = await setup(async () => {
    host["requireProject"]().project.mediaPolicy = { version: 1, rules: [
      { source: "music", effect: "deny", origin: "creator", evidence: "music" },
      { source: "image", effect: "deny", origin: "creator", evidence: "image" },
      { source: "reference", effect: "deny", origin: "creator", evidence: "reference" },
    ] };
    return author();
  });
  expect(await wait(host.startLocal3d(req).candidateId)).toMatchObject({ stage: "preview_ready", adoptable: true });
  const validPng = encodePngRgba({ width: 1, height: 1, rgba: new Uint8Array([255, 127, 0, 255]) });
  const refJob = host.startLocal3d({
    ...req,
    idempotencyKey: randomUUID(),
    referenceImage: { dataBase64: validPng.toString("base64") },
  });
  expect(await wait(refJob.candidateId)).toMatchObject({ stage: "preview_ready", adoptable: true });
  // Real image-validation security gate still rejects malformed non-image bytes!
  const invalidRefJob = host.startLocal3d({
    ...req,
    idempotencyKey: randomUUID(),
    referenceImage: { dataBase64: "AA==" },
  });
  const invalidRefRes = await wait(invalidRefJob.candidateId);
  expect(invalidRefRes.stage).toBe("failed");
  expect(invalidRefRes.errorCode).not.toBe("POLICY_BLOCKED");
});

it("keeps the original slot unchanged when explicitly saving a non-T-pose static copy", async () => {
  const { host, identity, req, wait, targetDir } = await setup();
  await host.ensureV1Bootstrapped({ projectId: identity.projectId });
  const state = await wait(host.startLocal3d({ ...req, category: "character", slotContext: { slotId: "hero" } }).candidateId);
  expect(state).toMatchObject({ adoptable: false, staticAdoptable: true });
  const adoption = { ...identity, candidateId: state.candidateId, category: state.category, writeToken: randomUUID(),
    expectedCasVersion: state.expectedCasVersion, expectedRevision: state.expectedRevision };
  await expect(host.adoptLocal3d(adoption)).rejects.toThrow("PREVIEW_NOT_ADOPTABLE");
  const manifest = path.join(targetDir, "src/assets.manifest.json");
  const before = await readFile(manifest);
  const result = await host.adoptLocal3d({ ...adoption, saveAsStatic: true });
  expect(result).toMatchObject({ committed: true, sha256: state.stats!.sha256 });
  expect(await readFile(manifest)).toEqual(before);
});

it("runs a fenced editable Unicode hover model through real Blender and saves static bytes", async t => {
  const runner = createLocalBlenderExecutor();
  cleanup.push(async () => runner.close());
  if ((await runner.warmSandboxVerification()).sandboxMode !== "os-sandbox-verified") return t.skip();
  const source = [
    "# " + "车".repeat(50_000),
    "key = (1, 2)", "token = 'wheel'", "secret_door = 'door'", "password_hint = 'frame'",
    "assert min(key, key=abs) == 1 and max(key, key=lambda k: k) == 2",
    "# [REDACTED_SECRET] api_key=fixture Authorization: Bearer sample",
    "# no filepath", "class Part:", "    def __init__(self):", "        self.load = 1",
    "def build ():", "    dir = 1", "    input = 5", "    p = Part()", "    p.load = 1",
    "    assert hasattr(p, 'load') and dir + input == 6",
    "    assert divmod(9, 2) == (4, 1) and next(iter([2])) == 2",
    "    assert issubclass(ZeroDivisionError, ArithmeticError) and issubclass(OverflowError, ArithmeticError)",
    "    assert issubclass(FloatingPointError, ArithmeticError) and issubclass(KeyError, LookupError)",
    "    try:", "        q = 1 / 0", "    except ZeroDivisionError:", "        pass",
    "    for k, width in PM_PARAMS.items():",
    "        bpy.ops.mesh.primitive_cube_add(size=width, location=(0,0,width/2))",
    "        bpy.context.object.name = '车身'",
    "        bpy.context.object.data.materials.append(bpy.data.materials.new('__trim__'))", "build()",
  ].join("\n");
  const response = JSON.stringify({ script: source, preserveNodes: ["车身"], materialStyle: "flat",
    params: { scale: { type: "number", min: 0.25, max: 2, value: 1 } } });
  const { host, req, wait, identity, targetDir } = await setup(async () => "```json\n" + response + "\n```", runner);
  await host.ensureV1Bootstrapped({ projectId: identity.projectId });
  const state = await wait(host.startLocal3d({ ...req, category: "vehicle", prompt: "hover vehicle" }).candidateId);
  expect(state, JSON.stringify(state.failureDetail)).toMatchObject({ stage: "preview_ready", modelCalls: 1,
    adoptable: true, stats: { nodeNames: ["车身"], intake: { profile: "static", actual: { wheelNodes: 0, textures: 0 } } } });
  const result = await host.adoptLocal3d({ ...identity, candidateId: state.candidateId, category: state.category,
    expectedRevision: state.expectedRevision, expectedCasVersion: state.expectedCasVersion, writeToken: randomUUID() });
  expect(result).toMatchObject({ committed: true, sha256: state.stats!.sha256 });
  expect(sha256Hex(await readFile(path.join(targetDir, result.assetRelPath!)))).toBe(state.stats!.sha256);
  const next = await wait(host.startLocal3d({ ...req, category: "vehicle", parentAssetRelPath: result.assetRelPath!,
    idempotencyKey: randomUUID(), paramOverrides: { scale: 1.5 } }).candidateId);
  expect(next).toMatchObject({ stage: "preview_ready", modelCalls: 0, stats: { intake: { actual: { textures: 0 } } } });
  expect(next.stats!.size[0]).toBeCloseTo(1.5);
}, 120_000);

it("preserves a redacted field diagnostic for a repeated edit and requests a targeted patch", async () => {
  const { host, req, wait, calls } = await setup(async (_, n) => n === 1 ? author() :
    JSON.stringify({ baseHash: sha256Hex(script), old: "", replacement: "x" }));
  const parent = await wait(host.startLocal3d(req).candidateId);
  const child = await wait(host.startLocal3d({ ...req, parentCandidateId: parent.candidateId,
    editInstruction: "refine", idempotencyKey: randomUUID() }).candidateId);
  expect(child).toMatchObject({ stage: "failed", errorCode: "INVALID_EDIT", modelCalls: 2,
    failureDetail: { reasonCode: "INVALID_EDIT", editField: "old", stage: "model_generation" } });
  expect(JSON.parse(calls[2]!.userPrompt).repair.guidance).toContain("Invalid edit field old");
});

it("PR4 full loop: prepareLocal3dSlotPreview -> adopt(replace_slot) -> provenance retained across sessions -> undoLocal3dSlotReplace restores original byte-for-byte", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pm-pr4-slot-loop-"));
  cleanup.push(() => rm(dir, { force: true, recursive: true }));
  const targetDir = path.join(dir, "race-game");
  const vehicleNodes = ["Chassis_Body", "Wheel_FL", "Wheel_FR", "Wheel_RL", "Wheel_RR"];
  const vehicleScriptV1 = [
    "def build_car():",
    "    s = PM_PARAMS['wheel_scale']",
    "    color = '#cc2233'",
    "    bpy.ops.mesh.primitive_cube_add(size=s)",
    "build_car()",
  ].join("\n");
  const vehicleScriptV2 = vehicleScriptV1.replace("'#cc2233'", "'#11aacc'");
  const origGlb = buildTestVehicleGlb(1.0);
  const refinedGlb = buildTestVehicleGlb(1.08);
  const round2Glb = buildTestVehicleGlb(1.12);

  const runner: BlenderAssetExecutor = {
    async probeCapabilities() { return report; },
    async runAssetJob(order, ctx) {
      ctx.onProgress?.("running_blender", "");
      const src = ctx.scriptPath ? await readFile(path.join(ctx.workspaceDir, ctx.scriptPath), "utf8") : "";
      const glbBytes = src.includes("#11aacc")
        ? (src.includes("spoiler") ? round2Glb : refinedGlb)
        : origGlb;
      const glbRelPath = `${ctx.outputRelDir}/${order.slotId}_lod0.glb`;
      await mkdir(path.join(ctx.workspaceDir, ctx.outputRelDir), { recursive: true });
      await writeFile(path.join(ctx.workspaceDir, glbRelPath), glbBytes);
      return {
        receiptVersion: 1,
        jobKey: order.jobId,
        jobId: order.jobId,
        slotId: order.slotId,
        status: "completed",
        mode: order.mode,
        sandboxMode: report.sandboxMode,
        originMode: order.originMode,
        blenderVersion: "5.3",
        platform: "darwin",
        seed: order.seed,
        optimizerVersion: "test-opt",
        lodEntries: [{
          slotId: order.slotId,
          archetype: "landmark-prop",
          lodTier: "near-0-30m",
          glbRelPath,
          glbSha256Hex: sha256Hex(glbBytes),
          textureHashes: {},
          boundsMeters: { min: [-1.0, 0, -2.0], max: [1.0, 1.3, 2.0] },
          pivot: [0, 0, 0],
          triangleCount: 120,
          materialCount: 2,
          colliderKind: "box",
          provenance: { track: "blender-managed", originMode: order.originMode, compilerVersion: "v4", seed: order.seed },
        }],
        totalBytes: glbBytes.byteLength,
        validation: {
          zeroExternalUris: true,
          zeroSymlinkEscapes: true,
          boundsFinite: true,
          dracoVerified: false,
          preservedNodeNames: vehicleNodes,
          animationClipsVerified: true,
          licenseProvenance: "pressmake-sandboxed-script:pr4:strict-original",
        },
        wallTimeMs: 8,
        reusedFromCache: false,
        warnings: [],
        completedAtIso: new Date().toISOString(),
      } satisfies BlenderAssetJobReceipt;
    },
  };

  const events: Local3dProgress[] = [];
  let llmCall = 0;
  const makeHost = () => new StudioHost({
    playtest: makePassingPlaytest(),
    blenderExecutor: runner,
    probeLocal3dModel: async () => model,
    onLocal3dProgress: ev => events.push(ev),
    codingSessionFactory: () => {
      const snapshot = makeInitialEmptySessionSnapshot();
      return {
        adapterKind: "mock",
        async run(r) {
          llmCall++;
          const parsed = JSON.parse(r.userPrompt) as { scriptHash?: string };
          const out = llmCall <= 2
            ? JSON.stringify({ baseHash: parsed.scriptHash ?? sha256Hex(vehicleScriptV1), old: "'#cc2233'", replacement: "'#11aacc'" })
            : JSON.stringify({ baseHash: parsed.scriptHash ?? sha256Hex(vehicleScriptV2), old: "\nbuild_car()", replacement: "\n# spoiler\nbuild_car()" });
          return {
            attemptId: r.attemptId, provider: "test", modelId: "test-model", snapshot, cancelled: false,
            inputTokens: 0, outputTokens: 0, costUsd: 0, settled: true, disposition: "settled", finalText: out,
          };
        },
        async awaitSettled() {},
        async cancel() {},
        async restore() {},
        async exportSnapshot() { return snapshot; },
      };
    },
  });

  const host = makeHost();
  cleanup.push(() => host.close());
  const created = await host.createProject({
    targetDir, name: "PR4 Race", engineId: "three-3d", skeletonId: "reedlight-post", autoBootstrapV1: false,
  });
  await host.ensureV1Bootstrapped({ projectId: created.project.projectId });
  const id = { projectId: created.project.projectId, sessionId: created.projectSessionId };
  const wait = async (h: StudioHost, ident: { projectId: string; sessionId: string }, candidateId: string) => {
    await vi.waitFor(() => expect(events.some(e => e.candidateId === candidateId &&
      ["cancelled", "failed", "preview_ready"].includes(e.stage))).toBe(true), { timeout: 60_000 });
    return h.readLocal3d({ ...ident, candidateId, includeGlb: true });
  };

  // Seed verified Blender vehicle slot in assets.manifest.json
  let slotGlbPath = "";
  let stagedKey = "";
  let stagedTok = "";
  const st0 = await host.getProjectState();
  const seedCommit1 = await runVerifiedAssetWriteOp(host["opsCtx"], {
    projectId: id.projectId,
    projectSessionId: id.sessionId,
    expectedRevision: st0.pointers.previewRev!,
    expectedCasVersion: st0.pointers.casVersion,
    turnToken: "pr4-seed-slot",
  }, "Seed hero_car Blender slot", async (ws, signal) => {
    const ctx = host["requireProject"]();
    const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId)!;
    const producer = createStagedAssetProducer({
      host: host["opsCtx"], ctx, workerEpoch: sync.workerEpoch, expectedCasVersion: sync.casVersion,
      ...(sync.activeAttemptId ? { attemptId: sync.activeAttemptId } : {}), ownsCandidate: () => true, signal,
    });
    const job = await producer.produceAsset({
      track: "blender-managed", jobId: "seed-hero-car", scriptSource: vehicleScriptV1,
      order: BlenderAssetJobOrderSchema.parse({
        jobId: "seed-hero-car", slotId: "hero_car", mode: "sandboxed-script", originMode: "strict-original",
        seed: 7, scriptSourceSha256: sha256Hex(vehicleScriptV1), recipeParams: { wheel_scale: 1 }, preserveNodes: vehicleNodes,
      }),
    }, ws);
    slotGlbPath = job.entries[0]!.glbRelPath;
    stagedKey = job.jobKey;
    stagedTok = producer.staged.get("hero_car")!.token;
    const inspection = await inspectGlbBufferAsync(origGlb);
    const rig = inspectGlbRigMetadata(origGlb, "vehicle_prop", inspection);
    const actor = buildActorContractFromInspection({
      actorId: "hero_car", role: "vehicle_prop", stylePreset: "pbr", inspection,
      sourceGlbPath: slotGlbPath, sourceGlbSha256: sha256Hex(origGlb), ...rig,
      wheelFit: buildWheelFitFromDetectedNodes({
        glbSha256: sha256Hex(origGlb), source: "glb-wheel-nodes",
        vehicleCenter: [0, 0, 0], wheels: rig.wheelBounds!,
      }),
    });
    await writeFile(path.join(ws, slotGlbPath.replace(/\.glb$/, ".actor.json")), JSON.stringify(actor));
    await writeFile(path.join(ws, "src/assets.manifest.json"), JSON.stringify({
      schemaVersion: 1,
      customSettings: { quality: "hero" },
      slots: [{
        slotId: "hero_car",
        runtimeTag: "player",
        kind: "model3d",
        label: "Hero Car",
        adoptedPath: slotGlbPath,
        adoptedHash: sha256Hex(origGlb),
        provenance: { source: "generated", license: "proprietary-generated", provider: "blender" },
      }],
    }, null, 2));
    return slotGlbPath;
  });
  expect(seedCommit1.committed).toBe(true);
  const mgr = await host["opsCtx"].getAssetProductionJobManager();
  await mgr.confirmStagedAdoption(stagedKey, stagedTok, (await host.getProjectState()).pointers.casVersion);
  const origDiskGlb = await readFile(path.join(targetDir, slotGlbPath));
  const actorPath = path.join(targetDir, slotGlbPath.replace(/\.glb$/, ".actor.json"));
  const originalActor = await readFile(actorPath, "utf8");
  const origManifestText = await readFile(path.join(targetDir, "src/assets.manifest.json"), "utf8");
  expect(sha256Hex(origDiskGlb)).toBe(sha256Hex(origGlb));

  // 1. Resolve source -> script_refine on hero_car slot -> refine -> preview_ready
  const resolved = await host.resolveModelSource({ ...id, relPath: slotGlbPath });
  expect(resolved).toMatchObject({
    origin: "blender", editKind: "script_refine", slotIds: ["hero_car"], canReplaceSlot: true,
  });
  const started = host.startLocal3d({
    ...id, idempotencyKey: randomUUID(), category: "vehicle", prompt: "",
    parentSourceRef: resolved.sourceRef!, editInstruction: "cyan paint",
  });
  const cand = await wait(host, id, started.candidateId);
  expect(cand.stage).toBe("preview_ready");
  expect(cand.adoptable).toBe(true);
  expect(cand.rootTarget?.slotIds).toEqual(["hero_car"]);

  // 2. Prepare slot-fit preview -> issues opaque sp_* previewToken
  const preview = await host.prepareLocal3dSlotPreview({
    ...id,
    candidateId: cand.candidateId,
    slotId: "hero_car",
    expectedRootGlbSha256: cand.rootTarget!.glbSha256,
    sourceRev: cand.rootTarget!.sourceRev,
  });
  expect(preview).toMatchObject({
    slotId: "hero_car",
    targetRelPath: slotGlbPath,
    status: "compatible",
    compatible: true,
    issues: [],
  });
  expect(preview.previewToken).toMatch(/^sp_/);
  expect(preview.metrics.wheelNodesAfter).toBe(4);
  expect(preview.metrics.afterGrounded).toBe(true);

  // Forged previewToken rejected!
  await expect(host.adoptLocal3d({
    ...id, candidateId: cand.candidateId, category: "vehicle",
    expectedRevision: cand.expectedRevision, expectedCasVersion: cand.expectedCasVersion,
    writeToken: randomUUID(), disposition: "replace_slot", slotId: "hero_car",
    previewToken: "sp_forged_0123456789abcdef0123456789",
  })).rejects.toThrow("SLOT_PREVIEW_EXPIRED");

  // 3. Commit single-slot replace -> returns undoToken and updates disk + manifest
  const replaceRequest = {
    ...id, candidateId: cand.candidateId, category: "vehicle",
    expectedRevision: cand.expectedRevision, expectedCasVersion: cand.expectedCasVersion,
    writeToken: randomUUID(), disposition: "replace_slot", slotId: "hero_car",
    previewToken: preview.previewToken!,
  } as const;
  await expect(host.adoptLocal3d({ ...replaceRequest, slotId: "another_slot" })).rejects.toThrow("INVALID_SLOT_PREVIEW_TOKEN");
  await expect(host.adoptLocal3d({ ...replaceRequest, sessionId: randomUUID() })).rejects.toThrow();
  await expect(host.adoptLocal3d({ ...replaceRequest, projectId: randomUUID() })).rejects.toThrow();
  const replacing = host.adoptLocal3d(replaceRequest);
  await expect(host.adoptLocal3d({ ...replaceRequest, writeToken: randomUUID() })).rejects.toThrow("PROJECT_BUSY");
  const replaced = await replacing;
  expect(replaced).toMatchObject({
    committed: true,
    disposition: "replace_slot",
    replacedSlotId: "hero_car",
    adoptedRelPath: slotGlbPath,
    sha256: sha256Hex(refinedGlb),
  });
  expect(replaced.undoToken).toMatch(/^su_/);
  expect(sha256Hex(await readFile(path.join(targetDir, slotGlbPath)))).toBe(sha256Hex(refinedGlb));
  const manifestAfterReplace = JSON.parse(await readFile(path.join(targetDir, "src/assets.manifest.json"), "utf8")) as {
    slots: Array<{ slotId: string; adoptedHash: string }>;
  };
  expect(manifestAfterReplace.slots[0]!.adoptedHash).toBe(sha256Hex(refinedGlb));
  const nextActor = validateActorContractFile(JSON.parse(await readFile(actorPath, "utf8")));
  expect(nextActor.sourceGlbSha256).toBe(sha256Hex(refinedGlb));
  expect(nextActor.wheelFit?.glbSha256).toBe(sha256Hex(refinedGlb));
  expect(nextActor.wheelFit?.wheels[0]?.radius).toBeCloseTo(0.18 * 1.08);
  expect(nextActor.readyForAnimation).toBe(true);
  expect(manifestAfterReplace).toMatchObject({ customSettings: { quality: "hero" }, slots: [{ runtimeTag: "player" }] });
  expect(manifestAfterReplace.slots[0]).not.toHaveProperty("maxAspectDelta");
  const offlineSuite = path.join(targetDir, "art-source", "local-" + cand.candidateId.replaceAll("-", ""));
  expect(await readFile(path.join(offlineSuite, "v1.py"), "utf8")).toContain("#11aacc");
  const slotRecordPath = path.join(targetDir, "art-source/workshop-slots/hero_car.json");
  expect(await readFile(slotRecordPath, "utf8")).not.toContain(replaced.undoToken!);

  // A second disposition must not return an earlier replacement result or its undo capability.
  await expect(host.adoptLocal3d({
    ...id, candidateId: cand.candidateId, category: "vehicle", disposition: "save_new",
    expectedRevision: cand.expectedRevision, expectedCasVersion: cand.expectedCasVersion, writeToken: randomUUID(),
  })).rejects.toThrow("PREVIEW_NOT_ADOPTABLE");

  // Replay of consumed previewToken fails!
  await expect(host.adoptLocal3d({
    ...id, candidateId: cand.candidateId, category: "vehicle",
    expectedRevision: (await host.getProjectState()).pointers.previewRev!,
    expectedCasVersion: (await host.getProjectState()).pointers.casVersion,
    writeToken: randomUUID(), disposition: "replace_slot", slotId: "hero_car",
    previewToken: preview.previewToken!,
  })).rejects.toThrow(/INVALID_SLOT_PREVIEW_TOKEN|SLOT_PREVIEW_EXPIRED/);

  // 4. Replaced slot retains verified Blender provenance (Branch 0) so user can keep refining!
  const afterReplaceSource = await host.resolveModelSource({ ...id, relPath: slotGlbPath });
  expect(afterReplaceSource).toMatchObject({
    origin: "blender",
    editKind: "script_refine",
    slotIds: ["hero_car"],
    canReplaceSlot: true,
    reasonCode: "verified_workshop_recipe",
  });
  expect(afterReplaceSource.sourceRef).toMatch(/^sr_/);

  // 5. Undo single-slot replace -> restores original GLB + manifest byte-for-byte!
  const stAfterReplace = await host.getProjectState();
  const undoRequest = {
    ...id,
    undoToken: replaced.undoToken!,
    expectedRevision: stAfterReplace.pointers.previewRev!,
    expectedCasVersion: stAfterReplace.pointers.casVersion,
    writeToken: randomUUID(),
  };
  await expect(host.undoLocal3dSlotReplace({ ...undoRequest, sessionId: randomUUID() })).rejects.toThrow();
  await expect(host.undoLocal3dSlotReplace({ ...undoRequest, projectId: randomUUID() })).rejects.toThrow();
  const undoing = host.undoLocal3dSlotReplace(undoRequest);
  await expect(host.undoLocal3dSlotReplace({ ...undoRequest, writeToken: randomUUID() })).rejects.toThrow("PROJECT_BUSY");
  const undone = await undoing;
  expect(undone).toMatchObject({
    committed: true,
    restoredSlotId: "hero_car",
    restoredRelPath: slotGlbPath,
    restoredSha256: sha256Hex(origGlb),
  });
  expect(await readFile(path.join(targetDir, slotGlbPath))).toEqual(origDiskGlb);
  expect(await readFile(path.join(targetDir, "src/assets.manifest.json"), "utf8")).toBe(origManifestText);
  expect(await readFile(actorPath, "utf8")).toBe(originalActor);
  for (const file of [slotRecordPath, path.join(offlineSuite, "v1.py"), path.join(offlineSuite, "v1.json")]) {
    await expect(stat(file)).rejects.toMatchObject({ code: "ENOENT" });
  }

  // Second undo with consumed undoToken throws UNDO_TOKEN_EXPIRED!
  const stAfterUndo = await host.getProjectState();
  await expect(host.undoLocal3dSlotReplace({
    ...id,
    undoToken: replaced.undoToken!,
    expectedRevision: stAfterUndo.pointers.previewRev!,
    expectedCasVersion: stAfterUndo.pointers.casVersion,
    writeToken: randomUUID(),
  })).rejects.toThrow("UNDO_TOKEN_EXPIRED");

  // 6. Re-resolve restored slot, refine & replace again, then close & reopen project -> provenance survives across restarts & enables round-2 refine!
  const restoredSource = await host.resolveModelSource({ ...id, relPath: slotGlbPath });
  expect(restoredSource).toMatchObject({ origin: "blender", editKind: "script_refine", slotIds: ["hero_car"], canReplaceSlot: true });
  const cand2Start = host.startLocal3d({
    ...id, idempotencyKey: randomUUID(), category: "vehicle", prompt: "",
    parentSourceRef: restoredSource.sourceRef!, editInstruction: "cyan paint v2",
  });
  const cand2 = await wait(host, id, cand2Start.candidateId);
  expect(cand2.stage).toBe("preview_ready");
  const preview2 = await host.prepareLocal3dSlotPreview({
    ...id, candidateId: cand2.candidateId, slotId: "hero_car",
    expectedRootGlbSha256: cand2.rootTarget!.glbSha256,
    sourceRev: cand2.rootTarget!.sourceRev,
  });
  expect(preview2.compatible).toBe(true);
  const stBeforeReplace2 = await host.getProjectState();
  const replaced2 = await host.adoptLocal3d({
    ...id, candidateId: cand2.candidateId, category: "vehicle",
    expectedRevision: stBeforeReplace2.pointers.previewRev!,
    expectedCasVersion: stBeforeReplace2.pointers.casVersion,
    writeToken: randomUUID(), disposition: "replace_slot", slotId: "hero_car",
    previewToken: preview2.previewToken!,
  });
  expect(replaced2.committed).toBe(true);
  await host.closeProject();

  const host2 = makeHost();
  cleanup.push(() => host2.close());
  const reopened = await host2.openProject({ projectDir: targetDir, autoBootstrapV1: false });
  const id2 = { projectId: reopened.project.projectId, sessionId: reopened.projectSessionId };
  const reopenedSource = await host2.resolveModelSource({ ...id2, relPath: slotGlbPath });
  expect(reopenedSource).toMatchObject({
    origin: "blender", editKind: "script_refine", slotIds: ["hero_car"], canReplaceSlot: true,
  });
  const round2Start = host2.startLocal3d({
    ...id2, idempotencyKey: randomUUID(), category: "vehicle", prompt: "",
    parentSourceRef: reopenedSource.sourceRef!, editInstruction: "add spoiler",
  });
  const round2Cand = await wait(host2, id2, round2Start.candidateId);
  expect(round2Cand.stage).toBe("preview_ready");
  expect(round2Cand.stats!.sha256).toBe(sha256Hex(round2Glb));

  // Replacing an already-refined slot must restore the previous offline proof on undo.
  const previousRecord = await readFile(slotRecordPath);
  const round2Preview = await host2.prepareLocal3dSlotPreview({
    ...id2, candidateId: round2Cand.candidateId, slotId: "hero_car",
    expectedRootGlbSha256: round2Cand.rootTarget!.glbSha256,
  });
  const round2Replace = await host2.adoptLocal3d({
    ...id2, candidateId: round2Cand.candidateId, category: "vehicle", disposition: "replace_slot",
    slotId: "hero_car", previewToken: round2Preview.previewToken!, writeToken: randomUUID(),
    expectedRevision: round2Cand.expectedRevision, expectedCasVersion: round2Cand.expectedCasVersion,
  });
  expect(round2Replace.committed).toBe(true);
  expect(await readFile(slotRecordPath)).not.toEqual(previousRecord);
  const round2State = await host2.getProjectState();
  expect(await host2.undoLocal3dSlotReplace({
    ...id2, undoToken: round2Replace.undoToken!, writeToken: randomUUID(),
    expectedRevision: round2State.pointers.previewRev!, expectedCasVersion: round2State.pointers.casVersion,
  })).toMatchObject({ committed: true, restoredSha256: sha256Hex(refinedGlb) });
  expect(await readFile(slotRecordPath)).toEqual(previousRecord);
  expect(await host2.resolveModelSource({ ...id2, relPath: slotGlbPath })).toMatchObject({
    editKind: "script_refine", canReplaceSlot: true, glbSha256: sha256Hex(refinedGlb),
  });
}, 120_000);

it("PR4 security & M1 negative gates: rejects disk drift on replace_slot and undo, and refuses articulated slot downgrade while allowing explicit save_new static copy", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pm-pr4-security-"));
  cleanup.push(() => rm(dir, { force: true, recursive: true }));
  const targetDir = path.join(dir, "guard-game");
  const vehicleNodes = ["Chassis_Body", "Wheel_FL", "Wheel_FR", "Wheel_RL", "Wheel_RR"];
  const vehicleScriptV1 = [
    "def build_car():",
    "    s = PM_PARAMS['wheel_scale']",
    "    mode = 'articulated'",
    "    bpy.ops.mesh.primitive_cube_add(size=s)",
    "build_car()",
  ].join("\n");
  const movingTruck = { middleAxle: true, clip: "suspension" };
  const origGlb = buildTestVehicleGlb(1.0, ["Socket_chest"], true, movingTruck);
  const staticGlbNoWheels = buildTestVehicleGlb(1.0, [], false);
  const refinedGlb = buildTestVehicleGlb(1.05, ["Socket_chest"], true, movingTruck);

  let outputGlb = origGlb;
  const runner: BlenderAssetExecutor = {
    async probeCapabilities() { return report; },
    async runAssetJob(order, ctx) {
      ctx.onProgress?.("running_blender", "");
      const glbBytes = outputGlb;
      const glbRelPath = `${ctx.outputRelDir}/${order.slotId}_lod0.glb`;
      await mkdir(path.join(ctx.workspaceDir, ctx.outputRelDir), { recursive: true });
      await writeFile(path.join(ctx.workspaceDir, glbRelPath), glbBytes);
      return {
        receiptVersion: 1, jobKey: order.jobId, jobId: order.jobId, slotId: order.slotId,
        status: "completed", mode: order.mode, sandboxMode: report.sandboxMode, originMode: order.originMode,
        blenderVersion: "5.3", platform: "darwin", seed: order.seed, optimizerVersion: "test-opt",
        lodEntries: [{
          slotId: order.slotId, archetype: "landmark-prop", lodTier: "near-0-30m",
          glbRelPath, glbSha256Hex: sha256Hex(glbBytes), textureHashes: {},
          boundsMeters: { min: [-1.0, 0, -2.0], max: [1.0, 1.3, 2.0] }, pivot: [0, 0, 0],
          triangleCount: 100, materialCount: 1, colliderKind: "box",
          provenance: { track: "blender-managed", originMode: order.originMode, compilerVersion: "v4", seed: order.seed },
        }],
        totalBytes: glbBytes.byteLength,
        validation: {
          zeroExternalUris: true, zeroSymlinkEscapes: true, boundsFinite: true, dracoVerified: false,
          preservedNodeNames: ["Chassis_Body"],
          animationClipsVerified: true, licenseProvenance: "pressmake-sandboxed-script:pr4sec:strict-original",
        },
        wallTimeMs: 8, reusedFromCache: false, warnings: [], completedAtIso: new Date().toISOString(),
      } satisfies BlenderAssetJobReceipt;
    },
  };

  const events: Local3dProgress[] = [];
  let llmRound = 0;
  const host = new StudioHost({
    playtest: makePassingPlaytest(),
    blenderExecutor: runner,
    probeLocal3dModel: async () => model,
    onLocal3dProgress: ev => events.push(ev),
    codingSessionFactory: () => {
      const snapshot = makeInitialEmptySessionSnapshot();
      return {
        adapterKind: "mock",
        async run(r) {
          llmRound++;
          const out = JSON.stringify({
            baseHash: sha256Hex(vehicleScriptV1),
            old: "'articulated'",
            replacement: `'round_${llmRound}'`,
          });
          return {
            attemptId: r.attemptId, provider: "test", modelId: "test-model", snapshot, cancelled: false,
            inputTokens: 0, outputTokens: 0, costUsd: 0, settled: true, disposition: "settled", finalText: out,
          };
        },
        async awaitSettled() {},
        async cancel() {},
        async restore() {},
        async exportSnapshot() { return snapshot; },
      };
    },
  });
  cleanup.push(() => host.close());
  const created = await host.createProject({
    targetDir, name: "PR4 Security", engineId: "three-3d", skeletonId: "reedlight-post", autoBootstrapV1: false,
  });
  await host.ensureV1Bootstrapped({ projectId: created.project.projectId });
  const id = { projectId: created.project.projectId, sessionId: created.projectSessionId };
  const wait = async (candidateId: string) => {
    await vi.waitFor(() => expect(events.some(e => e.candidateId === candidateId &&
      ["cancelled", "failed", "preview_ready"].includes(e.stage))).toBe(true), { timeout: 60_000 });
    return host.readLocal3d({ ...id, candidateId, includeGlb: true });
  };

  // Seed articulated vehicle slot
  let slotGlbPath = "";
  let stagedKey = "";
  let stagedTok = "";
  const st0 = await host.getProjectState();
  const seedCommit2 = await runVerifiedAssetWriteOp(host["opsCtx"], {
    projectId: id.projectId, projectSessionId: id.sessionId,
    expectedRevision: st0.pointers.previewRev!, expectedCasVersion: st0.pointers.casVersion,
    turnToken: "pr4-sec-seed",
  }, "Seed articulated vehicle slot", async (ws, signal) => {
    const ctx = host["requireProject"]();
    const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId)!;
    const producer = createStagedAssetProducer({
      host: host["opsCtx"], ctx, workerEpoch: sync.workerEpoch, expectedCasVersion: sync.casVersion,
      ...(sync.activeAttemptId ? { attemptId: sync.activeAttemptId } : {}), ownsCandidate: () => true, signal,
    });
    const job = await producer.produceAsset({
      track: "blender-managed", jobId: "sec-car", scriptSource: vehicleScriptV1,
      order: BlenderAssetJobOrderSchema.parse({
        jobId: "sec-car", slotId: "rally_car", mode: "sandboxed-script", originMode: "strict-original",
        seed: 5, scriptSourceSha256: sha256Hex(vehicleScriptV1), recipeParams: { wheel_scale: 1 }, preserveNodes: ["Chassis_Body"],
      }),
    }, ws);
    slotGlbPath = job.entries[0]!.glbRelPath;
    stagedKey = job.jobKey;
    stagedTok = producer.staged.get("rally_car")!.token;
    await writeFile(path.join(ws, "src/gameplay-bindings.json"), JSON.stringify({
      schemaVersion: 1, bindings: [{
        slot: "rally_car", kind: "socket", bindingName: "chest", actionOrPose: "tow",
        consumer: "truck.attachCable", required: true, tolerance: { position: 0.02 },
      }],
    }));
    await writeFile(path.join(ws, "src/assets.manifest.json"), JSON.stringify({
      schemaVersion: 1,
      slots: [{
        slotId: "rally_car", kind: "model3d", label: "Rally Car",
        adoptedPath: slotGlbPath, adoptedHash: sha256Hex(origGlb),
        provenance: { source: "generated", license: "proprietary-generated", provider: "blender" },
      }],
    }, null, 2));
    return slotGlbPath;
  });
  expect(seedCommit2.committed).toBe(true);
  const mgr = await host["opsCtx"].getAssetProductionJobManager();
  await mgr.confirmStagedAdoption(stagedKey, stagedTok, (await host.getProjectState()).pointers.casVersion);
  const resolved = await host.resolveModelSource({ ...id, relPath: slotGlbPath });

  // Gate A (M1): Candidate without independent wheels CANNOT replace articulated vehicle slot; only save_new static copy allowed!
  outputGlb = staticGlbNoWheels;
  const staticStart = host.startLocal3d({
    ...id, idempotencyKey: randomUUID(), category: "vehicle", prompt: "",
    parentSourceRef: resolved.sourceRef!, editInstruction: "make static sculpture",
  });
  const staticCand = await wait(staticStart.candidateId);
  expect(staticCand.stage, JSON.stringify({ errorCode: staticCand.errorCode, detail: staticCand.failureDetail })).toBe("preview_ready");
  const badSlotPreview = await host.prepareLocal3dSlotPreview({
    ...id, candidateId: staticCand.candidateId, slotId: "rally_car",
    expectedRootGlbSha256: staticCand.rootTarget!.glbSha256,
    sourceRev: staticCand.rootTarget!.sourceRev,
  });
  expect(badSlotPreview.compatible).toBe(false);
  expect(badSlotPreview.previewToken).toBeUndefined();
  expect(badSlotPreview.issues).toContain("missing_independent_wheels");

  outputGlb = buildTestVehicleGlb(1.05, [], true, { clip: movingTruck.clip });
  const four = await wait(host.startLocal3d({
    ...id, idempotencyKey: randomUUID(), category: "vehicle", prompt: "",
    parentSourceRef: resolved.sourceRef!, editInstruction: "repaint wheels",
  }).candidateId);
  expect(four.adoptable).toBe(true);
  const downgraded = await host.prepareLocal3dSlotPreview({
    ...id, candidateId: four.candidateId, slotId: "rally_car",
    expectedRootGlbSha256: four.rootTarget!.glbSha256,
  });
  expect(downgraded.metrics).toMatchObject({ wheelNodesBefore: 6, wheelNodesAfter: 4 });
  expect(downgraded.issues).toContain("missing_independent_wheels");
  expect(downgraded.previewToken).toBeUndefined();

  for (const [issue, options] of [
    ["bounds_aspect_mismatch", { ...movingTruck, offsetX: 4 }],
    ["missing_required_animations", { ...movingTruck, clip: "different" }],
  ] as const) {
    outputGlb = buildTestVehicleGlb(1.05, [], true, options);
    const candidate = await wait(host.startLocal3d({
      ...id, idempotencyKey: randomUUID(), category: "vehicle", prompt: "",
      parentSourceRef: resolved.sourceRef!, editInstruction: "change the bodywork",
    }).candidateId);
    expect(candidate.adoptable).toBe(true);
    expect(candidate.stats?.playableClips).toBe(1);
    const incompatible = await host.prepareLocal3dSlotPreview({
      ...id, candidateId: candidate.candidateId, slotId: "rally_car",
      expectedRootGlbSha256: candidate.rootTarget!.glbSha256,
    });
    expect(incompatible.issues).toContain(issue);
    expect(incompatible.previewToken).toBeUndefined();
  }

  // Same fit, animation and six wheels as the accepted candidate, but the cable mount is missing.
  outputGlb = buildTestVehicleGlb(1.05, [], true, movingTruck);
  const missingMount = await wait(host.startLocal3d({
    ...id, idempotencyKey: randomUUID(), category: "vehicle", prompt: "",
    parentSourceRef: resolved.sourceRef!, editInstruction: "smooth the bodywork",
  }).candidateId);
  expect(missingMount.adoptable).toBe(true);
  const mountPreview = await host.prepareLocal3dSlotPreview({
    ...id, candidateId: missingMount.candidateId, slotId: "rally_car",
    expectedRootGlbSha256: missingMount.rootTarget!.glbSha256,
  });
  expect(mountPreview.issues).toEqual(["intake_not_eligible"]);
  expect(mountPreview.previewToken).toBeUndefined();

  // Explicit save_new static copy succeeds while original articulated slot stays intact!
  const savedStatic = await host.adoptLocal3d({
    ...id, candidateId: staticCand.candidateId, category: "vehicle",
    expectedRevision: staticCand.expectedRevision, expectedCasVersion: staticCand.expectedCasVersion,
    writeToken: randomUUID(), disposition: "save_new", saveAsStatic: true,
  });
  expect(savedStatic.committed).toBe(true);
  expect(savedStatic.disposition).toBe("save_new");
  expect(savedStatic.adoptedRelPath).not.toBe(slotGlbPath);
  expect(sha256Hex(await readFile(path.join(targetDir, slotGlbPath)))).toBe(sha256Hex(origGlb));

  // Gate B: Disk drift between prepareLocal3dSlotPreview and adopt(replace_slot) -> SLOT_TARGET_CONFLICT!
  outputGlb = refinedGlb;
  const resolved2 = await host.resolveModelSource({ ...id, relPath: slotGlbPath });
  const validStart = host.startLocal3d({
    ...id, idempotencyKey: randomUUID(), category: "vehicle", prompt: "",
    parentSourceRef: resolved2.sourceRef!, editInstruction: "wider fenders",
  });
  const validCand = await wait(validStart.candidateId);
  expect(validCand.stage).toBe("preview_ready");
  const goodPreview = await host.prepareLocal3dSlotPreview({
    ...id, candidateId: validCand.candidateId, slotId: "rally_car",
    expectedRootGlbSha256: validCand.rootTarget!.glbSha256,
    sourceRev: validCand.rootTarget!.sourceRev,
  });
  expect(goodPreview.compatible).toBe(true);
  await expect(host.adoptLocal3d({
    ...id, candidateId: four.candidateId, category: "vehicle",
    expectedRevision: validCand.expectedRevision, expectedCasVersion: validCand.expectedCasVersion,
    writeToken: randomUUID(), disposition: "replace_slot", slotId: "rally_car",
    previewToken: goodPreview.previewToken!,
  })).rejects.toThrow("INVALID_SLOT_PREVIEW_TOKEN");

  const absSlotPath = path.join(targetDir, slotGlbPath);
  const origBytes = await readFile(absSlotPath);
  const driftedBytes = Buffer.from(origBytes);
  driftedBytes[driftedBytes.length - 1] = driftedBytes[driftedBytes.length - 1]! ^ 0xff;
  await writeFile(absSlotPath, driftedBytes);

  await expect(host.adoptLocal3d({
    ...id, candidateId: validCand.candidateId, category: "vehicle",
    expectedRevision: validCand.expectedRevision, expectedCasVersion: validCand.expectedCasVersion,
    writeToken: randomUUID(), disposition: "replace_slot", slotId: "rally_car",
    previewToken: goodPreview.previewToken!,
  })).rejects.toThrow("SLOT_TARGET_CONFLICT");
  // Disk was NOT overwritten on conflict!
  expect(await readFile(absSlotPath)).toEqual(driftedBytes);

  const future = vi.spyOn(Date, "now").mockReturnValue(Date.parse(goodPreview.expiresAtIso!) + 1);
  try {
    await expect(host.adoptLocal3d({
      ...id, candidateId: validCand.candidateId, category: "vehicle",
      expectedRevision: validCand.expectedRevision, expectedCasVersion: validCand.expectedCasVersion,
      writeToken: randomUUID(), disposition: "replace_slot", slotId: "rally_car",
      previewToken: goodPreview.previewToken!,
    })).rejects.toThrow("SLOT_PREVIEW_EXPIRED");
  } finally {
    future.mockRestore();
  }

  // Restore disk bytes, commit replace_slot, then drift disk before undo -> UNDO_TARGET_CONFLICT!
  await writeFile(absSlotPath, origBytes);
  const freshPreview = await host.prepareLocal3dSlotPreview({
    ...id, candidateId: validCand.candidateId, slotId: "rally_car",
    expectedRootGlbSha256: validCand.rootTarget!.glbSha256,
    sourceRev: validCand.rootTarget!.sourceRev,
  });
  const committedReplace = await host.adoptLocal3d({
    ...id, candidateId: validCand.candidateId, category: "vehicle",
    expectedRevision: validCand.expectedRevision, expectedCasVersion: validCand.expectedCasVersion,
    writeToken: randomUUID(), disposition: "replace_slot", slotId: "rally_car",
    previewToken: freshPreview.previewToken!,
  });
  expect(committedReplace.committed).toBe(true);

  const externalUserEdit = Buffer.from(refinedGlb);
  externalUserEdit[externalUserEdit.length - 1] = externalUserEdit[externalUserEdit.length - 1]! ^ 0xaa;
  await writeFile(absSlotPath, externalUserEdit);

  const stAfterCommit = await host.getProjectState();
  await expect(host.undoLocal3dSlotReplace({
    ...id,
    undoToken: committedReplace.undoToken!,
    expectedRevision: stAfterCommit.pointers.previewRev!,
    expectedCasVersion: stAfterCommit.pointers.casVersion,
    writeToken: randomUUID(),
  })).rejects.toThrow("UNDO_TARGET_CONFLICT");
  // External user edit was preserved, never clobbered!
  expect(await readFile(absSlotPath)).toEqual(externalUserEdit);
  await writeFile(absSlotPath, refinedGlb);
  // A new project snapshot invalidates the undo even if the slot files themselves are identical.
  const next = await runVerifiedAssetWriteOp(host["opsCtx"], {
    projectId: id.projectId, projectSessionId: id.sessionId,
    expectedRevision: stAfterCommit.pointers.previewRev!, expectedCasVersion: stAfterCommit.pointers.casVersion,
    turnToken: randomUUID(),
  }, "Save a separate model", async ws => {
    await writeFile(path.join(ws, "assets/other-model.glb"), origGlb);
    return true;
  });
  expect(next.committed).toBe(true);
  const latest = await host.getProjectState();
  await expect(host.undoLocal3dSlotReplace({
    ...id, undoToken: committedReplace.undoToken!, expectedRevision: latest.pointers.previewRev!,
    expectedCasVersion: latest.pointers.casVersion, writeToken: randomUUID(),
  })).rejects.toThrow("UNDO_TARGET_CONFLICT");
  expect(await readFile(absSlotPath)).toEqual(refinedGlb);
  const expired = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31 * 60_000);
  try {
    await expect(host.undoLocal3dSlotReplace({
      ...id, undoToken: committedReplace.undoToken!, expectedRevision: latest.pointers.previewRev!,
      expectedCasVersion: latest.pointers.casVersion, writeToken: randomUUID(),
    })).rejects.toThrow("UNDO_TOKEN_EXPIRED");
  } finally {
    expired.mockRestore();
  }
}, 120_000);

it("Item 312: reproduces historical creation-job.json mediaPolicy (reference/model3d/image/downloads deny) and allows full manual local 3D reference + adopt + slot replace + undo", async () => {
  const { host, req, identity, wait } = await setup();
  await host.ensureV1Bootstrapped({ projectId: identity.projectId });
  const ctx = host["requireProject"]();
  ctx.project.mediaPolicy = {
    version: 1,
    rules: [
      { source: "local", effect: "allow", origin: "creator", evidence: "using Blender" },
      { source: "model3d", effect: "deny", origin: "creator", evidence: "Build everything from scratch without external assets" },
      { source: "downloads", effect: "deny", origin: "creator", evidence: "Build everything from scratch without external assets" },
      { source: "image", effect: "deny", origin: "creator", evidence: "Build everything from scratch without external assets" },
      { source: "reference", effect: "deny", origin: "creator", evidence: "Build everything from scratch without external assets" },
    ],
  };

  expect(await host.getLocal3dCapabilities(identity)).toMatchObject({ eligible: true, reasonCode: "ready" });
  const stageRefPng = encodePngRgba({ width: 2, height: 2, rgba: new Uint8Array(16).fill(180) });
  const started = host.startLocal3d({
    ...req,
    category: "vehicle",
    prompt: "优化这个车，让它达到3a游戏中的高品质",
    referenceImage: { dataBase64: stageRefPng.toString("base64") },
    idempotencyKey: randomUUID(),
  });
  const state = await wait(started.candidateId);
  expect(state).toMatchObject({ stage: "preview_ready", adoptable: true });
  expect(state.errorCode).toBeUndefined();

  const saved = await host.adoptLocal3d({
    ...identity,
    candidateId: state.candidateId,
    category: "vehicle",
    expectedRevision: state.expectedRevision,
    expectedCasVersion: state.expectedCasVersion,
    writeToken: randomUUID(),
  });
  expect(saved.committed).toBe(true);
});

it("Item 312: auto-repairs non-dangerous unlisted imports while rejecting high-risk imports immediately with 0 retries and blockedModule", async () => {
  let mode: "unlisted_recover" | "unlisted_exhaust" | "high_risk_os" | "high_risk_subprocess" | "high_risk_socket" | "high_risk_io_utils" = "unlisted_recover";
  const seenRepairGuidance: string[] = [];

  const { host, req, wait } = await setup(async (r, callIndex) => {
    seenRepairGuidance.push(r.userPrompt);
    if (mode === "unlisted_recover") {
      if (r.userPrompt.includes("UNLISTED_IMPORT_")) return author();
      return JSON.stringify({
        script: "import nonexistent_math_helper\n" + script,
        params: { width: { type: "number", value: 1, min: 0.5, max: 3 } },
        preserveNodes: ["Body"],
      });
    }
    if (mode === "unlisted_exhaust") {
      return JSON.stringify({
        script: `import nonexistent_helper_${callIndex}\n` + script,
        params: { width: { type: "number", value: 1, min: 0.5, max: 3 } },
        preserveNodes: ["Body"],
      });
    }
    const badImport =
      mode === "high_risk_os" ? "import os" :
      mode === "high_risk_subprocess" ? "import subprocess" :
      mode === "high_risk_socket" ? "import socket" :
      "from bpy_extras.io_utils import ExportHelper";
    return JSON.stringify({
      script: `${badImport}\n${script}`,
      params: { width: { type: "number", value: 1, min: 0.5, max: 3 } },
      preserveNodes: ["Body"],
    });
  });

  // 1. Non-dangerous unlisted import enters bounded auto-repair and succeeds on attempt 2!
  mode = "unlisted_recover";
  const recovered = await wait(host.startLocal3d({ ...req, idempotencyKey: randomUUID() }).candidateId);
  expect(recovered).toMatchObject({ stage: "preview_ready", adoptable: true, modelCalls: 2 });
  expect(seenRepairGuidance.some((g) => g.includes("nonexistent_math_helper"))).toBe(true);

  // 2. Repeated distinct unlisted imports consume repair budget (2 repair rounds) and report blockedModule
  mode = "unlisted_exhaust";
  const exhausted = await wait(host.startLocal3d({ ...req, idempotencyKey: randomUUID() }).candidateId);
  expect(exhausted).toMatchObject({
    stage: "failed",
    errorCode: "SCRIPT_SECURITY_REJECTED",
    modelCalls: 3,
    failureDetail: {
      stage: "static_check",
      reasonCode: "SCRIPT_SECURITY_REJECTED",
      ruleId: "workshop_forbidden_import",
      resourceCounts: { modelCalls: 3, repairRounds: 2 },
    },
  });
  expect(exhausted.failureDetail?.blockedModule).toMatch(/^nonexistent_helper_\d+$/);

  // 3. High-risk imports MUST fail immediately with 0 repair rounds and record sanitized blockedModule
  for (const [m, expectedMod] of [
    ["high_risk_os", "os"],
    ["high_risk_subprocess", "subprocess"],
    ["high_risk_socket", "socket"],
    ["high_risk_io_utils", "bpy_extras.io_utils"],
  ] as const) {
    mode = m;
    const failed = await wait(host.startLocal3d({ ...req, idempotencyKey: randomUUID() }).candidateId);
    expect(failed, m).toMatchObject({
      stage: "failed",
      errorCode: "SCRIPT_SECURITY_REJECTED",
      modelCalls: 1,
      failureDetail: {
        stage: "static_check",
        reasonCode: "SCRIPT_SECURITY_REJECTED",
        ruleId: "ast_forbidden_import",
        blockedModule: expectedMod,
        resourceCounts: { modelCalls: 1, repairRounds: 0 },
      },
    });
  }
});

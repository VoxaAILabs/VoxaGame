import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import {
  createLocalBlenderExecutor, generateProceduralGlbBuffer, encodePngRgba, MediaJobJournal,
} from "@pressmake/core";
import { buildStaticHumanoidGlb } from "@pressmake/core/test-fixtures";
import {
  type BlenderAssetExecutor, type BlenderAssetJobReceipt, type BlenderCapabilityReport, type Local3dProgress,
  type Local3dWorkerStart, type CodingRunRequest, StartLocal3dRequestSchema,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { StudioHost, makeInitialEmptySessionSnapshot } from "../index.js";
import { makePassingPlaytest } from "../session/handoff-playtest.fixture.js";
import { local3dCapabilities } from "./local-3d-ops.js";
import { PATCH_SNIPPET_LIMIT, parseModel, type Recipe } from "./local-3d-recipe.js";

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
  runner = executor()) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pm-workshop-test-"));
  cleanup.push(() => rm(dir, { force: true, recursive: true }));
  const events: Local3dProgress[] = [];
  const calls: CodingRunRequest[] = [];
  const host = new StudioHost({ playtest: makePassingPlaytest(), blenderExecutor: runner,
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
      }, async awaitSettled() {}, async cancel() {}, async restore() {}, async exportSnapshot() { return snapshot; } };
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
  return { host, calls, events, wait, req, identity, targetDir };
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

  // Y11: single-edit patch snippet cap relaxed from 8_192 to 32_768 chars (32 KiB)
  expect(PATCH_SNIPPET_LIMIT).toBe(32_768);
  const longComment = "# " + "a".repeat(PATCH_SNIPPET_LIMIT - 2);
  const longScript = `${script}\n${longComment}`;
  const longParent = { ...parent, script: longScript, scriptHash: sha256Hex(longScript) } as Recipe;
  const replacement32k = "# " + "b".repeat(PATCH_SNIPPET_LIMIT - 2);
  expect(
    parseModel(JSON.stringify({ baseHash: longParent.scriptHash, old: longComment, replacement: replacement32k }), longParent).script,
  ).toContain(replacement32k);
  const tooLong = "# " + "c".repeat(PATCH_SNIPPET_LIMIT - 1);
  expect(
    () => parseModel(JSON.stringify({ baseHash: longParent.scriptHash, old: longComment, replacement: tooLong }), longParent),
  ).toThrow("INVALID_EDIT");
});

it("reports the model deadline even when the isolated session masks the abort as a provider failure", async () => {
  const deadline = new AbortController();
  const { host, req, wait, calls } = await setup(async () => {
    deadline.abort(new DOMException("deadline", "TimeoutError"));
    throw new Error("LOCAL_3D_MODEL_FAILED");
  });
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const timer = vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => ms === 900_000 ? deadline.signal : timeout(ms));
  try {
    const start = Date.now();
    const job = host.startLocal3d(req);
    expect(await wait(job.candidateId)).toMatchObject({ stage: "failed", errorCode: "MODEL_TIMEOUT" });
    expect(calls[0]!.signal!.aborted).toBe(true);
    expect(Date.parse(calls[0]!.command.expiresAt) - start).toBeGreaterThanOrEqual(900_000);
    expect(timer).not.toHaveBeenCalledWith(90_000);
  } finally { timer.mockRestore(); }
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

it("rejects candidate tampering, stale sessions and policy revocation before adoption", async () => {
  const { host, req, identity, wait, calls } = await setup();
  const result = host.startLocal3d(req);
  const state = await wait(result.candidateId);
  const root = path.resolve(calls[0]!.workspaceDir, "../..");
  const adoption = { ...identity, candidateId: state.candidateId, category: req.category, writeToken: randomUUID(),
    expectedCasVersion: state.expectedCasVersion, expectedRevision: state.expectedRevision };
  await expect(host.readLocal3d({ ...adoption, sessionId: "changed" })).rejects.toThrow(/session has changed/);
  const ctx = host["requireProject"]();
  ctx.project.mediaPolicy = { version: 1, rules: [{ source: "local", effect: "deny", origin: "creator", evidence: "deny" }] };
  await expect(host.adoptLocal3d(adoption)).rejects.toThrow("POLICY_BLOCKED");
  delete ctx.project.mediaPolicy;
  await writeFile(path.join(root, "candidate.glb"), Buffer.from("changed"));
  await expect(host.readLocal3d({ ...adoption, includeGlb: true })).rejects.toThrow("HASH_MISMATCH");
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
  const charNonTPose = await wait(host.startLocal3d({ ...req, category: "character", idempotencyKey: randomUUID() }).candidateId);
  expect(charNonTPose.stats!.intake).toMatchObject({
    status: "eligible-for-scene-review",
    budget: { triangles: 100_000, bytes: 24 * 1024 * 1024 },
    actual: { hasUsableHumanoidRig: false, wheelNodes: 0, animationClips: 0 },
  });
  expect(charNonTPose.stats!.pose).not.toBe("t-pose");
  expect(charNonTPose.adoptable).toBe(false);
  await expect(host.adoptLocal3d({ ...identity, category: "character", candidateId: charNonTPose.candidateId, writeToken: randomUUID(),
    expectedCasVersion: charNonTPose.expectedCasVersion, expectedRevision: charNonTPose.expectedRevision })).rejects.toThrow("NOT_ADOPTABLE");

  const vehicleNoWheels = await wait(host.startLocal3d({ ...req, category: "vehicle", idempotencyKey: randomUUID() }).candidateId);
  expect(vehicleNoWheels.stats!.intake).toMatchObject({
    status: "source-only",
    budget: { triangles: 100_000, bytes: 24 * 1024 * 1024 },
    actual: { hasUsableHumanoidRig: false, wheelNodes: 0, animationClips: 0 },
  });
  expect(vehicleNoWheels.adoptable).toBe(false);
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

it("L2: defers execution timeout until after dequeue, gives Blender 600s, repairs edits up to 2 rounds, and retains 6 candidates", async () => {
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  const timeoutMsCalls: number[] = [];
  const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    timeoutMsCalls.push(ms);
    return realTimeout(ms);
  });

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
    });

    // 1. Queued job MUST NOT start its 900_000ms execution timeout while waiting on preceding job
    const job1 = host.startLocal3d({ ...req, idempotencyKey: randomUUID() });
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    const job2 = host.startLocal3d({ ...req, idempotencyKey: randomUUID() });
    expect(job2.queued).toBe(true);
    await new Promise((r) => setTimeout(r, 30));
    expect(timeoutMsCalls.filter((ms) => ms === 900_000)).toHaveLength(1);

    // Release job1 -> job2 dequeues and starts its fresh 900_000ms timeout + 600_000ms Blender timeout
    releaseFirst();
    const [res1, res2] = await Promise.all([wait(job1.candidateId), wait(job2.candidateId)]);
    expect(res1.stage).toBe("preview_ready");
    expect(res2.stage).toBe("preview_ready");
    expect(timeoutMsCalls.filter((ms) => ms === 900_000)).toHaveLength(2);
    expect(timeoutMsCalls.filter((ms) => ms === 600_000).length).toBeGreaterThanOrEqual(2);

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

it("allows a local job under external restrictions and aborts the live request on local revocation", async () => {
  const { host, req, wait, calls } = await setup(async r => {
    await new Promise<void>(resolve => r.signal!.addEventListener("abort", () => resolve(), { once: true }));
    return author();
  });
  const ctx = host["requireProject"]();
  ctx.project.mediaPolicy = { version: 1, rules: [{ source: "model3d", effect: "deny", origin: "creator", evidence: "external" }] };
  const job = host.startLocal3d(req);
  await vi.waitFor(() => expect(calls).toHaveLength(1));
  ctx.project.mediaPolicy.rules.push({ source: "local", effect: "deny", origin: "creator", evidence: "local" });
  const result = await wait(job.candidateId);
  expect(result.stage).toBe("cancelled");
  expect(calls[0]!.signal!.aborted).toBe(true);
});

it("cancels queued and active model runs by id and waits through late provider settlement", async () => {
  let settled = false;
  const { host, req, calls, identity, events } = await setup(async r => {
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
  await host.cancelLocal3d({ ...identity, jobId: first.jobId });
  expect(settled).toBe(true);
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

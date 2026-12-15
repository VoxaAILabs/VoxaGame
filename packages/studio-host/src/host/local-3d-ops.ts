import { randomInt, randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  BlenderAssetJobOrderSchema, DEFAULT_BLENDER_MAX_OUTPUT_BYTES, DEFAULT_BLENDER_WALL_CLOCK_SEC,
  canRunBlenderJobMode, canonicalJson, isOfflineArtSourcePath, mediaBlocked,
  type AdoptLocal3dRequest, type AdoptLocal3dResult, type BlenderCapabilityReport,
  type CancelLocal3dRequest, type DiscardLocal3dRequest, type Local3dCapabilities, type Local3dCandidate,
  type Local3dModel, type Local3dProgress, type Local3dWorkerStart, type ReadLocal3dRequest,
  type StartLocal3dResult, type UserPromptImageAttachment,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import {
  createRestrictedWorkspaceOps, createTempWorkspace, mediaPermissionDigest, openSourceSnapshotForCommit,
  prepareLocal3dReference, resolveHealthyTempDir,
} from "@pressmake/core";
import type { OpenProjectSession, StudioHostOpsContext, StudioHostOptions } from "./types.js";
import { runVerifiedAssetWriteOp } from "./asset-ops.js";
import {
  checkReceipt, GLB_LIMIT, inspectCandidate, override, parseModel, Repairable, RESPONSE_LIMIT, savedRecipe,
  systemPrompt, triangles, type Recipe, type ModelOutput,
} from "./local-3d-recipe.js";

const unavailable: Local3dModel = { modelDataLocality: "unknown", supportsInlineImages: false };
type Identity = Pick<Local3dWorkerStart, "projectId" | "sessionId">;
type Stage = Local3dProgress["stage"];
type Job = {
  ctx: OpenProjectSession;
  request: Local3dWorkerStart;
  fingerprint: string;
  result: StartLocal3dResult;
  state: Local3dCandidate;
  policy: string;
  epoch: number;
  sourceRev: string | null;
  controller: AbortController;
  expiresAt: number;
  settled: Promise<void>;
  touched: number;
  refs: number;
  bytes: number;
  root?: string;
  recipe?: Recipe;
  parent?: Job;
  parentHash?: string;
  snapshotHash?: string;
  previewed?: boolean;
  adopting?: boolean;
  conflicted?: boolean;
  inheritedReference?: boolean;
  adopted?: AdoptLocal3dResult;
};
const ttl = 30 * 60_000;
const jobTimeoutMs = 900_000;
const blenderTaskTimeoutSec = DEFAULT_BLENDER_WALL_CLOCK_SEC;
const blenderTaskTimeoutMs = blenderTaskTimeoutSec * 1000;
const maxRetainedCandidates = 6;
const maxBytes = 384 * 1024 * 1024;
const active = new Set<Job>();
const terminal = (stage: Stage) => ["preview_ready", "failed", "cancelled"].includes(stage);
const paths = (asset: string) => ({
  py: "art-source/" + asset + "/v1.py", json: "art-source/" + asset + "/v1.json",
  glb: "assets/models/" + asset + "-v1.glb",
});
const commandId = (asset: string) => "studio-local3d-" + asset;

export function local3dCapabilities(report: BlenderCapabilityReport | undefined, model: Local3dModel,
  blocked: boolean): Local3dCapabilities {
  const reasonCode = blocked ? "policy_blocked" : !report?.available ? "no_blender" :
    !report.gltfExporterAvailable ? "no_gltf_exporter" :
    report.verificationStatus === "pending" || report.verificationStatus === "verifying" ? "probing" :
    report.verificationStatus === "unsupported" ? "sandbox_unsupported" :
    !canRunBlenderJobMode(report, "sandboxed-script") ? "sandbox_unverified" :
    !model.activeModelLabel ? "no_chat_model" : "ready";
  return { ...model, reasonCode, eligible: reasonCode === "ready",
    ...(report?.version ? { blenderVersion: report.version } : {}),
    ...(report ? { sandboxMode: report.sandboxMode } : {}),
    canConvertBlend: Boolean(report?.available && report.gltfExporterAvailable) };
}

function waitForShared<T>(work: Promise<T>, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    void work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

async function reapOrphans() {
  const root = await realpath(resolveHealthyTempDir());
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const match = /^pm-local-3d-([1-9]\d{0,8})-[A-Za-z0-9]{6}$/.exec(entry.name);
    if (!match || !entry.isDirectory()) continue;
    const dir = path.join(root, entry.name);
    try {
      const stat = await lstat(dir);
      if (!stat.isDirectory() || (process.getuid && stat.uid !== process.getuid()) || (stat.mode & 0o077)) continue;
      try { process.kill(Number(match[1]), 0); }
      catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ESRCH") await rm(dir, { recursive: true, force: true });
      }
    } catch { /* A concurrent cleanup may have won. */ }
  }
}

function baseline(ctx: OpenProjectSession, req: Pick<Local3dWorkerStart, "slotContext" | "referenceImage">,
  inheritedReference = false) {
  const project = ctx.ledger.getProject(ctx.project.projectId);
  const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId);
  if (!project || !sync) throw new Error("MISSING_PROJECT");
  const scope = { slot: req.slotContext?.slotId };
  const policies = [project.mediaPolicy, ctx.project.mediaPolicy];
  if (policies.some(p => mediaBlocked(p, "local", scope) ||
    ((inheritedReference || req.referenceImage) && (mediaBlocked(p, "reference", scope) || mediaBlocked(p, "user", scope))))) {
    throw new Error("POLICY_BLOCKED");
  }
  const sourceRev = sync.previewRev === null ? sync.baselineSourceRev :
    ctx.ledger.getRevision(ctx.project.projectId, sync.previewRev)?.sourceRev ?? null;
  return { sync, sourceRev, policy: JSON.stringify(policies.map(p => mediaPermissionDigest(p) ?? null)) };
}

async function readParent(ctx: OpenProjectSession, sourceRev: string | null, rel: string, signal: AbortSignal) {
  const asset = path.posix.basename(rel, "-v1.glb");
  const files = paths(asset);
  const revision = ctx.ledger.getCommittedAttemptByCommandBase(ctx.project.projectId, commandId(asset))?.committedRevision;
  const original = revision && ctx.ledger.getRevision(ctx.project.projectId, revision)?.sourceRev;
  if (!original || !sourceRev || rel !== files.glb) throw new Error("UNTRUSTED_RECIPE");
  const current = await ctx.store.openSourceSnapshot(sourceRev);
  const committed = await ctx.store.openSourceSnapshot(original);
  for (const name of Object.values(files)) {
    const hash = current.files.find(f => f.path === name)?.sha256Hex;
    if (!hash || hash !== committed.files.find(f => f.path === name)?.sha256Hex) throw new Error("PARENT_CONFLICT");
  }
  const [script, json, glb] = await Promise.all([current.readFile(files.py, RESPONSE_LIMIT),
    current.readFile(files.json, RESPONSE_LIMIT), current.readFile(rel, GLB_LIMIT)]);
  signal.throwIfAborted();
  if (!script || !json || !glb) throw new Error("MISSING_RECIPE");
  const metadata = savedRecipe.parse(JSON.parse(json.toString()));
  if (sha256Hex(script) !== metadata.scriptHash || sha256Hex(glb) !== metadata.glbHash) throw new Error("PARENT_CONFLICT");
  return { recipe: { ...metadata, script: script.toString() }, glb };
}

export class Local3dOps {
  private readonly jobs = new Map<string, Job>();
  private readonly seen = new Map<string, string>();
  private timer?: NodeJS.Timeout;
  private readonly cleanup = new Set<Promise<void>>();
  constructor(private readonly host: StudioHostOpsContext,
    private readonly options: Pick<StudioHostOptions, "probeLocal3dModel" | "onLocal3dProgress">) {
    if (options.probeLocal3dModel) this.trackCleanup(reapOrphans());
  }

  private trackCleanup(task: Promise<void>) {
    this.cleanup.add(task);
    void task.catch(() => {}).finally(() => this.cleanup.delete(task));
  }

  private project(identity: Identity) {
    const ctx = this.host.requireProject();
    this.host.assertMatchingProjectId(ctx, identity.projectId, identity.sessionId);
    this.host.assertNotClosing(ctx);
    return ctx;
  }

  private check(job: Job, signal = job.controller.signal) {
    signal.throwIfAborted();
    const ctx = this.project(job.state);
    const latest = baseline(ctx, job.request, job.inheritedReference);
    if (ctx !== job.ctx || latest.sync.workerEpoch !== job.epoch) throw new Error("SESSION_CHANGED");
    if (latest.policy !== job.policy) throw new Error("POLICY_CHANGED");
    return latest;
  }

  private emit(job: Job, stage: Stage, errorCode?: string) {
    const s = job.state;
    const event: Local3dProgress = { projectId: s.projectId, sessionId: s.sessionId,
      jobId: s.jobId, candidateId: s.candidateId, sequence: ++s.sequence, stage, ...(errorCode ? { errorCode } : {}) };
    Object.assign(s, event);
    this.options.onLocal3dProgress?.(event);
  }

  private async probe(signal?: AbortSignal) {
    return this.host.blenderExecutor?.probeCapabilities({ verifySandbox: true, ...(signal ? { signal } : {}) })
      .catch(() => undefined);
  }

  checkReference(req: Identity & Pick<Local3dWorkerStart, "slotContext">) {
    baseline(this.project(req), req, true);
    return true;
  }

  async capabilities(identity?: Identity) {
    if (identity) this.project(identity);
    const [report, model] = await Promise.all([this.probe(),
      this.options.probeLocal3dModel?.().catch(() => undefined)]);
    let blocked = false;
    if (identity) {
      const ctx = this.project(identity);
      try { baseline(ctx, {}); } catch { blocked = true; }
    }
    return local3dCapabilities(report, this.host.codingSessionFactory && model || unavailable, blocked);
  }

  start(request: Local3dWorkerStart): StartLocal3dResult {
    const ctx = this.project(request);
    const fingerprint = sha256Hex(canonicalJson(request));
    const existing = this.seen.get(request.idempotencyKey);
    if (existing) {
      const previous = this.jobs.get(existing);
      if (!previous) throw new Error("CANDIDATE_EXPIRED");
      if (previous.fingerprint !== fingerprint) throw new Error("IDEMPOTENCY_CONFLICT");
      return previous.result;
    }
    const { policy, sync, sourceRev } = baseline(ctx, request);
    this.sweep();
    if (active.size >= 2) throw new Error("LOCAL_3D_BUSY");
    const parent = request.parentCandidateId ? this.get({ ...request, candidateId: request.parentCandidateId }) : undefined;
    if (parent && (!parent.recipe || parent.state.stage !== "preview_ready" || parent.state.category !== request.category)) {
      throw new Error("INVALID_PARENT");
    }
    const preceding = [...active].at(-1);
    const result = { candidateId: randomUUID(), jobId: randomUUID(), queued: Boolean(preceding) };
    const state: Local3dCandidate = {
      ...unavailable, projectId: request.projectId, sessionId: request.sessionId, category: request.category,
      candidateId: result.candidateId, jobId: result.jobId, sequence: 0, stage: preceding ? "queued" : "probing",
      modelCalls: 0, adoptable: false, expectedRevision: sync.previewRev ?? 0, expectedCasVersion: sync.casVersion,
      ...(request.parentCandidateId ? { parentCandidateId: request.parentCandidateId } : {}),
      ...(request.parentAssetRelPath ? { parentAssetRelPath: request.parentAssetRelPath } : {}),
    };
    const job: Job = { ctx, state, request: structuredClone(request), fingerprint, result, sourceRev, policy,
      epoch: sync.workerEpoch, controller: new AbortController(), expiresAt: Date.now() + jobTimeoutMs,
      touched: Date.now(), refs: 0, bytes: 0,
      settled: Promise.resolve(), ...(parent ? { parent } : {}) };
    if (parent) parent.refs++;
    this.seen.set(request.idempotencyKey, result.candidateId);
    this.jobs.set(result.candidateId, job);
    active.add(job);
    this.emit(job, state.stage);
    let timeout: AbortSignal | undefined;
    const policyWatch = setInterval(() => {
      try { this.check(job); }
      catch { job.controller.abort(); }
    }, 500);
    policyWatch.unref();
    const pin = Promise.resolve().then(() => this.options.probeLocal3dModel?.(state.jobId)).catch(() => undefined);
    job.settled = this.host.trackMaintenanceOp(ctx, async ac => {
      const queueSignal = AbortSignal.any([job.controller.signal, ac.signal]);
      if (preceding) {
        await waitForShared(preceding.settled, queueSignal);
        this.check(job, queueSignal);
        this.emit(job, "probing");
      }
      // Execution deadline starts strictly after dequeue so queued wait never burns execution time.
      job.expiresAt = Date.now() + jobTimeoutMs;
      timeout = AbortSignal.timeout(jobTimeoutMs);
      const signal = AbortSignal.any([queueSignal, timeout]);
      const [report, model] = await waitForShared(Promise.all([this.probe(signal), pin]), signal);
      this.check(job, signal);
      const caps = local3dCapabilities(report, model || unavailable, false);
      if (!caps.eligible || !model || !this.host.codingSessionFactory) throw new Error(caps.reasonCode.toUpperCase());
      if (request.referenceImage && !model.supportsInlineImages) throw new Error("IMAGE_UNSUPPORTED");
      Object.assign(state, model);
      await this.build(job, signal);
      this.check(job, signal);
    }).finally(() => clearInterval(policyWatch)).then(() => this.finish(job, "preview_ready"), async error => {
      // The main process deliberately redacts provider errors. The worker still owns
      // the deadline and can distinguish a slow author from an explicit cancellation.
      const timedOut = Boolean(timeout?.aborted) || error?.name === "TimeoutError";
      const aborted = job.controller.signal.aborted || (!timedOut && error?.name === "AbortError");
      const message = error instanceof Error ? error.message : "";
      const authoring = state.stage === "authoring_script" || state.stage === "repairing";
      const code = timedOut ? (authoring ? "MODEL_TIMEOUT" : "TIMEOUT") :
        /^[A-Z0-9_]{1,80}$/.test(message) ? message : "LOCAL_3D_FAILED";
      await this.finish(job, aborted ? "cancelled" : "failed", aborted ? undefined : code);
    });
    return result;
  }

  private async finish(job: Job, stage: Stage, errorCode?: string) {
    if (job.parent) {
      job.parent.refs--;
      job.parent.touched = Date.now();
      delete job.parent;
    }
    if (stage === "preview_ready" && job.controller.signal.aborted) stage = "cancelled";
    if (stage !== "preview_ready" && job.root) await rm(job.root, { recursive: true, force: true }).catch(() => {});
    if (job.request.referenceImage && "dataBase64" in job.request.referenceImage) job.request.referenceImage.dataBase64 = "";
    active.delete(job);
    job.touched = Date.now();
    job.state.adoptable = stage === "preview_ready" && job.state.stats?.intake.status === "eligible-for-scene-review" &&
      (job.state.category !== "character" || job.state.stats.pose === "t-pose");
    this.emit(job, stage, errorCode);
    this.sweep();
  }

  private sweep() {
    const saved = [...this.jobs.values()].filter(j => terminal(j.state.stage)).sort((a,b) => a.touched-b.touched);
    let count = saved.length, bytes = saved.reduce((n,j) => n+j.bytes, 0);
    for (const j of saved) {
      if (j.adopting || j.refs || (count <= maxRetainedCandidates && bytes <= maxBytes && Date.now()-j.touched < ttl)) continue;
      count--;
      bytes -= j.bytes;
      this.trackCleanup(this.remove(j));
    }
    clearTimeout(this.timer);
    if (this.jobs.size) {
      this.timer = setTimeout(() => this.sweep(), 30_000);
      this.timer.unref();
    }
  }

  private async remove(j: Job) {
    this.jobs.delete(j.result.candidateId);
    if (j.root) await rm(j.root, { recursive: true, force: true });
  }

  private async model(job: Job, root: string, signal: AbortSignal, prompt: string, image?: UserPromptImageAttachment) {
    this.check(job, signal);
    const workspaceDir = path.join(root, "empty"), privateTmpDir = path.join(root, "private");
    await Promise.all([mkdir(workspaceDir, { mode: 0o700 }), mkdir(privateTmpDir, { mode: 0o700 })]);
    const attemptId = randomUUID();
    const session = await this.host.codingSessionFactory!({
      project: job.ctx.project, workspaceDir, turnToken: job.state.jobId, purpose: "local-3d",
    });
    // Share the post-dequeue job deadline across probe, authoring and repairs. A single
    // detailed script can use the unused repair time. Blender retains its own 600s cap.
    this.check(job, signal);
    const abort = () => { void session.cancel(attemptId).catch(() => {}); };
    signal.addEventListener("abort", abort, { once: true });
    try {
      job.state.modelCalls++;
      const result = await session.run({
        attemptId, workspaceDir, privateTmpDir, mode: "text", signal,
        systemPrompt: systemPrompt(job.request, Boolean(job.state.before)), userPrompt: prompt,
        ...(image ? { userAttachments: [image] } : {}),
        command: { kind: "edit", commandId: attemptId, projectId: job.state.projectId, prompt: "Local Blender",
          expectedRevision: 0, expectedCasVersion: 0, workerEpoch: job.epoch,
          createdAt: new Date().toISOString(), expiresAt: new Date(job.expiresAt).toISOString() },
      });
      this.check(job, signal);
      if (result.attemptId !== attemptId || result.disposition !== "settled" || !result.settled ||
          result.cancelled || result.errorMessage || !result.finalText.trim()) throw new Error("MODEL_FAILED");
      if (Buffer.byteLength(result.finalText) > RESPONSE_LIMIT) throw new Error("RESPONSE_LIMIT");
      return result.finalText;
    } finally {
      signal.removeEventListener("abort", abort);
      await session.awaitSettled(attemptId);
    }
  }

  private async build(job: Job, signal: AbortSignal) {
    const req = job.request;
    const root = job.root = await createTempWorkspace("pm-local-3d-" + process.pid + "-");
    this.check(job, signal);
    let parent = job.parent?.recipe;
    if (job.parent) {
      await this.bytes(job.parent);
      job.state.before = job.parent.state.stats!;
    } else if (req.parentAssetRelPath) {
      const prior = await readParent(job.ctx, job.sourceRev, req.parentAssetRelPath, signal);
      parent = prior.recipe;
      if (parent.category !== req.category) throw new Error("INVALID_PARENT");
      job.state.before = await inspectCandidate(prior.glb, req.category, parent.preserveNodes, signal);
    }
    if (parent) {
      job.parentHash = parent.glbHash;
      job.inheritedReference = Boolean(parent.referenceHash);
      this.check(job, signal);
    }
    let image: UserPromptImageAttachment | undefined;
    if (req.referenceImage) {
      this.check(job, signal);
      const ref = req.referenceImage;
      const input = "dataBase64" in ref ? Buffer.from(ref.dataBase64, "base64") :
        job.sourceRev && await (await job.ctx.store.openSourceSnapshot(job.sourceRev)).readFile(ref.workspaceRelPath, 10 * 1024 * 1024);
      if (!input) throw new Error("INVALID_REFERENCE");
      job.snapshotHash = sha256Hex(input);
      image = await prepareLocal3dReference(input);
    }
    const seed = parent?.seed ?? randomInt(1, 2 ** 31);
    const seenErrors = new Set<string>(), seenResponses = new Set<string>();
    const brief = { brief: req.prompt, edit: req.editInstruction, category: req.category,
      ...(parent ? { script: parent.script, scriptHash: parent.scriptHash, params: parent.params, preserveNodes: parent.preserveNodes } : {}) };
    let repair: { prior: string; diagnostic: string } | undefined;
    for (let round = 0; ; round++) {
      this.check(job, signal);
      const dir = path.join(root, String(round));
      await mkdir(dir, { mode: 0o700 });
      let text = "";
      try {
        let output: ModelOutput;
        if (req.paramOverrides && parent) output = override(parent, req.paramOverrides);
        else {
          this.emit(job, round ? "repairing" : "authoring_script");
          text = await this.model(job, dir, signal, JSON.stringify({ ...brief, repair }), image);
          if (seenResponses.has(sha256Hex(text))) throw new Error("REPEATED_OUTPUT");
          seenResponses.add(sha256Hex(text));
          output = parseModel(text, parent);
        }
        const scriptHash = sha256Hex(output.script);
        const work = path.join(dir, "build");
        await mkdir(work, { mode: 0o700 });
        await writeFile(path.join(work, "model.py"), output.script, { flag: "wx", mode: 0o600 });
        const maxTriangles = triangles(req.category);
        const order = BlenderAssetJobOrderSchema.parse({
          jobId: job.state.jobId, slotId: "local-model", seed, mode: "sandboxed-script", originMode: "strict-original",
          scriptSourceSha256: scriptHash, preserveNodes: output.preserveNodes, wallClockLimitSec: blenderTaskTimeoutSec,
          recipeParams: Object.fromEntries(Object.entries(output.params).map(([key, p]) => [key,p.value])),
          lodTargets: { lod0MaxTris: maxTriangles }, maxOutputBytes: DEFAULT_BLENDER_MAX_OUTPUT_BYTES,
        });
        const blenderTimeout = AbortSignal.timeout(blenderTaskTimeoutMs);
        const timed = AbortSignal.any([signal, blenderTimeout]);
        this.check(job, timed);
        const receipt = await this.host.blenderExecutor!.runAssetJob(order, {
          workspaceDir: work, outputRelDir: "assets/preview", scriptPath: "model.py", previewScope: true,
          signal: timed, onProgress: stage => {
            if (!timed.aborted && (stage === "running_blender" || stage === "baking_pbr" || stage === "optimizing_lods")) {
              this.emit(job, stage);
            }
          },
        });
        if (blenderTimeout.aborted && !signal.aborted) throw new Error("BLENDER_TIMEOUT");
        this.check(job, timed);
        checkReceipt(receipt);
        const lod = receipt.lodEntries.find(item => item.lodTier === "near-0-30m");
        if (!lod || !lod.glbRelPath.startsWith("assets/preview/")) throw new Error("INVALID_LOD");
        const bytes = await createRestrictedWorkspaceOps(work).readBytes(lod.glbRelPath, { maxFileBytes: GLB_LIMIT });
        if (sha256Hex(bytes) !== lod.glbSha256Hex) throw new Error("GLB_HASH_MISMATCH");
        this.emit(job, "inspecting_mesh");
        const stats = await inspectCandidate(bytes, req.category, output.preserveNodes, signal);
        if (stats.sha256 === parent?.glbHash) throw new Error("UNCHANGED_OUTPUT");
        const referenceHash = job.snapshotHash ?? parent?.referenceHash;
        const metadata = savedRecipe.parse({
          version: 1, category: req.category, seed, maxTriangles, scriptHash, glbHash: stats.sha256,
          parentHash: parent?.glbHash, referenceHash, origin: referenceHash ? "user-reference" : "strict-original",
          blenderVersion: receipt.blenderVersion ?? "unknown", optimizerVersion: receipt.optimizerVersion,
          params: output.params, preserveNodes: output.preserveNodes,
        });
        await writeFile(path.join(root, "candidate.glb"), bytes, { flag: "wx", mode: 0o600 });
        job.recipe = { ...metadata, script: output.script };
        job.bytes = bytes.length + Buffer.byteLength(JSON.stringify(job.recipe));
        job.state.params = metadata.params;
        job.state.stats = stats;
        return;
      } catch (error) {
        this.check(job, signal);
        if (!(error instanceof Repairable) || Boolean(req.paramOverrides && parent) || round >= 2 || seenErrors.has(error.message)) throw error;
        seenErrors.add(error.message);
        repair = { prior: text, diagnostic: error.message };
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  }

  private get(req: DiscardLocal3dRequest) {
    const ctx = this.project(req);
    const job = this.jobs.get(req.candidateId);
    if (!job || job.ctx !== ctx || (terminal(job.state.stage) && Date.now()-job.touched >= ttl && !job.refs)) {
      throw new Error("CANDIDATE_EXPIRED");
    }
    job.touched = Date.now();
    return job;
  }

  private async bytes(job: Job) {
    if (!job.recipe || !job.root || job.state.stage !== "preview_ready") throw new Error("NOT_READY");
    const bytes = await createRestrictedWorkspaceOps(job.root).readBytes("candidate.glb", { maxFileBytes: GLB_LIMIT });
    if (sha256Hex(bytes) !== job.recipe.glbHash || job.recipe.glbHash !== job.state.stats?.sha256 ||
        sha256Hex(job.recipe.script) !== job.recipe.scriptHash) throw new Error("CANDIDATE_HASH_MISMATCH");
    return bytes;
  }

  async read(req: ReadLocal3dRequest): Promise<Local3dCandidate> {
    const j = this.get(req);
    if (!req.includeGlb || j.state.stage !== "preview_ready") return structuredClone(j.state);
    j.refs++;
    try {
      return await this.host.trackMaintenanceOp(j.ctx, async ac => {
        this.check(j, ac.signal);
        const bytes = await this.bytes(j);
        this.check(j, ac.signal);
        j.previewed = true;
        return { ...structuredClone(j.state), glbBase64: bytes.toString("base64") };
      });
    } finally { j.refs--; }
  }

  async cancel(req: CancelLocal3dRequest) {
    const ctx = this.project(req);
    const job = [...this.jobs.values()].find(j => j.state.jobId === req.jobId && j.ctx === ctx);
    if (!job) throw new Error("UNKNOWN_JOB");
    if (!terminal(job.state.stage)) job.controller.abort();
    await job.settled;
  }

  async discard(req: DiscardLocal3dRequest) {
    const j = this.get(req);
    if (j.refs || j.adopting || !terminal(j.state.stage)) throw new Error("CANDIDATE_BUSY");
    await this.remove(j);
  }

  async adopt(req: AdoptLocal3dRequest): Promise<AdoptLocal3dResult> {
    const j = this.get(req);
    const { ctx, state, recipe } = j;
    const { sync, sourceRev } = this.check(j);
    if (!j.previewed || !recipe || state.category !== req.category || !state.adoptable) {
      throw new Error("PREVIEW_NOT_ADOPTABLE");
    }
    if (j.adopted) return j.adopted;
    if (j.adopting || ctx.activeCreationJob || ctx.backgroundReview || sync.activeAttemptId || sync.pendingSyncSourceRev ||
        sync.syncedCasVersion !== sync.casVersion) throw new Error("PROJECT_BUSY");
    const stale = state.expectedRevision !== req.expectedRevision || state.expectedCasVersion !== req.expectedCasVersion;
    if ((sync.previewRev ?? 0) !== req.expectedRevision || sync.casVersion !== req.expectedCasVersion ||
        (stale && (!j.conflicted || !req.saveAsNew || j.request.slotContext))) {
      j.conflicted = true;
      throw new Error("LOCAL_3D_CAS_CONFLICT");
    }
    const asset = "local-" + state.candidateId.replaceAll("-", "");
    const files = paths(asset);
    const { script, ...metadata } = recipe;
    const json = JSON.stringify(metadata);
    j.adopting = true;
    try {
      const result = await runVerifiedAssetWriteOp(this.host, {
        projectId: req.projectId, projectSessionId: req.sessionId, expectedRevision: req.expectedRevision,
        expectedCasVersion: req.expectedCasVersion, turnToken: "local-3d-write-" + req.writeToken,
      }, "Save Local Blender model " + files.glb, async (workspace, signal) => {
        this.check(j, signal);
        if (j.request.parentAssetRelPath) {
          const prior = await readParent(ctx, sourceRev, j.request.parentAssetRelPath, signal);
          if (prior.recipe.glbHash !== j.parentHash) throw new Error("PARENT_CONFLICT");
        }
        const ref = j.request.referenceImage;
        if (ref && "workspaceRelPath" in ref) {
          const bytes = sourceRev && await (await ctx.store.openSourceSnapshot(sourceRev)).readFile(ref.workspaceRelPath, 10*1024*1024);
          if (!bytes || sha256Hex(bytes) !== j.snapshotHash) throw new Error("REFERENCE_CONFLICT");
        }
        const bytes = await this.bytes(j);
        this.check(j, signal);
        const ops = createRestrictedWorkspaceOps(workspace, { maxFileBytes: GLB_LIMIT });
        const exclusive = { maxFileBytes: GLB_LIMIT, expectedBaseHash: null, claimCreation: true, signal };
        await ops.writeBytes(files.py, Buffer.from(script), exclusive);
        await ops.writeBytes(files.json, Buffer.from(json), exclusive);
        await ops.writeBytes(files.glb, bytes, exclusive);
        return files.glb;
      }, (_, artifact, candidateSource) => {
        this.check(j);
        const source = openSourceSnapshotForCommit(ctx.store.storeRoot, candidateSource);
        if (source.readFile(files.py) !== script || source.readFile(files.json) !== json ||
            source.files.find(file => file.path === files.glb)?.sha256Hex !== recipe.glbHash ||
            artifact.manifest.files.some(file => isOfflineArtSourcePath(file.path)) ||
            artifact.manifest.files.find(file => file.path === files.glb)?.sha256Hex !== recipe.glbHash) {
          throw new Error("LOCAL_3D_BUILD_MISMATCH");
        }
      }, commandId(asset) + "-r" + req.writeToken);
      if (!result.committed) return { committed: false, workspaceSyncPending: false };
      return j.adopted = { committed: true, workspaceSyncPending: Boolean(result.workspaceSyncPending),
        ...(result.revision ? { revision: result.revision.revision } : {}), assetRelPath: files.glb, sha256: recipe.glbHash };
    } finally { j.adopting = false; }
  }

  async close() {
    const jobs = [...this.jobs.values()];
    for (const j of jobs) if (!terminal(j.state.stage)) j.controller.abort();
    await Promise.allSettled(jobs.map(j => j.settled));
    clearTimeout(this.timer);
    this.seen.clear();
    await Promise.allSettled([...jobs.map(j => this.remove(j)), ...this.cleanup]);
  }
}

import {
  Local3dFailureDetailSchema,
  Local3dModelError, Local3dModelFailureSchema,
  Local3dProgressSchema,
  type Local3dFailureStage,
  type Local3dProgress,
  type CancelLocal3dRequest,
  reviewFailure,
} from "@pressmake/protocol";
import { mkdir, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import {
  MessageChannelMain,
  app,
  utilityProcess,
  type MessagePortMain,
  type UtilityProcess,
} from "electron";
import { pruneOrphanedExternalStaging, type PlaytestExecutor } from "@pressmake/core";
import type { Phaser2DEngineOptions } from "@pressmake/engine-phaser-2d";
import type { PlaySessionBackend } from "@pressmake/playtest/kernel";
import {
  buildMinimalChildEnv,
  type SequencedStudioEvent,
  type SharedBrowserVerificationTransport,
  type StudioEnginesOptions,
} from "@pressmake/studio-host/main";
import type {
  MainToWorkerMessage,
  MainToWorkerRpcRequest,
  PlaySessionOperation,
  WorkerToMainMessage,
} from "../shared/ipc-contract.js";
import type { DesktopAiRuntime } from "./ai-runtime.js";
import {
  buildLocal3dLastFailureRecord,
  mapLocal3dProgressStageToFailureStage,
  writeLocal3dLastFailureAtomic,
} from "./diagnostics.js";

function isSubpath(parent: string, child: string, caseInsensitive: boolean): boolean {
  const norm = (p: string) => {
    const cleaned = p.replace(/[\\/]+$/, "");
    return caseInsensitive ? cleaned.toLowerCase() : cleaned;
  };
  const p = norm(parent);
  const c = norm(child);
  if (!p || !c) return false;
  return c === p || c.startsWith(`${p}/`) || c.startsWith(`${p}\\`);
}

/**
 * Resolves the external candidate-staging root outside OS user-config directories
 * (`~/Library/Application Support`, `AppData\Roaming`, `~/.config`) which agent terminal
 * sandboxes (such as Antigravity CLI `--sandbox`) block shell writes to by default.
 * Preserves `path.join(userDataDir, "candidate-staging")` for custom/isolated test dirs.
 */
export async function resolveExternalStagingBaseDir(
  userDataDir: string,
  opts?: {
    platform?: NodeJS.Platform;
    homeDir?: string;
    tmpDir?: string;
    env?: NodeJS.ProcessEnv;
  },
): Promise<string> {
  const platform = opts?.platform ?? process.platform;
  const homeDir = opts?.homeDir ?? os.homedir();
  const env = opts?.env ?? process.env;
  const pathMod = platform === "win32" ? path.win32 : path.posix;

  if (platform === "darwin") {
    const appSupportDir = pathMod.join(homeDir, "Library", "Application Support");
    if (isSubpath(appSupportDir, userDataDir, true)) {
      const rawTmp = opts?.tmpDir ?? os.tmpdir();
      const realTmp = opts?.tmpDir ? rawTmp : await realpath(rawTmp).catch(() => rawTmp);
      if (realTmp.startsWith("/private/var/folders/") || realTmp.startsWith("/var/folders/")) {
        return pathMod.join(realTmp, "pressmake-staging");
      }
      return pathMod.join(homeDir, ".pressmake-runtime", "candidate-staging");
    }
    return pathMod.join(userDataDir, "candidate-staging");
  }

  if (platform === "win32") {
    const roamingDir = env.APPDATA || pathMod.join(homeDir, "AppData", "Roaming");
    if (isSubpath(roamingDir, userDataDir, true)) {
      const localAppData = env.LOCALAPPDATA?.trim();
      return localAppData
        ? pathMod.join(localAppData, "PressMake", "candidate-staging")
        : pathMod.join(homeDir, ".pressmake-runtime", "candidate-staging");
    }
    return pathMod.join(userDataDir, "candidate-staging");
  }

  const xdgConfig = env.XDG_CONFIG_HOME?.trim() || pathMod.join(homeDir, ".config");
  if (isSubpath(xdgConfig, userDataDir, false)) {
    const xdgCache = env.XDG_CACHE_HOME?.trim() || pathMod.join(homeDir, ".cache");
    return pathMod.join(xdgCache, "pressmake", "candidate-staging");
  }
  return pathMod.join(userDataDir, "candidate-staging");
}

export const DEFAULT_WORKER_RPC_TIMEOUT_MS = 120_000;
export const ENSURE_V1_BOOTSTRAPPED_RPC_TIMEOUT_MS = 360_000;
const WORKER_FAILURE_WINDOW_MS = 30_000;
const WORKER_FAILURE_LIMIT = 3;

/**
 * Main-process supervisor for the trusted Press Make Studio UtilityProcess:
 * - Spawns the worker with `buildMinimalChildEnv()` so NO API keys, `NODE_OPTIONS`,
 *   `ESBUILD_BINARY_PATH`, or proxy env vars ever leak into build/ledger child processes!
 * - Communicates exclusively over a dedicated `MessageChannelMain`
 * - Bridges `run_playtest` / `cancel_playtest` AND `run_agent_turn` / `run_image_gen`
 *   so secrets (`safeStorage`) & external CLI processes stay strictly in Main!
 */
export class StudioWorkerBridge {
  private child: UtilityProcess | null = null;
  private port: MessagePortMain | null = null;
  private workerGeneration = 0;
  private startup: Promise<{ pid: number }> | undefined;
  private shutdown?: Promise<void>;
  private failureTimes: number[] = [];
  private readonly exitListeners = new Set<() => void>();
  private readonly activeReviews = new Map<string, AbortController>();
  private readonly activePlaySessionOperations = new Map<string, AbortController>();
  private playSessions?: PlaySessionBackend;
  private readonly pendingRpc = new Map<
    string,
    { resolve: (value: unknown) => void; reject: (err: Error) => void }
  >();
  private readonly activePlaytests = new Map<
    string,
    { ac: AbortController; turnToken?: string }
  >();
  private readonly activeSharedVerifications = new Map<
    string,
    { ac: AbortController; turnToken?: string }
  >();
  private readonly agentSettlements = new Set<Promise<void>>();
  private readonly activeAgentRuns = new Map<
    string,
    { ac: AbortController; turnToken?: string; local3d?: boolean }
  >();
  private readonly activeImageRuns = new Map<
    string,
    { ac: AbortController; turnToken?: string }
  >();
  private readonly activeTtsRuns = new Map<
    string,
    { ac: AbortController; turnToken?: string }
  >();
  private readonly activeEnhanceRuns = new Map<
    string,
    { rpcId: string; requestId?: string; cancel: () => void }
  >();
  private readonly local3dJobs = new Map<string, Local3dProgress>();
  private readonly local3dListeners = new Set<(progress: Local3dProgress) => void>();
  private local3dFailureWriteChain: Promise<void> = Promise.resolve();

  onLocal3dProgress(fn: (event: Local3dProgress) => void) {
    this.local3dListeners.add(fn);
    return () => this.local3dListeners.delete(fn);
  }

  private persistLocal3dFailure(progress: Local3dProgress, fallbackStage?: Local3dFailureStage): void {
    let userDataDir = "";
    try {
      userDataDir = app.getPath("userData");
    } catch {
      return;
    }
    if (!userDataDir) return;
    const appVersion = typeof app.getVersion === "function" ? app.getVersion() : undefined;
    const record = buildLocal3dLastFailureRecord(progress, {
      ...(appVersion ? { appVersion } : {}),
      ...(fallbackStage ? { fallbackStage } : {}),
    });
    const next = this.local3dFailureWriteChain
      .catch(() => {})
      .then(() => writeLocal3dLastFailureAtomic(userDataDir, record))
      .then(() => undefined, () => undefined);
    this.local3dFailureWriteChain = next;
  }

  async flushLocal3dDiagnostics(): Promise<void> {
    await this.local3dFailureWriteChain.catch(() => {});
  }

  private cancelLocal3d({ jobId, projectId, sessionId }: CancelLocal3dRequest) {
    for (const run of this.activeAgentRuns.values()) if (run.local3d && run.turnToken === jobId) run.ac.abort();
    return this.callRunning("cancelLocal3d", { jobId, projectId, sessionId }, 0);
  }

  async cancelLocal3dJobs() {
    await Promise.allSettled([...this.local3dJobs.values()].map(job => this.cancelLocal3d(job)));
  }

  private readonly eventListeners = new Set<(ev: SequencedStudioEvent) => void>();

  constructor(
    private readonly opts: {
      workerEntryPath: string;
      driveHelperPath?: string;
      studioSkillsDir?: string;
      mediaJobsDbPath?: string;
      libraryRoots?: readonly string[];
      engineOptions: Phaser2DEngineOptions;
      enginesOptions?: StudioEnginesOptions;
      playtest: PlaytestExecutor;
      sharedVerificationTransport?: SharedBrowserVerificationTransport;
      createPlaySessionManager?: (onClosed: (sessionId: string) => void) => PlaySessionBackend;
      aiRuntime?: DesktopAiRuntime;
    },
  ) {}

  cancelEnhancePrompt(requestId?: string): { cancelled: number } {
    let cancelled = 0;
    const targetId = requestId?.trim() || undefined;
    for (const [rpcId, entry] of [...this.activeEnhanceRuns.entries()]) {
      if (!targetId || entry.requestId === targetId || rpcId === targetId) {
        this.activeEnhanceRuns.delete(rpcId);
        entry.cancel();
        cancelled += 1;
      }
    }
    return { cancelled };
  }

  onEvent(listener: (ev: SequencedStudioEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  getGeneration(): number {
    return this.workerGeneration;
  }

  isRunning(): boolean {
    return !!this.child && !!this.port && !this.startup && !this.shutdown;
  }

  onUnexpectedExit(listener: () => void): () => void {
    this.exitListeners.add(listener);
    return () => this.exitListeners.delete(listener);
  }

  start(): Promise<{ pid: number }> {
    if (this.shutdown) return Promise.reject(new Error("Studio UtilityProcess is stopping"));
    if (this.startup) return this.startup;
    if (this.child && this.port) return Promise.resolve({ pid: this.child.pid ?? 0 });

    // Expire failures on demand. A healthy worker needs no reset timer or background retry.
    const now = performance.now();
    this.failureTimes = this.failureTimes.filter(time => now - time < WORKER_FAILURE_WINDOW_MS);
    if (this.failureTimes.length >= WORKER_FAILURE_LIMIT) {
      const retryAfterMs = Math.ceil(this.failureTimes[0]! + WORKER_FAILURE_WINDOW_MS - now);
      return Promise.reject(Object.assign(
        new Error(`Studio UtilityProcess repeatedly failed. Retry in ${Math.ceil(retryAfterMs / 1000)}s.`),
        { code: "STUDIO_WORKER_RESTART_LIMIT", retryAfterMs },
      ));
    }
    this.startup = this.startWorker().catch((error: unknown) => {
      if (!this.shutdown) this.failureTimes.push(performance.now());
      throw error;
    }).finally(() => { this.startup = undefined; });
    return this.startup;
  }

  private async startWorker(): Promise<{ pid: number }> {
    const userDataDir = app.getPath("userData");
    const workerTempDir = path.join(userDataDir, "worker-tmp");
    const externalStagingBaseDir = await resolveExternalStagingBaseDir(userDataDir);
    const mediaJobsDbPath = this.opts.mediaJobsDbPath?.trim()
      ? path.resolve(this.opts.mediaJobsDbPath.trim())
      : path.join(userDataDir, "media-jobs.sqlite");
    await mkdir(workerTempDir, { recursive: true });
    await mkdir(externalStagingBaseDir, { recursive: true, mode: 0o700 });
    await pruneOrphanedExternalStaging(externalStagingBaseDir);
    const legacyStagingDir = path.join(userDataDir, "candidate-staging");
    if (legacyStagingDir !== externalStagingBaseDir) {
      await pruneOrphanedExternalStaging(legacyStagingDir).catch(() => {});
    }
    if (this.shutdown) throw new Error("Studio UtilityProcess is stopping");

    const minimalEnv = buildMinimalChildEnv({
      controlledTempDir: workerTempDir,
    });
    // Match the store's bounded I/O queue on macOS. Hashing and durable
    // writes otherwise share the default four libuv threads on this worker.
    if (process.platform === "darwin") minimalEnv.UV_THREADPOOL_SIZE = "8";

    const child = utilityProcess.fork(this.opts.workerEntryPath, [], {
      env: minimalEnv,
      serviceName: "PressMakeStudioHost",
      execArgv: [],
      stdio: "pipe",
    });
    // Always drain UtilityProcess pipes so child binaries (`esbuild.exe`, etc.) on Windows
    // GUI-subsystem builds can NEVER deadlock waiting on an unread OS stdio pipe buffer!
    child.stdout?.on("data", (chunk: Buffer) => {
      if (process.env.PRESSMAKE_SMOKE_TEST === "1") {
        process.stdout.write(chunk);
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (process.env.PRESSMAKE_SMOKE_TEST === "1") {
        process.stderr.write(chunk);
      }
    });

    const channel = new MessageChannelMain();
    const mainPort = channel.port1;
    const workerPort = channel.port2;

    this.child = child;
    this.port = mainPort;
    this.workerGeneration += 1;
    let ready = false;
    let playSessions: PlaySessionBackend | undefined;
    const readyPromise = new Promise<{ pid: number }>((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error("Studio UtilityProcess failed to report ready within 15s"));
      }, 15_000);

      child.once("exit", (code) => {
        clearTimeout(timeout);
        const exitErr = this.shutdown
          ? new Error("Studio UtilityProcess stopped")
          : new Error(`Studio UtilityProcess exited unexpectedly (code=${code})`);
        reject(exitErr);
        mainPort.close();
        if (this.port !== mainPort) return;
        this.child = null;
        this.port = null;
        // Failed starts are counted by start() instead.
        if (ready && !this.shutdown) this.failureTimes.push(performance.now());
        for (const [, p] of this.pendingRpc) p.reject(exitErr);
        this.pendingRpc.clear();
        for (const [, entry] of this.activePlaytests) entry.ac.abort();
        this.activePlaytests.clear();
        for (const [, entry] of this.activeSharedVerifications) entry.ac.abort();
        this.activeSharedVerifications.clear();
        for (const ac of this.activeReviews.values()) ac.abort();
        this.activeReviews.clear();
        for (const ac of this.activePlaySessionOperations.values()) ac.abort();
        this.activePlaySessionOperations.clear();
        void playSessions?.closeAll().catch(() => {});
        delete this.playSessions;
        for (const [, entry] of this.activeAgentRuns) entry.ac.abort();
        this.activeAgentRuns.clear();
        for (const [, entry] of this.activeImageRuns) entry.ac.abort();
        this.activeImageRuns.clear();
        for (const [, entry] of this.activeTtsRuns) entry.ac.abort();
        this.activeTtsRuns.clear();
        this.activeEnhanceRuns.clear();
        // The start RPC can already have resolved. Its rejection cannot notify
        // the workshop about a worker lost midway through an isolated build.
        for (const job of this.local3dJobs.values()) {
          this.opts.aiRuntime?.releaseTurnPin(job.jobId);
          const failureStage = mapLocal3dProgressStageToFailureStage(job.stage);
          const failedEvent: Local3dProgress = {
            ...job,
            sequence: job.sequence + 1,
            stage: "failed",
            errorCode: "LOCAL_3D_CONNECTION_LOST",
            failureDetail: Local3dFailureDetailSchema.parse({
              diagnosticId: `l3d_${randomBytes(4).toString("hex")}`,
              stage: failureStage,
              reasonCode: "LOCAL_3D_CONNECTION_LOST",
            }),
          };
          this.persistLocal3dFailure(failedEvent, failureStage);
          for (const fn of this.local3dListeners) {
            try { fn(failedEvent); } catch { /* Continue disconnecting the other jobs. */ }
          }
        }
        this.local3dJobs.clear();
        if (!this.shutdown) {
          for (const listener of this.exitListeners) {
            try { listener(); } catch { /* Isolate subscriber failures. */ }
          }
        }
      });

      playSessions = this.opts.createPlaySessionManager?.((sessionId) => {
        if (this.port === mainPort) this.safePost({ type: "play_session_closed", sessionId });
      });
      if (playSessions) this.playSessions = playSessions;

      // Replies belong to the port that issued the operation. A replacement
      // UtilityProcess must never receive the previous worker's output.
      const respondToOwner = (message: MainToWorkerMessage) => {
        if (this.port === mainPort) this.safePost(message);
      };
      const releaseRun = (runs: Map<string, { ac: AbortController }>, id: string, controller: AbortController) => {
        if (this.port === mainPort && runs.get(id)?.ac === controller) runs.delete(id);
      };
      mainPort.on("message", (event) => {
        if (this.port !== mainPort) return;
        const msg = event.data as WorkerToMainMessage;
        if (!msg || typeof msg !== "object") return;

        if (msg.type === "worker_ready") {
          clearTimeout(timeout);
          ready = true;
          resolve({ pid: msg.pid });
          return;
        }

        if (msg.type === "probe_local_3d_model") {
          const finish = (model?: import("@pressmake/protocol").Local3dModel) => {
            if (this.port === mainPort && msg.jobId && !this.local3dJobs.has(msg.jobId)) this.opts.aiRuntime?.releaseTurnPin(msg.jobId);
            respondToOwner({ type: "local_3d_model", requestId: msg.requestId, ...(model ? { model } : {}) });
          };
          if (!this.opts.aiRuntime || (msg.jobId && !this.local3dJobs.has(msg.jobId))) finish();
          else {
            const probe = this.opts.aiRuntime.probeLocal3dModel(msg.jobId).then(finish, () => finish());
            this.agentSettlements.add(probe);
            void probe.finally(() => this.agentSettlements.delete(probe));
          }
          return;
        }
        if (msg.type === "local_3d_progress") {
          const parsed = Local3dProgressSchema.safeParse(msg.progress);
          if (!parsed.success) return;
          const { jobId, stage } = parsed.data;
          const prev = this.local3dJobs.get(jobId);
          if (["failed", "cancelled", "preview_ready"].includes(stage)) {
            this.local3dJobs.delete(jobId);
            this.opts.aiRuntime?.releaseTurnPin(jobId);
            if (stage === "failed") {
              this.persistLocal3dFailure(
                parsed.data,
                prev ? mapLocal3dProgressStageToFailureStage(prev.stage) : undefined,
              );
            }
          } else this.local3dJobs.set(jobId, parsed.data);
          for (const fn of this.local3dListeners) fn(parsed.data);
          return;
        }
        if (msg.type === "studio_event") {
          // Resumed turns have no long-lived submitAgentTurn RPC to release the pin.
          if (msg.payload.turnToken?.startsWith("resume-") &&
              ["turn_committed", "turn_cancelled", "turn_failed", "turn_settled"].includes(msg.payload.event.type)) {
            this.opts.aiRuntime?.releaseTurnPin(msg.payload.turnToken);
          }
          for (const fn of this.eventListeners) {
            try {
              fn(msg.payload);
            } catch {
              // isolate subscriber failure
            }
          }
          return;
        }

        if (msg.type === "rpc_response") {
          const pending = this.pendingRpc.get(msg.id);
          if (!pending) return;
          this.pendingRpc.delete(msg.id);
          if (msg.ok) {
            pending.resolve(msg.result);
          } else {
            const err = new Error(msg.error?.message ?? "Worker RPC failed");
            err.name = msg.error?.name ?? "Error";
            if (msg.error?.code) {
              (err as { code?: string }).code = msg.error.code;
            }
            pending.reject(err);
          }
          return;
        }

        if (msg.type === "run_playtest" || msg.type === "probe_boot") {
          const ac = new AbortController();
          this.activePlaytests.set(msg.runId, {
            ac,
            ...(msg.turnToken ? { turnToken: msg.turnToken } : {}),
          });
          void (async () => {
            const args = { ...msg.params, signal: ac.signal };
            if (msg.type === "probe_boot") {
              if (!this.opts.playtest.probeBoot) throw new Error("Boot runner unavailable");
              const observation = await this.opts.playtest.probeBoot(args);
              respondToOwner({ type: "boot_result", runId: msg.runId, observation });
            } else {
              const evidence = await this.opts.playtest.run(args);
              respondToOwner({ type: "playtest_result", runId: msg.runId, ok: true, evidence });
            }
            releaseRun(this.activePlaytests, msg.runId, ac);
          })()
            .catch((err) => {
              releaseRun(this.activePlaytests, msg.runId, ac);
              const e = err instanceof Error ? err : new Error(String(err));
              respondToOwner({
                type: "playtest_error",
                runId: msg.runId,
                ok: false,
                name: e.name,
                message: e.message,
              });
            });
          return;
        }

        if (msg.type === "cancel_playtest") {
          const entry = this.activePlaytests.get(msg.runId);
          if (entry) {
            entry.ac.abort();
          }
          return;
        }

        if (msg.type === "run_shared_verification_env" || msg.type === "run_shared_verification") {
          const transport = this.opts.sharedVerificationTransport;
          if (!transport) {
            respondToOwner({
              type: "shared_verification_error",
              runId: msg.runId,
              ok: false,
              name: "Error",
              message: "Shared browser verification transport is unavailable",
            });
            return;
          }
          const ac = new AbortController();
          const entry = {
            ac,
            ...(msg.type === "run_shared_verification" && msg.turnToken ? { turnToken: msg.turnToken } : {}),
          };
          this.activeSharedVerifications.set(msg.runId, entry);
          const respond = (result: MainToWorkerMessage) => {
            if (this.port === mainPort && this.activeSharedVerifications.get(msg.runId) === entry) {
              this.activeSharedVerifications.delete(msg.runId);
              respondToOwner(result);
            }
          };
          void Promise.resolve().then(async () => {
            ac.signal.throwIfAborted();
            if (msg.type === "run_shared_verification_env") {
              const profile = await transport.resolveEnvironmentProfile(msg.params, ac.signal);
              ac.signal.throwIfAborted();
              respond({ type: "shared_verification_env_result", runId: msg.runId, ok: true, profile });
            } else {
              const observations = await transport.runMilestones(msg.request, ac.signal);
              ac.signal.throwIfAborted();
              respond({ type: "shared_verification_result", runId: msg.runId, ok: true, observations });
            }
          }).catch((err) => {
            const e = err instanceof Error ? err : new Error(String(err));
            respond({ type: "shared_verification_error", runId: msg.runId, ok: false, name: e.name, message: e.message });
          });
          return;
        }

        if (msg.type === "cancel_shared_verification") {
          this.activeSharedVerifications.get(msg.runId)?.ac.abort();
          return;
        }

        if (msg.type === "run_play_session") {
          const ac = new AbortController();
          this.activePlaySessionOperations.set(msg.runId, ac);
          void this.runPlaySessionOperation(playSessions, msg.operation, ac.signal)
            .then((result) => {
              respondToOwner({ type: "play_session_result", runId: msg.runId, result });
            }, (err: unknown) => {
              if (this.port !== mainPort) return;
              const e = err instanceof Error ? err : new Error(String(err));
              respondToOwner({ type: "play_session_error", runId: msg.runId, name: e.name, message: e.message });
            })
            .finally(() => {
              if (this.activePlaySessionOperations.get(msg.runId) === ac) this.activePlaySessionOperations.delete(msg.runId);
            });
          return;
        }
        if (msg.type === "cancel_play_session") {
          this.activePlaySessionOperations.get(msg.runId)?.abort();
          return;
        }

        if (msg.type === "cancel_visual_review") {
          const active = this.activeReviews.get(msg.requestId);
          this.activeReviews.delete(msg.requestId);
          active?.abort();
          return;
        }
        if (msg.type === "run_visual_review") {
          const { requestId } = msg;
          if (this.activeReviews.has(requestId)) return;
          const ac = new AbortController();
          this.activeReviews.set(requestId, ac);
          const started = Date.now();
          let heartbeatCooldown: NodeJS.Timeout | undefined;
          const clearCooldown = () => {
            if (heartbeatCooldown) {
              clearTimeout(heartbeatCooldown);
              heartbeatCooldown = undefined;
            }
          };
          ac.signal.addEventListener("abort", clearCooldown, { once: true });
          const sendHeartbeat = () => {
            if (this.port !== mainPort || this.activeReviews.get(requestId) !== ac || ac.signal.aborted || heartbeatCooldown) return;
            respondToOwner({ type: "visual_review_heartbeat", requestId });
            heartbeatCooldown = setTimeout(() => { heartbeatCooldown = undefined; }, 1_000);
            heartbeatCooldown.unref?.();
          };
          const finish = (
            response?: { modelId: string; text: string; usage?: import("../shared/ipc-contract.js").VisualReviewUsage },
            error?: unknown,
          ) => {
            clearCooldown();
            ac.signal.removeEventListener("abort", clearCooldown);
            if (this.port !== mainPort || this.activeReviews.get(requestId) !== ac) return;
            this.activeReviews.delete(requestId);
            const usage = response?.usage ??
              (error && typeof error === "object"
                ? (error as { reviewUsage?: import("../shared/ipc-contract.js").VisualReviewUsage }).reviewUsage
                : undefined);
            respondToOwner({ type: "visual_review_result", requestId,
              ...(response && !ac.signal.aborted ? { response } : {
                diagnostic: reviewFailure(error, ac.signal.aborted ? "cancelled" : "bridge", started).diagnostic,
                ...(usage ? { usage } : {}),
              }) });
          };
          if (!this.opts.aiRuntime) finish();
          else void this.opts.aiRuntime.runVisualReview(msg, ac.signal, sendHeartbeat).then(finish, error => finish(undefined, error));
          return;
        }
        if (msg.type === "run_agent_turn") {
          if (!this.opts.aiRuntime) {
            respondToOwner({
              type: "agent_error",
              runId: msg.runId,
              ok: false,
              name: "Error",
              ...(msg.params.purpose === "local-3d"
                ? { message: "LOCAL_3D_MODEL_FAILED", modelFailure: { modelSubreason: "provider_error" as const } }
                : { message: "Main AI runtime is not configured" }),
            });
            return;
          }
          const ac = new AbortController();
          this.activeAgentRuns.set(msg.runId, {
            ac, local3d: msg.params.purpose === "local-3d",
            ...(msg.turnToken ? { turnToken: msg.turnToken } : {}),
          });
          const incomingStageRouting = msg.params.stageRouting ?? msg.params.request.stageRouting;
          const settlement = this.opts.aiRuntime
            .runAgentTurn(
              { ...msg.params, ...(msg.turnToken ? { turnToken: msg.turnToken } : {}) },
              (ev) => {
                if (!ac.signal.aborted) respondToOwner({ type: "agent_event", runId: msg.runId, event: ev });
              },
              ac.signal,
              msg.playSessionAvailable
                ? ({ signal, ...args }) => this.call(
                    "playSessionAction",
                    { ...args, agentRunId: msg.runId },
                    300_000,
                    signal ? AbortSignal.any([signal, ac.signal]) : ac.signal,
                  )
                : undefined,
              msg.playtestCandidateAvailable
                ? (opts) => this.call(
                    "playtestCandidateWorkspace",
                    {
                      agentRunId: msg.runId,
                      ...(incomingStageRouting?.isolatedRefinement && opts?.candidateWorkspaceDir !== undefined
                        ? { candidateWorkspaceDir: opts.candidateWorkspaceDir } : {}),
                      seed: opts?.seed,
                      sceneId: opts?.sceneId,
                      viewports: opts?.viewports,
                    },
                    180_000,
                    opts?.signal ? AbortSignal.any([opts.signal, ac.signal]) : ac.signal,
                  )
                : undefined,
              incomingStageRouting
                ? {
                    stage: incomingStageRouting.stage,
                    probeStageBlender: signal => this.call("probeStageBlender",
                      { agentRunId: msg.runId, jobId: incomingStageRouting.jobId }, 0,
                      signal ? AbortSignal.any([signal, ac.signal]) : ac.signal),
                    produceStageAsset: spec => this.call(
                      "produceStageAsset", { agentRunId: msg.runId, spec }, 0, ac.signal,
                    ),
                    ...(incomingStageRouting.stageAssignment
                      ? { stageAssignment: incomingStageRouting.stageAssignment }
                      : {}),
                    ...(incomingStageRouting.stageAssignments
                      ? { stageAssignments: incomingStageRouting.stageAssignments }
                      : {}),
                    ...(incomingStageRouting.preferredProviderId
                      ? { preferredProviderId: incomingStageRouting.preferredProviderId }
                      : {}),
                    ...(incomingStageRouting.preferredModelId
                      ? { preferredModelId: incomingStageRouting.preferredModelId }
                      : {}),
                    ...(incomingStageRouting.deepCreationBudget
                      ? { deepCreationBudget: incomingStageRouting.deepCreationBudget }
                      : {}),
                    ...(incomingStageRouting.blenderCapability
                      ? { blenderCapability: incomingStageRouting.blenderCapability }
                      : {}),
                    ...(incomingStageRouting.boundedContextPrompt
                      ? { boundedContextPrompt: incomingStageRouting.boundedContextPrompt }
                      : {}),
                    onStageReceipt: (receipt) => {
                      if (!ac.signal.aborted) respondToOwner({ type: "agent_stage_receipt", runId: msg.runId, receipt });
                    },
                  }
                : undefined,
            )
            .then((result) => {
              releaseRun(this.activeAgentRuns, msg.runId, ac);
              respondToOwner({ type: "agent_result", runId: msg.runId, ok: true, result });
            })
            .catch((err) => {
              releaseRun(this.activeAgentRuns, msg.runId, ac);
              if (msg.params.purpose === "local-3d") {
                const parsed = Local3dModelFailureSchema.safeParse(err instanceof Local3dModelError ? err.modelFailure : undefined);
                const failure = new Local3dModelError(parsed.success ? parsed.data : { modelSubreason: "provider_error" });
                respondToOwner({
                  type: "agent_error", runId: msg.runId, ok: false,
                  name: failure.name, message: failure.errorCode, modelFailure: failure.modelFailure,
                });
                return;
              }
              const e = err instanceof Error ? err : new Error(String(err));
              respondToOwner({
                type: "agent_error",
                runId: msg.runId,
                ok: false,
                name: e.name,
                message: e.message,
              });
            });
          this.agentSettlements.add(settlement);
          void settlement.then(() => this.agentSettlements.delete(settlement));
          return;
        }

        if (msg.type === "cancel_agent_turn") {
          this.activeAgentRuns.get(msg.runId)?.ac.abort();
          return;
        }

        if (msg.type === "run_image_gen") {
          if (!this.opts.aiRuntime) {
            respondToOwner({
              type: "image_gen_error",
              runId: msg.runId,
              ok: false,
              name: "Error",
              message: "Main image generator is not configured",
            });
            return;
          }
          const ac = new AbortController();
          this.activeImageRuns.set(msg.runId, {
            ac,
            ...(msg.turnToken ? { turnToken: msg.turnToken } : {}),
          });
          void this.opts.aiRuntime
            .generateImage(
              {
                ...(msg.params.projectId !== undefined ? { projectId: msg.params.projectId } : {}),
                ...(msg.params.caller === "workbench" ? { caller: "workbench" as const } : {}),
                prompt: msg.params.prompt,
                ...(msg.params.providerId !== undefined ? { providerId: msg.params.providerId } : {}),
                ...(msg.params.modelId !== undefined ? { modelId: msg.params.modelId } : {}),
                ...(msg.params.aspectRatio !== undefined ? { aspectRatio: msg.params.aspectRatio } : {}),
                ...(msg.params.transparentBackground !== undefined
                  ? { transparentBackground: msg.params.transparentBackground }
                  : {}),
                ...(msg.params.referenceImages !== undefined
                  ? { referenceImages: msg.params.referenceImages }
                  : {}),
                ...(msg.params.idempotencyKey !== undefined
                  ? { idempotencyKey: msg.params.idempotencyKey }
                  : {}),
              },
              ac.signal,
            )
            .then((res) => {
              releaseRun(this.activeImageRuns, msg.runId, ac);
              respondToOwner({
                type: "image_gen_result",
                runId: msg.runId,
                ok: true,
                ...res,
              });
            })
            .catch((err) => {
              releaseRun(this.activeImageRuns, msg.runId, ac);
              const e = err instanceof Error ? err : new Error(String(err));
              respondToOwner({
                type: "image_gen_error",
                runId: msg.runId,
                ok: false,
                name: e.name,
                message: e.message,
              });
            });
          return;
        }

        if (msg.type === "recover_image_gen") {
          const ac = new AbortController();
          this.activeImageRuns.set(msg.runId, { ac, ...(msg.turnToken ? { turnToken: msg.turnToken } : {}) });
          void Promise.resolve().then(() => {
            if (!this.opts.aiRuntime) throw new Error("Main image generator is not configured");
            return this.opts.aiRuntime.recoverWorkerImage(
              msg.projectId,
              msg.operationId,
              ac.signal,
              ...(msg.caller === "workbench" ? [{ caller: "workbench" as const }] : []),
            );
          }).then((result) => {
            respondToOwner({ type: "image_gen_recovered", runId: msg.runId, result });
          }, (err: unknown) => {
            const e = err instanceof Error ? err : new Error(String(err));
            respondToOwner({ type: "image_gen_error", runId: msg.runId, ok: false, name: e.name, message: e.message });
          }).finally(() => { releaseRun(this.activeImageRuns, msg.runId, ac); });
          return;
        }

        if (msg.type === "cancel_image_gen") {
          this.activeImageRuns.get(msg.runId)?.ac.abort();
          return;
        }

        if (msg.type === "run_tts_gen") {
          if (!this.opts.aiRuntime) {
            respondToOwner({
              type: "tts_gen_error",
              runId: msg.runId,
              ok: false,
              name: "Error",
              message: "Main TTS generator is not configured",
            });
            return;
          }
          const ac = new AbortController();
          this.activeTtsRuns.set(msg.runId, {
            ac,
            ...(msg.turnToken ? { turnToken: msg.turnToken } : {}),
          });
          void this.opts.aiRuntime
            .generateTts(
              {
                ...msg.params,
                ...(msg.params.caller === "workbench" ? { caller: "workbench" as const } : { caller: undefined }),
              },
              ac.signal,
            )
            .then((res) => {
              releaseRun(this.activeTtsRuns, msg.runId, ac);
              respondToOwner({
                type: "tts_gen_result",
                runId: msg.runId,
                ok: true,
                ...res,
              });
            })
            .catch((err) => {
              releaseRun(this.activeTtsRuns, msg.runId, ac);
              const e = err instanceof Error ? err : new Error(String(err));
              respondToOwner({
                type: "tts_gen_error",
                runId: msg.runId,
                ok: false,
                name: e.name,
                message: e.message,
              });
            });
          return;
        }

        if (msg.type === "cancel_tts_gen") {
          this.activeTtsRuns.get(msg.runId)?.ac.abort();
        }
      });

      mainPort.start();
      child.postMessage({
        type: "init",
        engineOptions: this.opts.engineOptions,
        enginesOptions: this.opts.enginesOptions,
        driveHelperPath: this.opts.driveHelperPath,
        externalStagingBaseDir,
        mediaJobsDbPath,
        studioSkillsDir: this.opts.studioSkillsDir,
        libraryRoots: this.opts.libraryRoots,
        hasNativePlaySessions: Boolean(playSessions),
        ...(this.opts.sharedVerificationTransport
          ? {
              sharedVerification: {
                driverKind: this.opts.sharedVerificationTransport.driverKind,
                driverVersion: this.opts.sharedVerificationTransport.driverVersion,
              },
            }
          : {}),
      }, [workerPort]);
    });

    try {
      return await readyPromise;
    } catch (error) {
      // A failed init or ready timeout must not leave a usable-looking port behind.
      if (this.child === child) {
        this.child = null;
        this.port = null;
        mainPort.close();
        void playSessions?.closeAll().catch(() => {});
        delete this.playSessions;
        child.kill();
      }
      throw error;
    }
  }

  private safePost(msg: MainToWorkerMessage): void {
    if (!this.port) return;
    try {
      this.port.postMessage(msg);
    } catch {
      // Ignore post failures during worker teardown
    }
  }

  private async runPlaySessionOperation(
    backend: PlaySessionBackend | undefined,
    operation: PlaySessionOperation,
    signal: AbortSignal,
  ): Promise<unknown> {
    if (!backend) throw new Error("Interactive playtesting requires a configured browser backend");
    switch (operation.method) {
      case "open": return backend.open({ ...operation.args, signal });
      case "act": return backend.act({ ...operation.args, signal });
      case "inspect": return backend.inspect({ ...operation.args, signal });
      case "capture": {
        const capture = await backend.capture({ ...operation.args, signal });
        const { frames, ...summary } = capture;
        // Send each image once even when the native backend also exposes PNG buffers.
        const { dataUrl: _dataUrl, buffer: _buffer, ...metadata } = summary as typeof summary & { dataUrl?: string; buffer?: Buffer };
        return { ...metadata, frames: frames.map(({ dataUrl }) => ({ dataUrl })) };
      }
      case "close": return backend.close({ sessionId: operation.sessionId });
      case "closeAll": return backend.closeAll();
    }
  }

  private post(msg: MainToWorkerMessage): void {
    if (!this.port) {
      throw new Error("Studio UtilityProcess is not running");
    }
    this.port.postMessage(msg);
  }

  async call<T>(
    method: MainToWorkerRpcRequest["method"],
    params?: unknown,
    timeoutMs = method === "startLocal3d" || method === "adoptLocal3d" || method === "undoLocal3dSlotReplace"
      ? 0
      : method === "ensureV1Bootstrapped" ? ENSURE_V1_BOOTSTRAPPED_RPC_TIMEOUT_MS : DEFAULT_WORKER_RPC_TIMEOUT_MS,
    signal?: AbortSignal,
  ): Promise<T> {
    signal?.throwIfAborted();
    if (this.shutdown) throw new Error("Studio UtilityProcess is stopping");
    if (!this.isRunning()) {
      // Closing the window or draining a dead host must never launch a replacement.
      if (method === "shutdownHost" || method === "closeProject" || method === "stopPreview" ||
          (!this.startup && this.workerGeneration === 0)) {
        throw new Error("Studio UtilityProcess is not running");
      }
      await this.start();
      signal?.throwIfAborted();
      if (this.shutdown) throw new Error("Studio UtilityProcess is stopping");
    }
    // Only wait for recovery before dispatch. Never retry an RPC after posting it.
    return this.callRunning<T>(method, params, timeoutMs, signal);
  }

  private async callRunning<T>(
    method: MainToWorkerRpcRequest["method"],
    params: unknown,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<T> {
    if (this.startup || !this.port || !this.child) {
      throw new Error("Studio UtilityProcess is not running");
    }
    const TURN_METHODS = new Set<MainToWorkerRpcRequest["method"]>([
      "ensureV1Bootstrapped",
      "submitTuningSave",
      "submitRollback",
      "submitTurnRestore",
      "importAndAdoptLocalAsset",
      "submitAgentTurn",
      "submitManualFileEdit",
      "submitPlanTurn",
      "generateTitlePoster",
      "generateAndAdoptAsset",
      "produceUiSkin",
      "adoptLocal3d",
      "undoLocal3dSlotReplace",
      "generateTtsAsset",
      "processWorkspaceImage",
      "convertBlendToGlb",
      "useAssetFromLibrary",
      "adoptInlineGeneratedImage",
      "updateLockedRules",
      "runFullShipVerification",
    ]);
    const id = randomUUID();
    const isTurnMethod = TURN_METHODS.has(method) || (
      (method === "synthesizeProceduralAudio" || method === "generateProcedural3DProp") &&
      (params as { adoptIntoProject?: unknown } | undefined)?.adoptIntoProject === true
    );
    const suppliedTurnToken =
      params && typeof params === "object" && "turnToken" in params && typeof (params as { turnToken?: unknown }).turnToken === "string"
        ? (params as { turnToken: string }).turnToken
        : undefined;
    const effectiveTurnToken = method === "adoptLocal3d" || method === "undoLocal3dSlotReplace"
      ? "local-3d-write-" + (params as { writeToken: string }).writeToken
      : isTurnMethod ? (suppliedTurnToken ?? id) : undefined;
    const enhanceToken = method === "enhancePrompt" ? id : undefined;
    const enhanceClientRequestId =
      method === "enhancePrompt" &&
      params &&
      typeof params === "object" &&
      "requestId" in params &&
      typeof (params as { requestId?: unknown }).requestId === "string"
        ? (params as { requestId: string }).requestId.trim() || undefined
        : undefined;
    const outboundParams =
      isTurnMethod && method !== "adoptLocal3d" && method !== "undoLocal3dSlotReplace" && params && typeof params === "object" && !suppliedTurnToken
        ? { ...(params as Record<string, unknown>), turnToken: effectiveTurnToken }
        : params;

    return new Promise<T>((resolve, reject) => {
      const cancelCandidate = () => {
        if (method === "prepareSealedArtifactForCloudPublish") {
          this.safePost({ type: "cancel_publish_prepare", rpcId: id, publishOpId: (params as { publishOpId: string }).publishOpId });
        } else if (method === "startLocal3d") {
          this.safePost({ type: "cancel_local_3d_start", rpcId: id });
        } else if (method === "playtestCandidateWorkspace" || method === "playSessionAction") {
          this.safePost({ type: "cancel_candidate_playtest", playtestRunId: id });
        } else if (method === "enhancePrompt") {
          this.activeEnhanceRuns.delete(id);
          this.safePost({ type: "cancel_enhance_prompt", enhanceRunId: id });
          this.opts.aiRuntime?.releaseTurnPin(id);
          for (const [, entry] of this.activeAgentRuns) {
            if (entry.turnToken === id) entry.ac.abort();
          }
        }
      };
      if (method === "enhancePrompt") {
        this.activeEnhanceRuns.set(id, {
          rpcId: id,
          ...(enhanceClientRequestId ? { requestId: enhanceClientRequestId } : {}),
          cancel: cancelCandidate,
        });
      }
      const timer =
        Number.isFinite(timeoutMs) && timeoutMs > 0
          ? setTimeout(() => {
              this.pendingRpc.delete(id);
              signal?.removeEventListener("abort", cancelCandidate);
              cancelCandidate();
              // On turn RPC timeout, abort playtests/agents/images scoped to the EXACT unified `effectiveTurnToken`!
              if (isTurnMethod && effectiveTurnToken) {
                this.opts.aiRuntime?.releaseTurnPin(effectiveTurnToken);
                for (const map of [this.activePlaytests, this.activeSharedVerifications, this.activeAgentRuns, this.activeImageRuns, this.activeTtsRuns]) {
                  for (const [, entry] of map) {
                    if (entry.turnToken === effectiveTurnToken) {
                      entry.ac.abort();
                    }
                  }
                }
                if (this.port && this.child) {
                  this.safePost({
                    type: "rpc_request",
                    id: `timeout-cancel-${randomUUID()}`,
                    method: "cancelActiveTurn",
                    params: { turnToken: effectiveTurnToken },
                  });
                }
              }
              reject(new Error(`Studio worker RPC "${method}" timed out after ${timeoutMs}ms`));
            }, timeoutMs)
          : undefined;

      this.pendingRpc.set(id, {
        resolve: (val) => {
          if (timer) clearTimeout(timer);
          signal?.removeEventListener("abort", cancelCandidate);
          if (enhanceToken) this.activeEnhanceRuns.delete(id);
          if (effectiveTurnToken) this.opts.aiRuntime?.releaseTurnPin(effectiveTurnToken);
          if (enhanceToken) this.opts.aiRuntime?.releaseTurnPin(enhanceToken);
          if (signal?.aborted) reject(signal.reason);
          else resolve(val as T);
        },
        reject: (err) => {
          if (timer) clearTimeout(timer);
          signal?.removeEventListener("abort", cancelCandidate);
          if (enhanceToken) this.activeEnhanceRuns.delete(id);
          if (effectiveTurnToken) this.opts.aiRuntime?.releaseTurnPin(effectiveTurnToken);
          if (enhanceToken) this.opts.aiRuntime?.releaseTurnPin(enhanceToken);
          reject(err);
        },
      });

      try {
        signal?.addEventListener("abort", cancelCandidate, { once: true });
        this.post({ type: "rpc_request", id, method, params: outboundParams });
      } catch (err) {
        const pending = this.pendingRpc.get(id);
        this.pendingRpc.delete(id);
        pending?.reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  hasActiveCreationWork(): boolean {
    return (
      this.local3dJobs.size > 0 ||
      this.activeAgentRuns.size > 0 ||
      this.activePlaytests.size > 0 ||
      this.activeSharedVerifications.size > 0 ||
      this.activePlaySessionOperations.size > 0 ||
      this.activeImageRuns.size > 0 ||
      this.activeTtsRuns.size > 0 ||
      this.activeReviews.size > 0 ||
      this.activeEnhanceRuns.size > 0
    );
  }

  stop(): Promise<void> {
    // Latch shutdown before abort handlers or late callers can request a restart.
    return this.shutdown ??= Promise.resolve().then(() => this.stopWorker());
  }

  private async stopWorker(): Promise<void> {
    if (this.startup) {
      // A booting worker cannot acknowledge shutdownHost yet.
      this.child?.kill();
      await this.startup.catch(() => {});
    }
    for (const [, entry] of this.activePlaytests) entry.ac.abort();
    this.activePlaytests.clear();
    for (const [, entry] of this.activeSharedVerifications) entry.ac.abort();
    for (const ac of this.activeReviews.values()) ac.abort();
    this.activeReviews.clear();
    for (const ac of this.activePlaySessionOperations.values()) ac.abort();
    this.activePlaySessionOperations.clear();
    for (const [, entry] of this.activeAgentRuns) entry.ac.abort();
    this.activeAgentRuns.clear();
    for (const [, entry] of this.activeImageRuns) entry.ac.abort();
    this.activeImageRuns.clear();
    for (const [, entry] of this.activeTtsRuns) entry.ac.abort();
    this.activeTtsRuns.clear();
    this.cancelEnhancePrompt();
    // Keep the port and executor alive until Host has drained its batches and
    // Main has returned all cancelled agent results to the worker.
    const previews = this.cancelLocal3dJobs();
    const shutdown = this.port && this.child ? this.callRunning("shutdownHost", undefined, 0) : undefined;
    const [ack] = await Promise.allSettled([shutdown, previews, ...this.agentSettlements]);
    await Promise.allSettled([
      this.opts.aiRuntime?.disposeAll(),
      this.playSessions?.closeAll(),
      this.local3dFailureWriteChain,
    ]);
    this.activeSharedVerifications.clear();
    for (const [, pending] of this.pendingRpc) pending.reject(new Error("Studio UtilityProcess stopped"));
    this.pendingRpc.clear();
    if (this.port) {
      try {
        this.port.close();
      } catch {
        // ignore
      }
      this.port = null;
    }
    if (this.child) {
      try {
        this.child.kill();
      } catch {
        // ignore
      }
      this.child = null;
    }
    if (ack?.status === "rejected") throw ack.reason;
  }
}

import type { BootObservation } from "@pressmake/protocol";
import { ReviewUnavailable, ReviewFailureSchema, type ReviewFailure } from "@pressmake/protocol";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { PlaytestExecutor } from "@pressmake/core";
import type { Phaser2DEngineOptions } from "@pressmake/engine-phaser-2d";
import type {
  OpenPlaytestSessionResult,
  PlaySessionBackend,
} from "@pressmake/playtest/kernel";
import {
  Local3dModelError, Local3dModelFailureSchema,
  Local3dReferenceCheckSchema, Local3dCapabilityRequestSchema, ResolveModelSourceRequestSchema,
  Local3dWorkerStartSchema, ReadLocal3dRequestSchema, ReadLocal3dOriginalRequestSchema,
  PrepareLocal3dSlotPreviewRequestSchema, CancelLocal3dRequestSchema, DiscardLocal3dRequestSchema,
  AdoptLocal3dRequestSchema, UndoLocal3dSlotReplaceRequestSchema, type Local3dModel,
  PLAYTEST_SUITE_VERSION,
  MAX_VISUAL_REVIEW_BYTES, MAX_VISUAL_REVIEW_FRAMES, VISUAL_REVIEW_TIMEOUT_MS,
  type CodingRunResult,
  type CodingSession,
  type ImageAssetGenerationOutcome,
  type PlaytestEvidence,
  type RuntimeEvent,
  type SessionSnapshot,
  type StageExecutionReceipt,
  type TtsGenerationResult,
} from "@pressmake/protocol";
import {
  miniAdapters,
  ProduceUiSkinRequestSchema,
  StudioHost,
  makeInitialEmptySessionSnapshot,
  renameInactiveProjectAtDirOp,
  type RenameInactiveProjectRequest,
  type SharedBrowserVerificationTransport,
  type StudioCodingSessionFactoryParams,
  type StudioEnginesOptions,
  type StudioPlaySessionActionRequest,
  type StudioPlaySessionActionResult,
  type VerificationEnvironmentProfile,
  type VisualCriticModelAdapter,
  type MeteredVisualCriticAdapter,
  type VisualCriticUsageRecord,
  type BlindVisualCriticFrame,
  type VerificationMilestoneObservation,
} from "@pressmake/studio-host";
import type {
  MainToWorkerMessage,
  VisualReviewRequest,
  VisualReviewUsage,
  MainToWorkerRpcRequest,
  PlaySessionOperation,
  WorkerEnvAudit,
  WorkerToMainMessage,
} from "../shared/ipc-contract.js";

interface ParentPortLike {
  on(event: "message", listener: (event: { data: unknown; ports?: unknown[] }) => void): void;
  postMessage(message: unknown): void;
}

interface MessagePortLike {
  on(event: "message", listener: (event: { data: unknown }) => void): void;
  once?(event: "close", listener: () => void): void;
  postMessage(message: unknown): void;
  start(): void;
}

const SENSITIVE_KEY_PATTERNS = [
  /API_KEY/i,
  /SECRET/i,
  /TOKEN/i,
  /^NODE_OPTIONS$/i,
  /^ESBUILD_BINARY_PATH$/i,
  /^HTTP_PROXY$/i,
  /^HTTPS_PROXY$/i,
  /^ALL_PROXY$/i,
  /^NO_PROXY$/i,
];

function runEnvAndSqliteAudit(): WorkerEnvAudit {
  const leakedKeys = Object.keys(process.env).filter((k) =>
    SENSITIVE_KEY_PATTERNS.some((re) => re.test(k)),
  );
  let sqliteNativeWorking = false;
  let sqliteDiskJournalMode: string | null = null;
  try {
    const memory = new DatabaseSync(":memory:");
    try {
      memory.exec("CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('ok')");
      sqliteNativeWorking = memory.prepare("SELECT v FROM t").get()?.v === "ok";
    } finally {
      memory.close();
    }

    // StudioWorkerBridge sets TMPDIR (POSIX) or TEMP/TMP (Windows) to its own temp directory.
    const auditDir = mkdtempSync(path.join(os.tmpdir(), "sqlite-audit-"));
    try {
      const disk = new DatabaseSync(path.join(auditDir, "audit.sqlite"));
      try {
        disk.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('ok')");
        const mode = disk.prepare("PRAGMA journal_mode").get()?.journal_mode;
        sqliteDiskJournalMode = typeof mode === "string" ? mode : null;
        sqliteNativeWorking &&= disk.prepare("SELECT v FROM t").get()?.v === "ok" &&
          sqliteDiskJournalMode === "wal";
      } finally {
        disk.close();
      }
    } finally {
      rmSync(auditDir, { recursive: true, force: true });
    }
  } catch {
    sqliteNativeWorking = false;
  }
  return {
    hasLeakedVars: leakedKeys.length > 0,
    leakedKeys,
    sqliteNativeWorking,
    sqliteDiskJournalMode,
    nodeVersion: process.versions.node,
    platform: process.platform,
    arch: process.arch,
  };
}

function startWorker(): void {
  const parentPort = (process as unknown as { parentPort?: ParentPortLike }).parentPort;
  if (!parentPort) {
    throw new Error("studio-worker must run inside Electron UtilityProcess (missing process.parentPort)");
  }

  let initialized = false;
  parentPort.on("message", (event) => {
    if (initialized) return;
    const msg = event.data as {
      type?: string;
      engineOptions?: Phaser2DEngineOptions;
      enginesOptions?: StudioEnginesOptions;
      driveHelperPath?: string;
      externalStagingBaseDir?: string;
      mediaJobsDbPath?: string;
      studioSkillsDir?: string;
      libraryRoots?: readonly string[];
      hasNativePlaySessions?: boolean;
      sharedVerification?: {
        driverKind: "browser_electron" | "browser_playwright";
        driverVersion: string;
      };
    } | undefined;
    const port = event.ports?.[0] as MessagePortLike | undefined;
    if (msg?.type !== "init" || !port) return;
    initialized = true;
    attachStudioHost(
      port,
      msg.engineOptions,
      msg.enginesOptions,
      msg.driveHelperPath,
      msg.externalStagingBaseDir,
      msg.studioSkillsDir,
      msg.libraryRoots,
      msg.hasNativePlaySessions,
      msg.sharedVerification,
      msg.mediaJobsDbPath,
    );
  });
}

export function attachStudioHost(
  port: MessagePortLike,
  engineOptions?: Phaser2DEngineOptions,
  enginesOptions?: StudioEnginesOptions,
  driveHelperPath?: string,
  externalStagingBaseDir?: string,
  studioSkillsDir?: string,
  libraryRoots?: readonly string[],
  hasNativePlaySessions = false,
  sharedVerification?: {
    driverKind: "browser_electron" | "browser_playwright";
    driverVersion: string;
  },
  mediaJobsDbPath?: string,
): void {
  let disconnected = false;
  const post = (msg: WorkerToMainMessage) => {
    if (!disconnected) port.postMessage(msg);
  };

  const publishPrepares = new Map<string, { publishOpId: string; controller: AbortController }>();
  const pendingPlaytests = new Map<
    string,
    { resolve: (ev: PlaytestEvidence | BootObservation) => void; reject: (err: Error) => void }
  >();
  const pendingSharedVerificationEnv = new Map<
    string,
    { resolve: (profile: VerificationEnvironmentProfile) => void; reject: (err: Error) => void }
  >();
  const pendingSharedVerificationRuns = new Map<
    string,
    { resolve: (obs: readonly VerificationMilestoneObservation[]) => void; reject: (err: Error) => void }
  >();
  const pendingAgents = new Map<
    string,
    {
      resolve: (res: CodingRunResult) => void;
      reject: (err: Error) => void;
      onEvent?: (ev: RuntimeEvent) => void;
      onStageReceipt?: (receipt: StageExecutionReceipt) => void;
      probeStageBlender?: (jobId?: string) => Promise<unknown>;
      produceStageAsset?: StudioCodingSessionFactoryParams["produceStageAsset"];
      playSession?: (args: StudioPlaySessionActionRequest) => Promise<StudioPlaySessionActionResult>;
      playtestCandidate?: StudioCodingSessionFactoryParams["playtestCandidate"];
    }
  >();
  const pendingImages = new Map<
    string,
    {
      resolve: (res: {
        bytesBase64: string;
        mediaType: "image/png" | "image/jpeg" | "image/webp";
        provider: string;
        model: string;
        costUsd: number;
        providerJobId?: string;
      }) => void;
      reject: (err: Error) => void;
    }
  >();
  const pendingTts = new Map<
    string,
    {
      resolve: (res: TtsGenerationResult) => void;
      reject: (err: Error) => void;
    }
  >();
  const pendingImageRecovery = new Map<string, {
    resolve: (result: ImageAssetGenerationOutcome) => void;
    reject: (err: Error) => void;
  }>();
  async function recoverImage(
    projectId: string,
    operationId: string | undefined,
    turnToken: string | undefined,
    signal?: AbortSignal,
    caller?: "workbench" | "director",
  ) {
    if (!operationId) throw new Error("Image recovery requires an operation ID");
    signal?.throwIfAborted();
    const runId = randomUUID();
    return new Promise<ImageAssetGenerationOutcome>((resolve, reject) => {
      const settle = () => {
        signal?.removeEventListener("abort", onAbort);
        pendingImageRecovery.delete(runId);
      };
      const onAbort = () => {
        settle();
        reject(signal?.reason ?? new DOMException("Image recovery cancelled", "AbortError"));
        try { post({ type: "cancel_image_gen", runId }); } catch { /* bridge closed */ }
      };
      pendingImageRecovery.set(runId, {
        resolve: (result) => { settle(); resolve(result); },
        reject: (err) => { settle(); reject(err); },
      });
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        post({
          type: "recover_image_gen",
          runId,
          projectId,
          operationId,
          ...(turnToken ? { turnToken } : {}),
          ...(caller ? { caller } : {}),
        });
      } catch (err) {
        settle();
        reject(err);
      }
    });
  }

  const candidatePlaytests = new Map<string, AbortController>();
  const activeEnhancePrompts = new Map<string, AbortController>();
  const interactiveSessionIds = new Set<string>();
  const pendingPlaySessions = new Map<string, { resolve: (result: unknown) => void; reject: (err: Error) => void }>();
  const runInteractive = <T>(operation: PlaySessionOperation, signal?: AbortSignal): Promise<T> => {
    signal?.throwIfAborted();
    const runId = randomUUID();
    return new Promise<T>((resolve, reject) => {
      const cancel = () => post({ type: "cancel_play_session", runId });
      const settle = () => {
        signal?.removeEventListener("abort", cancel);
        pendingPlaySessions.delete(runId);
      };
      pendingPlaySessions.set(runId, {
        resolve: (result) => {
          settle();
          if (operation.method === "open") interactiveSessionIds.add((result as OpenPlaytestSessionResult).sessionId);
          resolve(result as T);
        },
        reject: (err) => { settle(); reject(err); },
      });
      signal?.addEventListener("abort", cancel, { once: true });
      try {
        post({ type: "run_play_session", runId, operation });
      } catch (err) {
        settle();
        reject(err);
      }
    });
  };
  const proxyPlaySessions: PlaySessionBackend = {
    open: ({ signal, ...args }) => runInteractive({ method: "open", args }, signal),
    act: ({ signal, ...args }) => runInteractive({ method: "act", args }, signal),
    inspect: ({ signal, ...args }) => runInteractive({ method: "inspect", args }, signal),
    capture: ({ signal, ...args }) => runInteractive({ method: "capture", args }, signal),
    close: (args) => runInteractive({ method: "close", sessionId: typeof args === "string" ? args : args.sessionId }),
    closeAll: () => runInteractive({ method: "closeAll" }),
    listSessionIds: () => [...interactiveSessionIds],
  };
  function requestPlaytest(params: Parameters<PlaytestExecutor["run"]>[0], type: "run_playtest" | "probe_boot") {
    if (params.signal?.aborted) {
      const err = new Error("Playtest cancelled");
      err.name = "AbortError";
      return Promise.reject(err);
    }
    const runId = randomUUID();
    const { turnToken } = params;
    return new Promise<PlaytestEvidence | BootObservation>((resolve, reject) => {
      const onAbort = () => {
        post({ type: "cancel_playtest", runId });
      };
      params.signal?.addEventListener("abort", onAbort, { once: true });

      pendingPlaytests.set(runId, {
        resolve: (ev) => {
          params.signal?.removeEventListener("abort", onAbort);
          resolve(ev);
        },
        reject: (err) => {
          params.signal?.removeEventListener("abort", onAbort);
          reject(err);
        },
      });

      post({
        type,
        runId,
        ...(turnToken ? { turnToken } : {}),
        params: {
          artifact: params.artifact,
          profile: params.profile,
          seed: params.seed,
          startSceneId: params.startSceneId,
          evidenceOutputDir: params.evidenceOutputDir,
          ...(params.evidenceBaseDir ? { evidenceBaseDir: params.evidenceBaseDir } : {}),
          ...(params.fastSmoke !== undefined ? { fastSmoke: params.fastSmoke } : {}),
          // Only the Host can supply this request. Neither profile nor
          // project-authored constraints may opt into audio capture.
          ...(type === "run_playtest" && Object.hasOwn(params, "experienceReviewRequest") &&
              "experienceReviewRequest" in params && params.experienceReviewRequest
            ? { experienceReviewRequest: params.experienceReviewRequest } : {}),
        },
      });
    });
  }
  const proxyPlaytest: PlaytestExecutor = {
    suiteVersion: PLAYTEST_SUITE_VERSION,
    async run(params) {
      const result = await requestPlaytest(params, "run_playtest");
      if ("environment" in result) throw new Error("Expected playtest evidence");
      return result;
    },
    async probeBoot(params) {
      const result = await requestPlaytest(params, "probe_boot");
      if (!("environment" in result)) throw new Error("Expected boot observation");
      return result;
    },
  };

  const proxySharedVerificationTransport: SharedBrowserVerificationTransport | undefined =
    sharedVerification
      ? {
          driverKind: sharedVerification.driverKind,
          driverVersion: sharedVerification.driverVersion,
          resolveEnvironmentProfile(params, signal) {
            if (signal?.aborted) {
              const err = new Error("Shared browser verification cancelled");
              err.name = "AbortError";
              return Promise.reject(err);
            }
            const runId = randomUUID();
            return new Promise<VerificationEnvironmentProfile>((resolve, reject) => {
              const onAbort = () => post({ type: "cancel_shared_verification", runId });
              signal?.addEventListener("abort", onAbort, { once: true });
              pendingSharedVerificationEnv.set(runId, {
                resolve: (profile) => {
                  signal?.removeEventListener("abort", onAbort);
                  resolve(profile);
                },
                reject: (err) => {
                  signal?.removeEventListener("abort", onAbort);
                  reject(err);
                },
              });
              try {
                post({ type: "run_shared_verification_env", runId, params });
              } catch (error) {
                pendingSharedVerificationEnv.delete(runId);
                signal?.removeEventListener("abort", onAbort);
                reject(error);
              }
            });
          },
          runMilestones(request, signal) {
            if (signal?.aborted) {
              const err = new Error("Shared browser verification cancelled");
              err.name = "AbortError";
              return Promise.reject(err);
            }
            const runId = randomUUID();
            return new Promise<readonly VerificationMilestoneObservation[]>((resolve, reject) => {
              const onAbort = () => post({ type: "cancel_shared_verification", runId });
              signal?.addEventListener("abort", onAbort, { once: true });
              pendingSharedVerificationRuns.set(runId, {
                resolve: (observations) => {
                  signal?.removeEventListener("abort", onAbort);
                  resolve(observations);
                },
                reject: (err) => {
                  signal?.removeEventListener("abort", onAbort);
                  reject(err);
                },
              });
              try {
                post({ type: "run_shared_verification", runId, request });
              } catch (error) {
                pendingSharedVerificationRuns.delete(runId);
                signal?.removeEventListener("abort", onAbort);
                reject(error);
              }
            });
          },
        }
      : undefined;

  const runningLocal3d = new Set<string>();
  const starts = new Map<string, import("@pressmake/protocol").CancelLocal3dRequest>();
  const modelProbes = new Map<string, (model?: Local3dModel) => void>();
  const pendingReviews = new Map<string, {
    settle: (
      response?: { modelId: string; text: string; usage?: VisualReviewUsage },
      diagnostic?: ReviewFailure,
      usage?: VisualReviewUsage,
    ) => void;
    heartbeat: () => void;
    disconnect: () => void;
  }>();
  const proxyCritic: VisualCriticModelAdapter = {
    modelId: "pending", requiresDualViewport: true,
    async evaluateBlindFrames() { throw new Error("Unbound visual review"); },
    bindReview(scope) {
      let actualModel = "pending";
      let reviewConfirmed = false;
      const usageRecords: VisualCriticUsageRecord[] = [];
      const send = (kind: VisualReviewRequest["kind"], systemPrompt: string, userPrompt: string,
        frames: readonly BlindVisualCriticFrame[], signal?: AbortSignal, digest = scope.artifactDigestHex) => new Promise<string>((resolve, reject) => {
        signal?.throwIfAborted();
        if (!frames.length || frames.length > MAX_VISUAL_REVIEW_FRAMES ||
            frames.reduce((n, frame) => n + frame.byteLength, 0) > MAX_VISUAL_REVIEW_BYTES) {
          throw new Error("Invalid review frame budget");
        }
        const requestId = randomUUID();
        const started = Date.now();
        let settled = false;
        let timer: NodeJS.Timeout | undefined;
        const recordUsage = (u: VisualReviewUsage | undefined, succeeded: boolean) => {
          if (!u) return;
          usageRecords.push({
            providerId: u.providerId,
            modelId: u.modelId,
            inputTokens: u.inputTokens,
            outputTokens: u.outputTokens,
            ...(u.cachedInputTokens !== undefined ? { cachedInputTokens: u.cachedInputTokens } : {}),
            costUsd: u.costUsd,
            succeeded,
            recordedAtIso: new Date().toISOString(),
          });
        };
        const settleEntry = (
          response?: { modelId: string; text: string; usage?: VisualReviewUsage },
          diagnostic?: ReviewFailure,
          usage?: VisualReviewUsage,
        ) => {
          if (settled) return;
          settled = true;
          if (timer) {
            clearTimeout(timer);
            timer = undefined;
          }
          pendingReviews.delete(requestId);
          signal?.removeEventListener("abort", onAbort);
          if (!response || signal?.aborted) {
            recordUsage(usage, false);
            const isTimeout = Boolean(
              signal?.reason && typeof signal.reason === "object" &&
              (signal.reason as { name?: unknown }).name === "TimeoutError",
            );
            return reject(new ReviewUnavailable(ReviewFailureSchema.safeParse(diagnostic).data ?? {
              phase: signal?.aborted ? (isTimeout ? "bridge" : "cancelled") : "bridge",
              errno: signal?.aborted ? (isTimeout ? "ETIMEDOUT" : "UNKNOWN") : "ETIMEDOUT",
              elapsedMs: Math.max(0, Date.now() - started),
              retryable: false,
            }));
          }
          actualModel = response.modelId;
          recordUsage(response.usage ?? usage, true);
          // Only a successful, Main-authorized request on this bound session can
          // use the unused repair slot. Main rechecks routing on every request.
          reviewConfirmed = true;
          resolve(response.text);
        };
        const armTimer = () => {
          if (timer) clearTimeout(timer);
          if (settled) return;
          // Heartbeat-driven bridge watchdog: progressing reviews reset this window via visual_review_heartbeat.
          timer = setTimeout(() => {
            post({ type: "cancel_visual_review", requestId });
            settleEntry(undefined, {
              phase: "bridge",
              errno: "ETIMEDOUT",
              elapsedMs: Math.max(0, Date.now() - started),
              retryable: false,
            });
          }, VISUAL_REVIEW_TIMEOUT_MS + 5_000);
          timer.unref?.();
        };
        const onAbort = () => {
          post({ type: "cancel_visual_review", requestId });
          const isTimeout = Boolean(
            signal?.reason && typeof signal.reason === "object" &&
            (signal.reason as { name?: unknown }).name === "TimeoutError",
          );
          settleEntry(undefined, {
            phase: isTimeout ? "bridge" : "cancelled",
            errno: isTimeout ? "ETIMEDOUT" : "UNKNOWN",
            elapsedMs: Math.max(0, Date.now() - started),
            retryable: false,
          });
        };
        pendingReviews.set(requestId, {
          settle: settleEntry,
          heartbeat: () => armTimer(),
          disconnect: () => settleEntry(undefined, {
            phase: "bridge",
            errno: "ECONNRESET",
            elapsedMs: Math.max(0, Date.now() - started),
            retryable: false,
          }),
        });
        armTimer();
        signal?.addEventListener("abort", onAbort, { once: true });
        // No hashes, paths, author history or randomized side mapping in the provider payload.
        post({ type: "run_visual_review", requestId, scope: { ...scope, artifactDigestHex: digest },
          kind, systemPrompt, userPrompt,
          frames: frames.map(({ mimeType, base64, slotLabel, role }) => ({ mimeType, base64, slotLabel, role })) });
      });
      const bound: MeteredVisualCriticAdapter = {
        get modelId() { return actualModel; }, requiresDualViewport: true,
        get approvedReviewGroups() { return reviewConfirmed; },
        drainReviewUsage: () => usageRecords.splice(0, usageRecords.length),
        evaluateBlindFrames: (p, opts) => send("review", p.systemPrompt, p.userPrompt, p.frames, opts?.signal, p.artifactDigestHex),
        compareBlindPairwise: (p, opts) => send("compare", p.systemPrompt, p.userPrompt,
          [...p.leftFrames, ...p.rightFrames], opts?.signal),
      };
      return bound;
    },
  };

  const host = new StudioHost({
    visualCriticAdapter: proxyCritic,
    playtest: proxyPlaytest,
    ...(proxySharedVerificationTransport
      ? { browserVerificationTransport: proxySharedVerificationTransport }
      : {}),
    ...(hasNativePlaySessions ? { playSessionManager: proxyPlaySessions } : {}),
    ...(libraryRoots ? { libraryRoots } : {}),
    probeLocal3dModel: jobId => new Promise(resolve => {
      const requestId = randomUUID();
      modelProbes.set(requestId, model => {
        modelProbes.delete(requestId);
        resolve(model);
      });
      post({ type: "probe_local_3d_model", requestId, ...(jobId ? { jobId } : {}) });
    }),
    onLocal3dProgress: progress => {
      if (["failed", "cancelled", "preview_ready"].includes(progress.stage)) {
        runningLocal3d.delete(progress.jobId);
        for (const [id, request] of starts) if (request.jobId === progress.jobId) starts.delete(id);
      } else runningLocal3d.add(progress.jobId);
      post({ type: "local_3d_progress", progress });
    },
    codingSessionFactory: ({ purpose, project, workspaceDir, initialSnapshot, turnToken, playSession, playtestCandidate, toolSurface, onStageReceipt, produceStageAsset }) => {
      let currentSnapshot: SessionSnapshot = initialSnapshot ?? makeInitialEmptySessionSnapshot();
      const activeRunIds = new Map<string, string>();
      const settlements = new Map<string, Promise<void>>();
      const proxySession: CodingSession = {
        adapterKind: currentSnapshot.adapterKind,
        run(req, onEvent) {
          if (req.signal?.aborted) {
            return Promise.resolve({
              attemptId: req.attemptId,
              disposition: "cancelled",
              settled: false,
              cancelled: true,
              finalText: "",
              inputTokens: 0,
              outputTokens: 0,
              costUsd: 0,
              provider: currentSnapshot.provider,
              modelId: currentSnapshot.modelId,
              snapshot: currentSnapshot,
            });
          }
          const refinement = req.stageRouting?.isolatedRefinement;
          if (refinement && (req.stageRouting?.stage !== "targeted-refinement" || req.workspaceDir !== workspaceDir ||
              !req.stageRouting.jobId || !req.stageRouting.projectSessionId || req.command.projectId !== project.projectId ||
              req.mode !== "execute" || !playSession || !playtestCandidate)) {
            throw new Error("Invalid isolated refinement binding");
          }
          const runId = randomUUID();
          const assertGrant = (requested?: string) => {
            if (disconnected || req.signal?.aborted || !pendingAgents.has(runId) ||
                (refinement && requested !== undefined && requested !== workspaceDir)) {
              throw new Error("Unauthorized or expired agent workspace");
            }
          };
          activeRunIds.set(req.attemptId, runId);
          const { signal: reqSignal, ...serializableReq } = req;
          const pending = new Promise<CodingRunResult>((resolve, reject) => {
            const onAbort = () => {
              post({ type: "cancel_agent_turn", runId });
            };
            reqSignal?.addEventListener("abort", onAbort, { once: true });
            pendingAgents.set(runId, {
              ...(onEvent ? { onEvent } : {}),
              ...(onStageReceipt ? { onStageReceipt } : {}),
              ...(req.stageRouting && req.mode === "execute" && produceStageAsset ? {
                probeStageBlender: async (jobId?: string) => {
                  const executor = host.getBlenderExecutor();
                  if (!executor || !pendingAgents.has(runId) || jobId !== req.stageRouting?.jobId) throw new Error("Stale Blender lease");
                  reqSignal?.throwIfAborted();
                  const capability = await executor.probeCapabilities({ verifySandbox: true, ...(reqSignal ? { signal: reqSignal } : {}) });
                  if (!pendingAgents.has(runId)) throw new Error("Stale Blender lease");
                  return capability;
                },
              } : {}),
              ...(req.stageRouting && req.mode === "execute" && produceStageAsset ? {
                produceStageAsset: async spec => {
                  assertGrant();
                  const result = await produceStageAsset(spec);
                  assertGrant();
                  return result;
                },
              } : {}),
              ...(playSession && req.mode !== "plan" ? {
                playSession: async (args: StudioPlaySessionActionRequest) => {
                  assertGrant(args.candidateWorkspaceDir);
                  return playSession({
                    ...args,
                    ...(args.action === "open" ? { candidateWorkspaceDir: req.workspaceDir } : {}),
                  });
                },
              } : {}),
              ...(playtestCandidate && req.mode === "execute" ? {
                playtestCandidate: async (opts) => {
                  assertGrant(opts?.candidateWorkspaceDir);
                  return playtestCandidate({ ...opts, candidateWorkspaceDir: req.workspaceDir });
                },
              } : {}),
              resolve: (result) => {
                reqSignal?.removeEventListener("abort", onAbort);
                activeRunIds.delete(req.attemptId);
                if (reqSignal?.aborted || disconnected) {
                  const { generatedImages: _images, stageReceipt: _receipt, ...usage } = result;
                  resolve({ ...usage, disposition: "cancelled", cancelled: true, settled: false, finalText: "", snapshot: currentSnapshot });
                  return;
                }
                currentSnapshot = result.snapshot;
                if (req.stageRouting?.isolatedRefinement && result.settled && !result.cancelled &&
                    !result.errorMessage && !result.privateDraftSourceRev) {
                  resolve({ ...result, disposition: "failed", settled: false, errorMessage: "Missing private author source digest" });
                  return;
                }
                resolve(result);
              },
              reject: (err) => {
                reqSignal?.removeEventListener("abort", onAbort);
                activeRunIds.delete(req.attemptId);
                reject(err);
              },
            });
            post({
              type: "run_agent_turn",
              runId,
              ...(playSession && req.mode !== "plan" ? { playSessionAvailable: true } : {}),
              ...(playtestCandidate && req.mode === "execute" ? { playtestCandidateAvailable: true } : {}),
              ...(turnToken ? { turnToken } : {}),
              params: {
                project,
                workspaceDir,
                ...(toolSurface ? { toolSurface } : {}),
                ...(purpose ? { purpose } : !req.stageRouting || (refinement && currentSnapshot.creationStage &&
                  (currentSnapshot.adapterKind === "codex-cli" || currentSnapshot.adapterKind === "acp-cli"))
                  ? { initialSnapshot: currentSnapshot } : {}),
                request: serializableReq,
                ...(req.stageRouting ? { stageRouting: req.stageRouting } : {}),
              },
            });
          });
          const settled = pending.then(() => {}, () => {});
          settlements.set(req.attemptId, settled);
          void settled.then(() => settlements.delete(req.attemptId));
          return pending;
        },
        async cancel(attemptId) {
          const runId = activeRunIds.get(attemptId);
          if (runId) post({ type: "cancel_agent_turn", runId });
        },
        async awaitSettled(attemptId) { await settlements.get(attemptId); },
        async exportSnapshot() {
          return currentSnapshot;
        },
        async restore(next) {
          currentSnapshot = next;
        },
      };
      return proxySession;
    },
    mediaProviderFactory: ({ turnToken, projectId, caller }) => ({
      providerAccountId: "media-default",
      modelName: "auto-image",
      provider: {
        id: "media-router",
        displayName: "Media Image Generator",
        kind: "byok-http",
        guaranteesIdempotencyKeyDedup: false,
        async isAvailable() {
          return true;
        },
        ...(projectId ? {
          async checkJobStatus(query: { idempotencyKey?: string }, signal?: AbortSignal) {
            const result = await recoverImage(projectId, query.idempotencyKey, turnToken, signal, caller);
            return {
              status: result.outcome,
              ...(result.providerJobId ? { providerJobId: result.providerJobId } : {}),
              ...(result.outcome === "failed" ? { confirmedNotExecuted: result.retryable } : {}),
              ...("errorMessage" in result ? { errorMessage: result.errorMessage } : {}),
            };
          },
          async fetchJobArtifact(query: { idempotencyKey?: string }, signal?: AbortSignal) {
            const result = await recoverImage(projectId, query.idempotencyKey, turnToken, signal, caller);
            if (result.outcome !== "completed") throw new Error("Image artifact is not ready to collect");
            return {
              bytes: Buffer.from(result.bytesBase64, "base64"), mediaType: result.mediaType,
              provider: result.provider, model: result.model,
              ...(result.costUsd !== undefined ? { costUsd: result.costUsd } : {}),
              ...(result.providerJobId ? { providerJobId: result.providerJobId } : {}),
            };
          },
        } : {}),
        generateImage(req, signal) {
          if (signal?.aborted) {
            const err = new Error("Image generation cancelled");
            err.name = "AbortError";
            return Promise.reject(err);
          }
          const runId = randomUUID();
          return new Promise((resolve, reject) => {
            const onAbort = () => {
              pendingImages.delete(runId);
              reject(signal?.reason ?? new DOMException("Image generation cancelled", "AbortError"));
              try { post({ type: "cancel_image_gen", runId }); } catch { /* bridge closed */ }
            };
            signal?.addEventListener("abort", onAbort, { once: true });
            pendingImages.set(runId, {
              resolve: (res) => {
                signal?.removeEventListener("abort", onAbort);
                resolve({
                  outcome: "completed",
                  bytes: Buffer.from(res.bytesBase64, "base64"),
                  mediaType: res.mediaType,
                  provider: res.provider,
                  model: res.model,
                  ...(res.providerJobId ? { providerJobId: res.providerJobId } : {}),
                  costUsd: res.costUsd,
                });
              },
              reject: (err) => {
                signal?.removeEventListener("abort", onAbort);
                reject(err);
              },
            });
            post({
              type: "run_image_gen",
              runId,
              ...(turnToken ? { turnToken } : {}),
              params: {
                ...(projectId ? { projectId } : {}),
                ...(caller ? { caller } : {}),
                prompt: req.prompt,
                ...(req.providerId ? { providerId: req.providerId } : {}),
                ...(req.modelId ? { modelId: req.modelId } : {}),
                aspectRatio: req.aspectRatio,
                transparentBackground: req.transparentBackground,
                idempotencyKey: req.idempotencyKey,
                ...(req.references.length
                  ? {
                      referenceImages: req.references.map((r) => ({
                        dataBase64: r.bytesBase64,
                        mediaType: r.mediaType,
                      })),
                    }
                  : {}),
              },
            });
          });
        },
      },
    }),
    ttsProviderFactory: ({ turnToken, projectId, caller }) => ({
      generateTts(req, signal) {
        if (signal?.aborted) {
          const err = new Error("TTS generation cancelled");
          err.name = "AbortError";
          return Promise.reject(err);
        }
        const runId = randomUUID();
        return new Promise<TtsGenerationResult>((resolve, reject) => {
          const onAbort = () => {
            pendingTts.delete(runId);
            reject(signal?.reason ?? new DOMException("TTS generation cancelled", "AbortError"));
            try { post({ type: "cancel_tts_gen", runId }); } catch { /* bridge closed */ }
          };
          signal?.addEventListener("abort", onAbort, { once: true });
          pendingTts.set(runId, {
            resolve: (res) => {
              signal?.removeEventListener("abort", onAbort);
              resolve(res);
            },
            reject: (err) => {
              signal?.removeEventListener("abort", onAbort);
              reject(err);
            },
          });
          post({
            type: "run_tts_gen",
            runId,
            ...(turnToken ? { turnToken } : {}),
            params: {
              ...(projectId ? { projectId } : {}),
              ...(caller ? { caller } : {}),
              text: req.text,
              ...(req.providerId ? { providerId: req.providerId } : {}),
              ...(req.voice ? { voice: req.voice } : {}),
              ...(req.stylePrompt ? { stylePrompt: req.stylePrompt } : {}),
              ...(req.model ? { model: req.model } : {}),
              ...(req.speakers?.length ? { speakers: req.speakers } : {}),
              ...(req.idempotencyKey ? { idempotencyKey: req.idempotencyKey } : {}),
            },
          });
        });
      },
    }),
    ...(engineOptions ? { engineOptions } : {}),
    ...(enginesOptions ? { enginesOptions } : {}),
    ...(driveHelperPath ? { driveHelperPath } : {}),
    ...(externalStagingBaseDir ? { externalStagingBaseDir } : {}),
    ...(mediaJobsDbPath ? { mediaJobsDbPath } : {}),
    ...(studioSkillsDir ? { studioSkillsDir } : {}),
  });
  host.subscribe((ev) => {
    post({ type: "studio_event", payload: ev });
  });

  host.prewarmBlenderCapabilities();
  const closeBeforeExit = () => { void host.close().catch(() => {}); };

  const dispatchRpc = async (req: MainToWorkerRpcRequest): Promise<unknown> => {
    switch (req.method) {
      case "getHostStatus":
        return host.getHostStatus();
      case "createProject":
        return host.createProject(req.params as Parameters<StudioHost["createProject"]>[0]);
      case "openProject":
        return host.openProject(req.params as Parameters<StudioHost["openProject"]>[0]);
      case "shutdownHost":
        await host.close();
        process.off("beforeExit", closeBeforeExit);
        return { ok: true };
      case "closeProject":
        await host.closeProject();
        return { ok: true };
      case "ensureV1Bootstrapped":
        return host.ensureV1Bootstrapped(
          req.params as Parameters<StudioHost["ensureV1Bootstrapped"]>[0],
          { turnToken: req.id },
        );
      case "getProjectState":
        return host.getProjectState();
      case "startPreview":
        return host.startPreview(req.params as Parameters<StudioHost["startPreview"]>[0]);
      case "setPreviewGameServicesOrigin":
        return host.setPreviewGameServicesOrigin(req.params as Parameters<StudioHost["setPreviewGameServicesOrigin"]>[0]);
      case "stopPreview":
        await host.stopPreview();
        return { ok: true };
      case "startDraftPreview":
        return host.startDraftPreview(req.params as Parameters<StudioHost["startDraftPreview"]>[0]);
      case "settleDraftPreview":
        return host.settleDraftPreview(req.params as Parameters<StudioHost["settleDraftPreview"]>[0]);
      case "stopDraftPreview": {
        const stoppedActiveDraft = await host.stopDraftPreview(req.params as Parameters<StudioHost["stopDraftPreview"]>[0]);
        return { ok: true, stoppedActiveDraft };
      }
      case "startLanPreview":
        return host.startLanPreview(req.params as Parameters<StudioHost["startLanPreview"]>[0]);
      case "stopLanPreview":
        await host.stopLanPreview();
        return { ok: true };
      case "getLanPreviewStatus":
        return host.getLanPreviewStatus();
      case "submitTuningSave":
        return host.submitTuningSave(
          req.params as Parameters<StudioHost["submitTuningSave"]>[0],
          { turnToken: req.id },
        );
      case "previewTurnRestore":
        return host.previewTurnRestore(req.params as Parameters<StudioHost["previewTurnRestore"]>[0]);
      case "submitTurnRestore":
        return host.submitTurnRestore(req.params as Parameters<StudioHost["submitTurnRestore"]>[0]);
      case "submitRollback":
        return host.submitRollback(
          req.params as Parameters<StudioHost["submitRollback"]>[0],
          { turnToken: req.id },
        );
      case "importAndAdoptLocalAsset":
        return host.importAndAdoptLocalAsset(
          req.params as Parameters<StudioHost["importAndAdoptLocalAsset"]>[0],
          { turnToken: req.id },
        );
      case "adoptVerifiedAssetToSession":
        return host.adoptVerifiedAssetToSession(
          req.params as Parameters<StudioHost["adoptVerifiedAssetToSession"]>[0],
        );
      case "submitAgentTurn": {
        const { toolSurface, ...turn } = req.params as Parameters<StudioHost["submitAgentTurn"]>[0] & { toolSurface?: "unified" | "legacy" };
        return host.submitAgentTurn(turn, { turnToken: req.id, ...(toolSurface ? { toolSurface } : {}) });
      }
      case "submitPlanTurn": {
        const { toolSurface, ...turn } = req.params as Parameters<StudioHost["submitPlanTurn"]>[0] & { toolSurface?: "unified" | "legacy" };
        return host.submitPlanTurn(turn, { turnToken: req.id, ...(toolSurface ? { toolSurface } : {}) });
      }
      case "enhancePrompt": {
        const controller = new AbortController();
        const enhanceParams = req.params as Parameters<StudioHost["enhancePrompt"]>[0];
        const clientReqId =
          enhanceParams && typeof enhanceParams === "object" && typeof enhanceParams.requestId === "string"
            ? enhanceParams.requestId.trim() || undefined
            : undefined;
        activeEnhancePrompts.set(req.id, controller);
        if (clientReqId) activeEnhancePrompts.set(clientReqId, controller);
        try {
          return await host.enhancePrompt(
            enhanceParams,
            { signal: controller.signal, turnToken: req.id },
          );
        } finally {
          activeEnhancePrompts.delete(req.id);
          if (clientReqId) activeEnhancePrompts.delete(clientReqId);
        }
      }
      case "resetChatSession":
        return host.resetChatSession(req.params as Parameters<StudioHost["resetChatSession"]>[0]);
      case "compactChatSession":
        return host.compactChatSession(req.params as Parameters<StudioHost["compactChatSession"]>[0]);
      case "getChatHistory":
        return host.getChatHistory(req.params as Parameters<StudioHost["getChatHistory"]>[0]);
      case "playSessionAction": {
        const { agentRunId, ...args } = req.params as Omit<StudioPlaySessionActionRequest, "signal"> & { agentRunId: string };
        const playSession = pendingAgents.get(agentRunId)?.playSession;
        if (!playSession) throw new Error("Interactive play session requires an active editing turn");
        const controller = new AbortController();
        candidatePlaytests.set(req.id, controller);
        try {
          return await playSession({ ...args, signal: controller.signal });
        } finally {
          candidatePlaytests.delete(req.id);
        }
      }
      case "probeStageBlender": {
        const { agentRunId, jobId } = req.params as { agentRunId: string; jobId?: string };
        const probe = pendingAgents.get(agentRunId)?.probeStageBlender;
        if (!probe) throw new Error("Unauthorized Blender lease");
        return probe(jobId);
      }
      case "produceStageAsset": {
        const { agentRunId, spec } = req.params as {
          agentRunId: string;
          spec: Parameters<NonNullable<StudioCodingSessionFactoryParams["produceStageAsset"]>>[0];
        };
        const produce = pendingAgents.get(agentRunId)?.produceStageAsset;
        if (!produce) throw new Error("Stale or unauthorized stage asset request");
        return produce(spec);
      }
      case "playtestCandidateWorkspace": {
        const { agentRunId, ...args } = req.params as Omit<
          Parameters<StudioHost["playtestCandidateWorkspace"]>[0], "signal" | "onVerifiedEvidence"
        > & { agentRunId?: string };
        const playtestCandidate = agentRunId === undefined
          ? undefined
          : pendingAgents.get(agentRunId)?.playtestCandidate;
        if (agentRunId !== undefined && !playtestCandidate) {
          throw new Error("Candidate playtest requires an active editing turn");
        }
        const controller = new AbortController();
        candidatePlaytests.set(req.id, controller);
        try {
          const options = { ...args, signal: controller.signal };
          return await (playtestCandidate
            ? playtestCandidate(options)
            : host.playtestCandidateWorkspace(options));
        } finally {
          candidatePlaytests.delete(req.id);
        }
      }
      case "generateTitlePoster":
        return host.generateTitlePoster(req.params as Parameters<StudioHost["generateTitlePoster"]>[0]);
      case "generateAndAdoptAsset":
        return host.generateAndAdoptAsset(
          req.params as Parameters<StudioHost["generateAndAdoptAsset"]>[0],
          { turnToken: req.id },
        );
      case "produceUiSkin":
        return host.produceUiSkin(
          ProduceUiSkinRequestSchema.parse(req.params),
          { turnToken: req.id },
        );
      case "generateTtsAsset":
        return host.generateTtsAsset(
          req.params as Parameters<StudioHost["generateTtsAsset"]>[0],
          { turnToken: req.id },
        );
      case "processWorkspaceImage":
        return host.processWorkspaceImage(
          req.params as Parameters<StudioHost["processWorkspaceImage"]>[0],
          { turnToken: req.id },
        );
      case "checkWorkspacePixelArt":
        return host.checkWorkspacePixelArt(
          req.params as Parameters<StudioHost["checkWorkspacePixelArt"]>[0],
        );
      case "synthesizeProceduralAudio":
        return host.synthesizeProceduralAudio(
          req.params as Parameters<StudioHost["synthesizeProceduralAudio"]>[0],
          { turnToken: req.id },
        );
      case "checkLocal3dReference": return host.checkLocal3dReference(Local3dReferenceCheckSchema.parse(req.params));
      case "getLocal3dCapabilities": return host.getLocal3dCapabilities(Local3dCapabilityRequestSchema.parse(req.params));
      case "resolveModelSource": return host.resolveModelSource(ResolveModelSourceRequestSchema.parse(req.params));
      case "startLocal3d": {
        const request = Local3dWorkerStartSchema.parse(req.params);
        const result = host.startLocal3d(request);
        if (runningLocal3d.has(result.jobId)) starts.set(req.id, { projectId: request.projectId, sessionId: request.sessionId, jobId: result.jobId });
        return result;
      }
      case "readLocal3d": return host.readLocal3d(ReadLocal3dRequestSchema.parse(req.params));
      case "readLocal3dOriginal": return host.readLocal3dOriginal(ReadLocal3dOriginalRequestSchema.parse(req.params));
      case "prepareLocal3dSlotPreview": return host.prepareLocal3dSlotPreview(PrepareLocal3dSlotPreviewRequestSchema.parse(req.params));
      case "cancelLocal3d": return host.cancelLocal3d(CancelLocal3dRequestSchema.parse(req.params));
      case "discardLocal3d": return host.discardLocal3d(DiscardLocal3dRequestSchema.parse(req.params));
      case "adoptLocal3d": return host.adoptLocal3d(AdoptLocal3dRequestSchema.parse(req.params));
      case "undoLocal3dSlotReplace": return host.undoLocal3dSlotReplace(UndoLocal3dSlotReplaceRequestSchema.parse(req.params));
      case "generateProcedural3DProp":
        return host.generateProcedural3DProp(
          req.params as Parameters<StudioHost["generateProcedural3DProp"]>[0],
          { turnToken: req.id },
        );
      case "convertBlendToGlb":
        return host.convertBlendToGlb(req.params as Parameters<StudioHost["convertBlendToGlb"]>[0]);
      case "useAssetFromLibrary":
        return host.useAssetFromLibrary(req.params as Parameters<StudioHost["useAssetFromLibrary"]>[0]);
      case "adoptInlineGeneratedImage":
        return host.adoptInlineGeneratedImage(
          req.params as Parameters<StudioHost["adoptInlineGeneratedImage"]>[0],
          { turnToken: req.id },
        );
      case "updateLockedRules":
        return host.updateLockedRules(
          req.params as Parameters<StudioHost["updateLockedRules"]>[0],
          { turnToken: req.id },
        );
      case "updateArtDirection":
        return host.updateArtDirection(
          req.params as Parameters<StudioHost["updateArtDirection"]>[0],
          { turnToken: req.id },
        );
      case "listProjectSkills":
        return host.listProjectSkills(
          req.params as Parameters<StudioHost["listProjectSkills"]>[0],
        );
      case "saveProjectSkill":
        return host.saveProjectSkill(
          req.params as Parameters<StudioHost["saveProjectSkill"]>[0],
        );
      case "deleteProjectSkill":
        return host.deleteProjectSkill(
          req.params as Parameters<StudioHost["deleteProjectSkill"]>[0],
        );
      case "cancelActiveTurn":
        return host.cancelActiveTurn(
          req.params as Parameters<StudioHost["cancelActiveTurn"]>[0],
        );
      case "pauseCreationJob":
        return host.pauseCreationJob(
          req.params as Parameters<StudioHost["pauseCreationJob"]>[0],
        );
      case "resumeCreationJob":
        return host.resumeCreationJob(
          req.params as Parameters<StudioHost["resumeCreationJob"]>[0],
        );
      case "cancelCreationJob":
        return host.cancelCreationJob(
          req.params as Parameters<StudioHost["cancelCreationJob"]>[0],
        );
      case "getCreationJobProgress":
        return host.getCreationJobProgress(
          req.params as Parameters<StudioHost["getCreationJobProgress"]>[0],
        );
      case "runFullShipVerification":
        return host.runFullShipVerification(
          req.params as Parameters<StudioHost["runFullShipVerification"]>[0],
          { turnToken: req.id },
        );
      case "getShareSummary": {
        const raw = (req.params ?? {}) as Record<string, unknown>;
        const configuredDeployProviders = Array.isArray(raw.configuredDeployProviders)
          ? raw.configuredDeployProviders.filter((id): id is string => typeof id === "string")
          : undefined;
        const { configuredDeployProviders: _omit, ...rest } = raw;
        return host.getShareSummary(
          rest as Parameters<StudioHost["getShareSummary"]>[0],
          configuredDeployProviders ? { configuredDeployProviders } : undefined,
        );
      }
      case "getEnginePlugins":
        return host.getEnginePlugins();
      case "setEnginePluginEnabled":
        return host.setEnginePluginEnabled(
          req.params as Parameters<StudioHost["setEnginePluginEnabled"]>[0],
        );
      case "getOnboardingCapabilities":
        return host.getOnboardingCapabilities(
          req.params as Parameters<StudioHost["getOnboardingCapabilities"]>[0],
        );
      case "getRevisionEvidence":
        return host.getRevisionEvidence(
          req.params as Parameters<StudioHost["getRevisionEvidence"]>[0],
        );
      case "getRevisionSummary":
        return host.getRevisionSummary(
          req.params as Parameters<StudioHost["getRevisionSummary"]>[0],
        );
      case "getTurnChangesSummary":
        return host.getTurnChangesSummary(
          req.params as Parameters<StudioHost["getTurnChangesSummary"]>[0],
        );
      case "exportRevisionZip":
        return host.exportRevisionZip(req.params as Parameters<StudioHost["exportRevisionZip"]>[0]);
      case "exportSingleFileHtml":
        return host.exportSingleFileHtml(
          req.params as Parameters<StudioHost["exportSingleFileHtml"]>[0],
        );
      case "exportSourceZip":
        return host.exportSourceZip(req.params as Parameters<StudioHost["exportSourceZip"]>[0]);
      case "platformExport": return host.platformExport(req.params as Parameters<StudioHost["platformExport"]>[0], miniAdapters);
      case "exportTargetPackage": {
        const raw = req.params as Record<string, unknown> | undefined;
        if (raw && typeof raw.authorizedExportRoot === "string") {
          const { authorizedExportRoot, ...rest } = raw;
          return host.exportTargetPackage(
            rest as Parameters<StudioHost["exportTargetPackage"]>[0],
            authorizedExportRoot,
          );
        }
        return host.exportTargetPackage(
          req.params as Parameters<StudioHost["exportTargetPackage"]>[0],
        );
      }
      case "checkGodotDesktopTemplates": {
        const { executablePin, ...rest } = req.params as Parameters<StudioHost["checkGodotDesktopTemplates"]>[0] & {
          executablePin: Parameters<StudioHost["checkGodotDesktopTemplates"]>[1];
        };
        return host.checkGodotDesktopTemplates(rest, executablePin);
      }
      case "exportGodotDesktop": {
        const { executablePin, authorizedExportRoot, ...rest } = req.params as Parameters<StudioHost["exportGodotDesktop"]>[0] & {
          executablePin: Parameters<StudioHost["exportGodotDesktop"]>[2];
          authorizedExportRoot?: string;
        };
        return host.exportGodotDesktop(rest, authorizedExportRoot, executablePin);
      }
      case "readSealedArtifactEntries":
        return host.readSealedArtifactEntries(
          req.params as Parameters<StudioHost["readSealedArtifactEntries"]>[0],
        );
      case "resolveCloudCover":
        return host.resolveCloudCover(req.params as Parameters<StudioHost["resolveCloudCover"]>[0]);
      case "prepareSealedArtifactForCloudPublish": {
        const { publishOpId, ...target } = req.params as Parameters<StudioHost["prepareSealedArtifactForCloudPublish"]>[0] & { publishOpId: string };
        const controller = new AbortController();
        publishPrepares.set(req.id, { publishOpId, controller });
        try {
          return await host.prepareSealedArtifactForCloudPublish(target, controller.signal);
        } finally {
          publishPrepares.delete(req.id);
        }
      }
      case "markRevisionPublished": {
        const { expectedTargetKey, ...target } = req.params as Parameters<StudioHost["markRevisionPublished"]>[0] &
          { expectedTargetKey?: string };
        return host.markRevisionPublished(target, expectedTargetKey);
      }
      case "manageProjectExtension":
        return host.manageProjectExtension(req.params as Parameters<StudioHost["manageProjectExtension"]>[0]);
      case "listInstalledPlugins":
        return host.listInstalledPlugins(
          req.params as Parameters<StudioHost["listInstalledPlugins"]>[0],
        );
      case "duplicateProject":
        return host.duplicateProject(req.params as Parameters<StudioHost["duplicateProject"]>[0]);
      case "listWorkspaceFiles":
        return host.listWorkspaceFiles(req.params as Parameters<StudioHost["listWorkspaceFiles"]>[0]);
      case "readWorkspaceFile":
        return host.readWorkspaceFile(req.params as Parameters<StudioHost["readWorkspaceFile"]>[0]);
      case "readWorkspaceMediaAsset":
        return host.readWorkspaceMediaAsset(
          req.params as Parameters<StudioHost["readWorkspaceMediaAsset"]>[0],
        );
      case "submitManualFileEdit":
        return host.submitManualFileEdit(
          req.params as Parameters<StudioHost["submitManualFileEdit"]>[0],
        );
      case "resolveExternalWorkspaceChanges":
        return host.resolveExternalWorkspaceChanges(
          req.params as Parameters<StudioHost["resolveExternalWorkspaceChanges"]>[0],
        );
      case "renameProject": {
        const raw = req.params as Record<string, unknown> | undefined;
        if (raw && typeof raw === "object" && typeof raw.workspaceDir === "string") {
          const status = await host.getHostStatus();
          if (status.activeWorkspaceDir) {
            const norm = (p: string) =>
              process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p);
            if (norm(status.activeWorkspaceDir) === norm(raw.workspaceDir)) {
              throw new Error("Target project is currently open; use active project rename");
            }
          }
          return renameInactiveProjectAtDirOp(
            raw as unknown as RenameInactiveProjectRequest,
            driveHelperPath ? { driveHelperPath } : undefined,
          );
        }
        return host.renameProject(req.params as Parameters<StudioHost["renameProject"]>[0]);
      }
      case "getProjectStorageStats":
        return host.getProjectStorageStats(
          req.params as Parameters<StudioHost["getProjectStorageStats"]>[0],
        );
      case "pruneProjectCache":
        return host.pruneProjectCache(
          req.params as Parameters<StudioHost["pruneProjectCache"]>[0],
        );
      case "setGodotPath": {
        const p = (req.params ?? {}) as { godotPath?: string | null; templatesFolder?: string | null };
        host.setGodotPath(p.godotPath ?? undefined, p.templatesFolder ?? undefined);
        return { ok: true };
      }
      case "getCreatorSessionState":
        return host.getCreatorSessionState(
          req.params as Parameters<StudioHost["getCreatorSessionState"]>[0],
        );
      case "dispatchEditCommand":
        return host.dispatchEditCommand(
          req.params as Parameters<StudioHost["dispatchEditCommand"]>[0],
        );
      case "ackStageRevision":
        return host.ackStageRevision(
          req.params as Parameters<StudioHost["ackStageRevision"]>[0],
        );
      case "undoEditCommand":
        return host.undoEditCommand(
          req.params as Parameters<StudioHost["undoEditCommand"]>[0],
        );
      case "redoEditCommand":
        return host.redoEditCommand(
          req.params as Parameters<StudioHost["redoEditCommand"]>[0],
        );
      case "createCreatorCheckpoint":
        return host.createCreatorCheckpoint(
          req.params as Parameters<StudioHost["createCreatorCheckpoint"]>[0],
        );
      case "resolveDeclaredNaturalLanguageEdit":
        return host.resolveDeclaredNaturalLanguageEdit(
          req.params as Parameters<StudioHost["resolveDeclaredNaturalLanguageEdit"]>[0],
        );
      case "planFastFirstPlayable":
        return host.planFastFirstPlayable(
          req.params as Parameters<StudioHost["planFastFirstPlayable"]>[0],
        );
      case "listArtRecipes":
        return host.listArtRecipes();
      case "applyArtRecipe":
        return host.applyArtRecipe(
          req.params as Parameters<StudioHost["applyArtRecipe"]>[0],
        );
      case "runFeelABReplay":
        return host.runFeelABReplay(
          req.params as Parameters<StudioHost["runFeelABReplay"]>[0],
        );
      case "getQualificationReport":
        return host.getQualificationReport(
          req.params as Parameters<StudioHost["getQualificationReport"]>[0],
        );
      case "listExportTargetsGrouped":
        return host.listExportTargetsGrouped(
          req.params as Parameters<StudioHost["listExportTargetsGrouped"]>[0],
        );
      case "createStatefulShareBundle": {
        const raw = (req.params ?? {}) as Record<string, unknown>;
        const configuredDeployProviders = Array.isArray(raw.configuredDeployProviders)
          ? raw.configuredDeployProviders.filter((id): id is string => typeof id === "string")
          : undefined;
        const { configuredDeployProviders: _omit, ...rest } = raw;
        return host.createStatefulShareBundle(
          rest as Parameters<StudioHost["createStatefulShareBundle"]>[0],
          configuredDeployProviders ? { configuredDeployProviders } : undefined,
        );
      }
      case "importShareFeedback":
        return host.importShareFeedback(
          req.params as Parameters<StudioHost["importShareFeedback"]>[0],
        );
      case "auditEnvironment":
        return runEnvAndSqliteAudit();
      default:
        throw new Error(`Unknown StudioHost worker method: ${String((req as { method?: unknown }).method)}`);
    }
  };

  port.on("message", (event) => {
    if (disconnected) return;
    const msg = event.data as MainToWorkerMessage;
    if (!msg || typeof msg !== "object") return;

    if (msg.type === "cancel_local_3d_start") {
      const job = starts.get(msg.rpcId);
      if (job) void host.cancelLocal3d(job).catch(() => {});
      return;
    }
    if (msg.type === "local_3d_model") {
      modelProbes.get(msg.requestId)?.(msg.model);
      return;
    }
    if (msg.type === "visual_review_heartbeat") {
      pendingReviews.get(msg.requestId)?.heartbeat();
      return;
    }
    if (msg.type === "visual_review_result") {
      pendingReviews.get(msg.requestId)?.settle(msg.response, msg.diagnostic, msg.usage);
      return;
    }
    if (msg.type === "play_session_result") {
      pendingPlaySessions.get(msg.runId)?.resolve(msg.result);
      return;
    }
    if (msg.type === "play_session_error") {
      const err = new Error(msg.message);
      err.name = msg.name;
      pendingPlaySessions.get(msg.runId)?.reject(err);
      return;
    }
    if (msg.type === "play_session_closed") {
      interactiveSessionIds.delete(msg.sessionId);
      host.schedulePlaySessionTmpCleanup(msg.sessionId);
      return;
    }

    if (msg.type === "cancel_candidate_playtest") {
      candidatePlaytests.get(msg.playtestRunId)?.abort();
      return;
    }

    if (msg.type === "cancel_enhance_prompt") {
      activeEnhancePrompts.get(msg.enhanceRunId)?.abort();
      return;
    }

    if (msg.type === "cancel_publish_prepare") {
      const task = publishPrepares.get(msg.rpcId);
      if (task?.publishOpId === msg.publishOpId) task.controller.abort();
      return;
    }
    if (msg.type === "playtest_result" || msg.type === "boot_result") {
      const p = pendingPlaytests.get(msg.runId);
      if (p) {
        pendingPlaytests.delete(msg.runId);
        p.resolve(msg.type === "boot_result" ? msg.observation : msg.evidence);
      }
      return;
    }

    if (msg.type === "playtest_error") {
      const p = pendingPlaytests.get(msg.runId);
      if (p) {
        pendingPlaytests.delete(msg.runId);
        const err = new Error(msg.message);
        err.name = msg.name || "Error";
        p.reject(err);
      }
      return;
    }

    if (msg.type === "shared_verification_env_result") {
      const p = pendingSharedVerificationEnv.get(msg.runId);
      if (p) {
        pendingSharedVerificationEnv.delete(msg.runId);
        p.resolve(msg.profile);
      }
      return;
    }

    if (msg.type === "shared_verification_result") {
      const p = pendingSharedVerificationRuns.get(msg.runId);
      if (p) {
        pendingSharedVerificationRuns.delete(msg.runId);
        p.resolve(msg.observations);
      }
      return;
    }

    if (msg.type === "shared_verification_error") {
      const envPending = pendingSharedVerificationEnv.get(msg.runId);
      if (envPending) {
        pendingSharedVerificationEnv.delete(msg.runId);
        const err = new Error(msg.message);
        err.name = msg.name || "Error";
        envPending.reject(err);
        return;
      }
      const runPending = pendingSharedVerificationRuns.get(msg.runId);
      if (runPending) {
        pendingSharedVerificationRuns.delete(msg.runId);
        const err = new Error(msg.message);
        err.name = msg.name || "Error";
        runPending.reject(err);
      }
      return;
    }

    if (msg.type === "agent_event") {
      pendingAgents.get(msg.runId)?.onEvent?.(msg.event);
      return;
    }

    if (msg.type === "agent_stage_receipt") {
      pendingAgents.get(msg.runId)?.onStageReceipt?.(msg.receipt);
      return;
    }

    if (msg.type === "agent_result") {
      const p = pendingAgents.get(msg.runId);
      if (p) {
        pendingAgents.delete(msg.runId);
        p.resolve(msg.result);
      }
      return;
    }

    if (msg.type === "agent_error") {
      const p = pendingAgents.get(msg.runId);
      if (p) {
        pendingAgents.delete(msg.runId);
        if (msg.modelFailure !== undefined) {
          const parsed = Local3dModelFailureSchema.safeParse(msg.modelFailure);
          p.reject(new Local3dModelError(parsed.success ? parsed.data : { modelSubreason: "provider_error" }));
          return;
        }
        const err = new Error(msg.message);
        err.name = msg.name || "Error";
        p.reject(err);
      }
      return;
    }

    if (msg.type === "image_gen_result") {
      const p = pendingImages.get(msg.runId);
      if (p) {
        pendingImages.delete(msg.runId);
        p.resolve({
          bytesBase64: msg.bytesBase64,
          mediaType: msg.mediaType,
          provider: msg.provider,
          model: msg.model,
          costUsd: msg.costUsd,
          ...(msg.providerJobId ? { providerJobId: msg.providerJobId } : {}),
        });
      }
      return;
    }

    if (msg.type === "image_gen_recovered") {
      pendingImageRecovery.get(msg.runId)?.resolve(msg.result);
      return;
    }

    if (msg.type === "image_gen_error") {
      const p = pendingImages.get(msg.runId) ?? pendingImageRecovery.get(msg.runId);
      if (p) {
        pendingImages.delete(msg.runId);
        const err = new Error(msg.message);
        err.name = msg.name || "Error";
        p.reject(err);
      }
      return;
    }

    if (msg.type === "tts_gen_result") {
      const p = pendingTts.get(msg.runId);
      if (p) {
        pendingTts.delete(msg.runId);
        p.resolve({
          bytesBase64: msg.bytesBase64,
          mediaType: msg.mediaType,
          sampleRate: msg.sampleRate,
          durationSec: msg.durationSec,
          provider: msg.provider,
          model: msg.model,
          voice: msg.voice,
          costUsd: msg.costUsd,
        });
      }
      return;
    }

    if (msg.type === "tts_gen_error") {
      const p = pendingTts.get(msg.runId);
      if (p) {
        pendingTts.delete(msg.runId);
        const err = new Error(msg.message);
        err.name = msg.name || "Error";
        p.reject(err);
      }
      return;
    }

    if (msg.type === "rpc_request") {
      void dispatchRpc(msg)
        .then((result) => {
          post({ type: "rpc_response", id: msg.id, ok: true, result });
        })
        .catch((err) => {
          const e = err instanceof Error ? err : new Error(String(err));
          const code = (e as { code?: string }).code;
          post({
            type: "rpc_response",
            id: msg.id,
            ok: false,
            error: {
              name: e.name,
              message: e.message,
              ...(typeof code === "string" ? { code } : {}),
            },
          });
        });
    }
  });

  port.once?.("close", () => {
    disconnected = true;
    const error = new Error("Desktop session disconnected");
    for (const controller of candidatePlaytests.values()) controller.abort(error);
    for (const controller of activeEnhancePrompts.values()) controller.abort(error);
    for (const settle of modelProbes.values()) settle();
    for (const prepare of publishPrepares.values()) prepare.controller.abort(error);
    for (const entry of [...pendingReviews.values()]) entry.disconnect();
    for (const pending of [pendingAgents, pendingPlaytests, pendingImages, pendingImageRecovery,
      pendingTts, pendingSharedVerificationEnv, pendingSharedVerificationRuns, pendingPlaySessions]) {
      for (const request of pending.values()) request.reject(error);
      pending.clear();
    }
    closeBeforeExit();
  });
  port.start();
  process.once("beforeExit", closeBeforeExit);
  post({ type: "worker_ready", pid: process.pid });
}

if ((process as unknown as { parentPort?: ParentPortLike }).parentPort) startWorker();

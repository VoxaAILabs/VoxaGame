import { describe, expect, it, vi } from "vitest";
import {
  StudioBuildSchema,
  type ModelAdapterCapabilities,
  type PlayMountConfig,
  type StudioBuild,
  type StudioForkResponse,
  type StudioJob,
  type StudioProject,
  type StudioRevision,
} from "@pressmake/cloud-contract";
import {
  failureFixtures,
  starterManifests,
  studioStarts,
} from "@pressmake/cloud-contract/fixtures/web-studio-fixtures";
import type {
  StudioDiagnosticReceipt,
  StudioFrameCapture,
  StudioProgress,
} from "@pressmake/protocol/studio";
import type { StudioTransport } from "../src/index.js";
import {
  StudioTransportError,
  STUDIO_MODEL_PRESETS,
  buildComparisonSideFromBuild,
  containsLeakedInternalPath,
  createCloudStudioTransport,
  createDesktopStudioTransport,
  createStudioRuntime,
  deriveInstantStudioTitle,
  evaluatePairedComparison,
  extractOriginFromPreviewUrl,
  parseStrictPreviewTargetOrigin,
  sanitizeUserFacingText,
  type DesktopStudioIpcBridge,
} from "../src/runtime/index.js";

const DIGEST_A = "a".repeat(64);
const DIGEST_B = "b".repeat(64);
const DIGEST_C = "c".repeat(64);
const DIGEST_D = "d".repeat(64);
const PRIVATE_HOST = failureFixtures.expiredPreview.grant.host;
const PRIVATE_PREVIEW_ORIGIN = `https://${PRIVATE_HOST}`;
const PRIVATE_PREVIEW_URL = `${PRIVATE_PREVIEW_ORIGIN}/index.html`;
const FUTURE_EXPIRES = "2099-01-01T00:00:00Z";

function makeJob(overrides: Partial<StudioJob> = {}): StudioJob {
  return {
    jobId: "job_1",
    projectId: "proj_1",
    userId: "user_1",
    commandId: "cmd_1",
    payloadDigest: DIGEST_A,
    baseRevision: 0,
    kind: "author",
    stage: "plan",
    status: "running",
    leaseOwner: "runner_1",
    leaseExpiresAt: FUTURE_EXPIRES,
    generation: 1,
    checkpointDigest: null,
    cancelledAt: null,
    claimableAt: "2026-12-20T12:00:00Z",
    lastSeq: 0,
    ...overrides,
  };
}

function makeProject(overrides: Partial<StudioProject> = {}): StudioProject {
  return {
    projectId: "proj_1",
    ownerId: "user_1",
    engine: "phaser-2d",
    currentRevision: 1,
    bestRevision: 1,
    revisionCount: 1,
    writerJobId: null,
    generation: 1,
    source: null,
    createdAt: "2026-12-20T12:00:00Z",
    updatedAt: "2026-12-20T12:00:05Z",
    ...overrides,
  };
}

function makeRevision(revision: number, overrides: Partial<StudioRevision> = {}): StudioRevision {
  return {
    projectId: "proj_1",
    revision,
    parentRevision: revision > 1 ? revision - 1 : null,
    jobId: `job_${revision}`,
    briefDigest: DIGEST_A,
    constraintsDigest: DIGEST_A,
    sourceManifestDigest: DIGEST_A,
    assetManifestDigest: DIGEST_B,
    configDigest: DIGEST_C,
    createdAt: "2026-12-20T12:00:05Z",
    ...overrides,
  };
}

function makeBuild(buildId: string, revision: number, artifactDigest: string): StudioBuild {
  return StudioBuildSchema.parse({
    buildId,
    projectId: "proj_1",
    revision,
    sourceManifestDigest: DIGEST_A,
    compilerDigest: DIGEST_B,
    dependencyLock: DIGEST_C,
    runtimeVersion: "1.0.0",
    overlayDigest: DIGEST_A,
    publishConfigDigest: DIGEST_B,
    policyVersion: "1",
    artifactDigest,
    kind: "preview",
    status: "sealed",
  });
}

function makeMountConfig(buildId: string, artifactDigest: string, mountId: string, generation: number): PlayMountConfig {
  return {
    identity: { buildId, artifactDigest, mountId, generation },
    contractVersion: 1,
    challenge: "z".repeat(32),
    muted: true,
    inputOwner: false,
  };
}

function createMockTransport(overrides: Partial<StudioTransport> = {}): {
  transport: StudioTransport;
  mocks: {
    start: ReturnType<typeof vi.fn>;
    fork: ReturnType<typeof vi.fn>;
    project: ReturnType<typeof vi.fn>;
    revision: ReturnType<typeof vi.fn>;
    edit: ReturnType<typeof vi.fn>;
    progress: ReturnType<typeof vi.fn>;
    cancel: ReturnType<typeof vi.fn>;
    preview: ReturnType<typeof vi.fn>;
    revoke: ReturnType<typeof vi.fn>;
    capture: ReturnType<typeof vi.fn>;
    diagnose: ReturnType<typeof vi.fn>;
  };
} {
  let mountSeq = 0;
  const mocks = {
    start: vi.fn(async (input) => makeJob({ commandId: input.commandId })),
    fork: vi.fn(async (input): Promise<StudioForkResponse> => ({
      projectId: "proj_remix_1",
      revision: 1,
      sourceReleaseId: input.releaseId,
      sourceManifestDigest: input.expectedManifestDigest,
    })),
    project: vi.fn(async (projectId) => makeProject({ projectId })),
    revision: vi.fn(async (projectId, revision) => makeRevision(revision, { projectId })),
    edit: vi.fn(async (input) =>
      makeJob({
        jobId: `job_edit_${input.commandId}`,
        projectId: input.projectId,
        commandId: input.commandId,
        baseRevision: input.baseRevision,
        status: "succeeded",
        stage: "done",
        lastSeq: 1,
      }),
    ),
    progress: vi.fn(async function* (jobId: string, afterSeq: number): AsyncIterable<StudioProgress> {
      yield {
        type: "event",
        data: {
          jobId,
          seq: afterSeq + 1,
          kind: "mount",
          status: "running",
          stage: "preview",
          at: "2026-12-20T12:00:02Z",
          revision: 1,
          buildId: "build_1",
          usage: { unit: "credits", amount: 3 },
        },
      };
      yield {
        type: "event",
        data: {
          jobId,
          seq: afterSeq + 2,
          kind: "terminal",
          status: "succeeded",
          stage: "done",
          at: "2026-12-20T12:00:05Z",
          revision: 1,
          buildId: "build_1",
        },
      };
    }),
    cancel: vi.fn(async () => {}),
    preview: vi.fn(async (buildId: string) => {
      mountSeq += 1;
      const rev = buildId === "build_2" ? 2 : 1;
      const digest = buildId === "build_2" ? DIGEST_B : starterManifests[0].artifactDigest;
      return {
        build: makeBuild(buildId, rev, digest),
        mount: makeMountConfig(buildId, digest, `mount_${mountSeq}`, mountSeq),
        url: PRIVATE_PREVIEW_URL,
        expiresAt: FUTURE_EXPIRES,
      };
    }),
    revoke: vi.fn(async () => {}),
    capture: vi.fn(async () => {}),
    diagnose: vi.fn(async () => {}),
  };

  const transport: StudioTransport = {
    mode: "cloud",
    start: mocks.start,
    fork: mocks.fork,
    project: mocks.project,
    revision: mocks.revision,
    edit: mocks.edit,
    progress: mocks.progress,
    cancel: mocks.cancel,
    preview: mocks.preview,
    revoke: mocks.revoke,
    capture: mocks.capture,
    diagnose: mocks.diagnose,
    ...overrides,
  };

  return { transport, mocks };
}

describe("Shared Studio Runtime — 3 entrypoints, titles & 5-way version tracking", () => {
  it("handles blank 1-sentence start with immediate local title, editable header, and zero blocking wait", async () => {
    const blankStart = studioStarts[0];
    let resolveStart!: (job: StudioJob) => void;
    const { transport, mocks } = createMockTransport({
      start: vi.fn(() => new Promise<StudioJob>((resolve) => {
        resolveStart = resolve;
      })),
    });

    const runtime = createStudioRuntime({ transport, reconnectDelayMs: 0 });
    const startPromise = runtime.startBlank({
      prompt: 'Please make a 2D game called "Rooftop Fox" where a fox jumps across rooftops.',
      engine: blankStart.engine,
      commandId: blankStart.commandId,
    });

    // Immediate local title is available BEFORE transport.start even resolves!
    expect(runtime.getSnapshot().title).toBe("Rooftop Fox");
    expect(runtime.getSnapshot().titleSource).toBe("auto");
    expect(runtime.getSnapshot().originKind).toBe("blank");
    expect(runtime.getSnapshot().logsExpanded).toBe(false);

    // User can edit the header immediately and manual rename wins over auto-title.
    expect(runtime.renameTitle("Fox Dash Deluxe")).toEqual({ ok: true, title: "Fox Dash Deluxe" });
    expect(runtime.getSnapshot().title).toBe("Fox Dash Deluxe");
    expect(runtime.getSnapshot().titleSource).toBe("manual");

    resolveStart(makeJob({ commandId: blankStart.commandId }));
    await startPromise;

    const snap = runtime.getSnapshot();
    expect(snap.originalRevision).toBe(1);
    expect(snap.draftRevision).toBe(1);
    expect(snap.bestRevisionId).toBe(1);
    expect(snap.activePreviewBuildId).toBe("build_1");
    expect(snap.publishedReleaseId).toBeNull();
    expect(snap.usageByUnit).toEqual({ credits: 3 });

    // Publish tracks publishedReleaseId independently from draft/best/preview.
    runtime.recordPublishedRelease({
      releaseId: starterManifests[0].releaseId,
      shareUrl: `https://play.bigsmart.cc/g/${starterManifests[0].releaseId}`,
      revision: 1,
    });
    expect(runtime.getSnapshot().publishedReleaseId).toBe(starterManifests[0].releaseId);
    expect(mocks.cancel).not.toHaveBeenCalled();
    runtime.dispose();
  });

  it("handles official template start cleanly through the shared revision pipeline", async () => {
    const tplStart = studioStarts[1];
    const { transport, mocks } = createMockTransport();
    const runtime = createStudioRuntime({ transport, reconnectDelayMs: 0 });

    await runtime.startTemplate({
      templateId: tplStart.templateId,
      templateVersion: tplStart.templateVersion,
      title: "Pixel Dash",
      engine: "phaser-2d",
      commandId: tplStart.commandId,
    });

    expect(mocks.start).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "template",
        templateId: "pixel-dash",
        templateVersion: "7a2fc94a",
        commandId: "template1",
      }),
      expect.any(AbortSignal),
    );
    expect(runtime.getSnapshot()).toMatchObject({
      originKind: "template",
      title: "Pixel Dash",
      originalRevision: 1,
      bestRevisionId: 1,
      activePreviewBuildId: "build_1",
    });
    runtime.dispose();
  });

  it("keeps GET remix provenance completely side-effect-free and executes POST fork idempotently once on explicit click", async () => {
    const remixStart = studioStarts[2];
    const { transport, mocks } = createMockTransport();
    const runtime = createStudioRuntime({ transport, reconnectDelayMs: 0 });

    // Phase 1: GET /create?remix=<releaseId> prepares provenance with ZERO mutations or charges.
    runtime.prepareRemix({
      releaseId: remixStart.releaseId,
      title: "Pixel Dash",
      attribution: "Voxa Official",
      engine: "phaser-2d",
      expectedManifestDigest: remixStart.expectedManifestDigest,
      allowed: true,
      editableSnapshot: true,
      contextualPromptStarter: "Keep the rooftop jumps and add golden wind rings.",
    });

    expect(mocks.fork).not.toHaveBeenCalled();
    expect(mocks.start).not.toHaveBeenCalled();
    expect(mocks.edit).not.toHaveBeenCalled();
    expect(runtime.getSnapshot().remixForkStatus).toBe("ready");
    expect(runtime.getSnapshot().projectId).toBeNull();

    // Phase 2: Explicit click triggers idempotent POST fork; concurrent double-click executes ONCE.
    const [first, second] = await Promise.all([
      runtime.confirmRemixFork({ commandId: remixStart.commandId, initialBuildId: "build_1" }),
      runtime.confirmRemixFork({ commandId: remixStart.commandId, initialBuildId: "build_1" }),
    ]);
    const third = await runtime.confirmRemixFork({ commandId: remixStart.commandId });

    expect(mocks.fork).toHaveBeenCalledTimes(1);
    expect(mocks.fork).toHaveBeenCalledWith(
      {
        commandId: remixStart.commandId,
        releaseId: remixStart.releaseId,
        expectedManifestDigest: remixStart.expectedManifestDigest,
      },
      expect.any(AbortSignal),
    );
    expect(first).toEqual(second);
    expect(third.projectId).toBe(first.projectId);
    expect(runtime.getSnapshot()).toMatchObject({
      projectId: "proj_remix_1",
      remixForkStatus: "forked",
      originalRevision: 1,
      draftRevision: 1,
      bestRevisionId: 1,
      activePreviewBuildId: "build_1",
    });

    // Supports full free-code editing from message #1!
    await runtime.submitPrompt("Rewrite player gravity and add wall-slide physics in PlayerController.");
    expect(mocks.edit).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "proj_remix_1",
        baseRevision: 1,
        change: expect.objectContaining({
          kind: "prompt",
          prompt: "Rewrite player gravity and add wall-slide physics in PlayerController.",
        }),
      }),
      expect.any(AbortSignal),
    );
    runtime.dispose();
  });
});

describe("Shared Studio Runtime — SSE monotonic seq resume & HTTP snapshot fallback", () => {
  it.each(["waiting_decision", "pending_reconciliation"])("pauses a parked %s snapshot until explicitly resumed", async stage => {
    const progress = vi.fn(async function* (jobId: string): AsyncIterable<StudioProgress> {
      yield { type: "snapshot", data: { jobId, seq: 11, status: "waiting", stage, at: "2026-12-20T12:00:01Z" } };
    });
    const { transport, mocks } = createMockTransport({ progress });
    const runtime = createStudioRuntime({ transport, reconnectDelayMs: 0 });
    await runtime.attachToJob(makeJob());
    expect(runtime.getSnapshot().activeJob).toMatchObject({ stage, lastSeq: 11, status: "waiting", streamMode: "idle" });
    expect(runtime.getSnapshot().technicalLogs).toHaveLength(1);
    expect(progress).toHaveBeenCalledTimes(1);
    await runtime.attachToJob(makeJob({ status: "waiting", stage, lastSeq: 11 }));
    expect(progress).toHaveBeenCalledTimes(1);
    await runtime.cancelActiveJob();
    expect(mocks.cancel).toHaveBeenCalledOnce();
    runtime.dispose();
  });

  it("stops after a pruned cursor returns a waiting snapshot, including on transports with job lookup", async () => {
    const progress = vi.fn(async function* (): AsyncIterable<StudioProgress> {
      throw new StudioTransportError("Cursor pruned", { code: "CURSOR_PRUNED", status: 410 });
    });
    const { transport } = createMockTransport({ progress, job: async () => makeJob() });
    const runtime = createStudioRuntime({ transport, fetchProgressSnapshot: async jobId => ({
      type: "snapshot", data: { jobId, seq: 11, status: "waiting", stage: "pending_reconciliation", at: "2026-12-20T12:00:01Z" },
    }) });
    await runtime.attachToJob(makeJob());
    expect(progress).toHaveBeenCalledOnce();
    expect(runtime.getSnapshot().activeJob?.streamMode).toBe("idle");
    runtime.dispose();
  });

  it("honors retry on finite SSE pages without reporting disconnects and stops on the parked event", async () => {
    vi.useFakeTimers();
    const event = { type: "event", data: { jobId: "job_1", seq: 11, kind: "checkpoint", status: "waiting",
      stage: "pending_reconciliation", at: "2026-12-20T12:00:01Z" } };
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("retry: 5000\n\n"))
      .mockResolvedValueOnce(new Response("retry: 1500\n\ndata: " + JSON.stringify(event) + "\n\n"));
    const transport = createCloudStudioTransport({ baseOrigin: "https://play.bigsmart.cc", fetchImpl });
    const runtime = createStudioRuntime({ transport });
    try {
      const attached = runtime.attachToJob(makeJob());
      await vi.advanceTimersByTimeAsync(4999);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await attached;
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      expect(runtime.getSnapshot().activeJob?.streamMode).toBe("idle");
      expect(runtime.getSnapshot().technicalLogs.map(l => l.status)).toEqual(["waiting"]);
    } finally {
      runtime.dispose();
      vi.useRealTimers();
    }
  });

  it("resumes monotonically after SSE disconnect, drops duplicates, and falls back to HTTP snapshot on pruned cursor without cancelling", async () => {
    const progressCalls: Array<{ jobId: string; afterSeq: number }> = [];
    let attempt = 0;

    const { transport, mocks } = createMockTransport({
      progress: vi.fn(async function* (jobId: string, afterSeq: number): AsyncIterable<StudioProgress> {
        progressCalls.push({ jobId, afterSeq });
        attempt += 1;
        if (attempt === 1) {
          yield {
            type: "event",
            data: {
              jobId,
              seq: 1,
              kind: "stage",
              status: "running",
              stage: "plan",
              at: "2026-12-20T12:00:01Z",
              usage: { unit: "credits", amount: 2 },
            },
          };
          // Duplicate/stale event with same seq MUST be ignored (no double usage!).
          yield {
            type: "event",
            data: {
              jobId,
              seq: 1,
              kind: "stage",
              status: "running",
              stage: "plan",
              at: "2026-12-20T12:00:01Z",
              usage: { unit: "credits", amount: 2 },
            },
          };
          // Abrupt disconnect before terminal event.
          return;
        }
        if (attempt === 2) {
          yield {
            type: "event",
            data: {
              jobId,
              seq: 2,
              kind: "checkpoint",
              status: "running",
              stage: "build",
              at: "2026-12-20T12:00:02Z",
              revision: 1,
            },
          };
          // Simulate pruned SSE cursor on next gap.
          throw new StudioTransportError("Cursor pruned", { code: "CURSOR_PRUNED", status: 410 });
        }
      }),
    });

    const fetchProgressSnapshot = vi.fn(async (jobId: string): Promise<StudioProgress> => ({
      type: "snapshot",
      data: {
        jobId,
        seq: 5,
        status: "succeeded",
        stage: "done",
        at: "2026-12-20T12:00:05Z",
        revision: 1,
        buildId: "build_1",
        usage: { unit: "credits", amount: 4 },
      },
    }));

    const runtime = createStudioRuntime({
      transport,
      fetchProgressSnapshot,
      reconnectDelayMs: 0,
      maxReconnectAttempts: 3,
    });

    await runtime.startBlank({ prompt: "Make a lantern runner" });

    expect(progressCalls).toEqual([
      { jobId: "job_1", afterSeq: 0 },
      { jobId: "job_1", afterSeq: 1 },
    ]);
    expect(fetchProgressSnapshot).toHaveBeenCalledWith("job_1", expect.any(AbortSignal));
    expect(mocks.cancel).not.toHaveBeenCalled();

    const snap = runtime.getSnapshot();
    expect(snap.activeJob).toMatchObject({
      jobId: "job_1",
      lastSeq: 5,
      status: "succeeded",
      stage: "done",
    });
    expect(snap.usageByUnit).toEqual({ credits: 6 });
    expect(snap.activePreviewBuildId).toBe("build_1");
    runtime.dispose();
  });

  it("parses chunked SSE and falls back to HTTP snapshot on 410 in CloudStudioTransport", async () => {
    const encoder = new TextEncoder();
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/events?afterSeq=2")) {
        expect((init?.headers as Record<string, string>)["last-event-id"]).toBe("2");
        return new Response(JSON.stringify({ code: "CURSOR_PRUNED" }), { status: 410 });
      }
      if (url.includes("/snapshot")) {
        return new Response(
          JSON.stringify({
            type: "snapshot",
            data: { jobId: "job_9", seq: 6, status: "succeeded", stage: "done", at: "2026-12-20T12:00:09Z" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('id: 1\nevent: event\ndata: {"jobId":"job_9","seq":1,'));
          controller.enqueue(
            encoder.encode(
              '"kind":"stage","status":"running","stage":"plan","at":"2026-12-20T12:00:01Z"}\n\n',
            ),
          );
          controller.close();
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as unknown as typeof fetch;

    const cloud = createCloudStudioTransport({ baseOrigin: "https://play.bigsmart.cc", fetchImpl });
    const ac = new AbortController();

    const firstEvents: StudioProgress[] = [];
    for await (const msg of cloud.progress("job_9", 0, ac.signal)) {
      firstEvents.push(msg);
    }
    expect(firstEvents).toHaveLength(1);
    expect(firstEvents[0]!.data.seq).toBe(1);

    const recovered: StudioProgress[] = [];
    for await (const msg of cloud.progress("job_9", 2, ac.signal)) {
      recovered.push(msg);
    }
    expect(recovered).toHaveLength(1);
    expect(recovered[0]).toMatchObject({ type: "snapshot", data: { jobId: "job_9", seq: 6, status: "succeeded" } });
  });

  it("wraps Desktop IPC directly without HTTP and never cancels job when progress listener aborts", async () => {
    const cancel = vi.fn(async () => {});
    const unsubscribe = vi.fn();
    let emitProgress!: (msg: StudioProgress) => void;

    const ipc: DesktopStudioIpcBridge = {
      start: vi.fn(async () => makeJob({ jobId: "local_job_1" })),
      fork: vi.fn(async (input) => ({
        projectId: "local_fork",
        revision: 1,
        sourceReleaseId: input.releaseId,
        sourceManifestDigest: input.expectedManifestDigest,
      })),
      project: vi.fn(async () => makeProject({ projectId: "local_proj" })),
      revision: vi.fn(async (_p, rev) => makeRevision(rev)),
      edit: vi.fn(async () => makeJob({ jobId: "local_job_2" })),
      subscribeProgress: vi.fn((_jobId, _afterSeq, onProgress) => {
        emitProgress = onProgress;
        return unsubscribe;
      }),
      cancel,
      preview: vi.fn(async (buildId) => ({
        build: makeBuild(buildId, 1, DIGEST_A),
        mount: makeMountConfig(buildId, DIGEST_A, "local_mount_1", 1),
        url: "http://127.0.0.1:45678/index.html",
        expiresAt: FUTURE_EXPIRES,
      })),
      revoke: vi.fn(async () => {}),
      capture: vi.fn(async () => {}),
      diagnose: vi.fn(async () => {}),
    };

    const desktop = createDesktopStudioTransport(ipc);
    expect(desktop.mode).toBe("desktop");

    const ac = new AbortController();
    const iter = desktop.progress("local_job_1", 0, ac.signal)[Symbol.asyncIterator]();
    const nextPromise = iter.next();
    emitProgress({
      type: "event",
      data: {
        jobId: "local_job_1",
        seq: 1,
        kind: "stage",
        status: "running",
        stage: "build",
        at: "2026-12-20T12:00:01Z",
      },
    });
    const first = await nextPromise;
    expect(first.value?.data.seq).toBe(1);
    ac.abort();
    expect(unsubscribe).toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
  });
});

describe("Shared Studio Runtime — User-input priority & private-only diagnostics", () => {
  it("never force-swaps live preview mid-play and pauses diagnostics on user input or hidden tab", async () => {
    let nowMs = Date.parse("2026-12-20T12:00:00Z");
    const { transport, mocks } = createMockTransport();
    const runtime = createStudioRuntime({
      transport,
      now: () => nowMs,
      userInputGraceMs: 2000,
      reconnectDelayMs: 0,
    });

    // Mount initial v1 preview while idle.
    expect(await runtime.mountOrQueuePreview("build_1", 1)).toBe("mounted");
    expect(runtime.getSnapshot().activePreviewBuildId).toBe("build_1");
    expect(runtime.getSnapshot().diagnosticState).toBe("armed");

    // Player starts controlling the game.
    runtime.notifyUserInput();
    expect(runtime.getSnapshot().stageInteraction).toBe("playing");
    expect(runtime.getSnapshot().diagnosticState).toBe("paused_user_input");

    // A new candidate build_2 finishes while user is actively playing: MUST queue, NEVER force-swap!
    expect(await runtime.mountOrQueuePreview("build_2", 2)).toBe("queued");
    expect(runtime.getSnapshot().activePreviewBuildId).toBe("build_1");
    expect(runtime.getSnapshot().pendingPreview).toMatchObject({
      buildId: "build_2",
      revision: 2,
      reason: "user_playing",
    });
    expect(mocks.revoke).not.toHaveBeenCalled();

    // Diagnostics immediately yield while user input is active.
    const pausedByInput = await runtime.diagnostics.runSameFrameDiagnostic({
      seed: "seed1",
      actionId: "jump",
      viewport: { width: 844, height: 390 },
      inputObserved: true,
      audible: false,
      captureSameFrame: () => ({
        phase: "before",
        tick: 1,
        atMs: 16,
        bytes: new Uint8Array([1, 2, 3, 4]),
        source: "same_render_frame",
      }),
      runDomHitTest: () => ({ hitTarget: true, inSafeArea: true }),
    });
    expect(pausedByInput.status).toBe("paused_user_input");
    expect(mocks.capture).not.toHaveBeenCalled();
    expect(mocks.diagnose).not.toHaveBeenCalled();

    // Advance past user cooldown & pause play, then hide tab -> diagnostics pause for hidden tab!
    nowMs += 3000;
    runtime.setStageInteraction("paused");
    expect(runtime.getSnapshot().diagnosticState).toBe("armed");
    runtime.setDocumentVisible(false);
    expect(runtime.getSnapshot().diagnosticState).toBe("paused_hidden");

    const pausedHidden = await runtime.diagnostics.runSameFrameDiagnostic({
      seed: "seed1",
      actionId: "jump",
      viewport: { width: 844, height: 390 },
      inputObserved: true,
      audible: true,
      captureSameFrame: () => ({
        phase: "before",
        tick: 1,
        atMs: 16,
        bytes: new Uint8Array([1, 2, 3, 4]),
        source: "same_render_frame",
      }),
      runDomHitTest: () => ({ hitTarget: true, inSafeArea: true }),
    });
    expect(pausedHidden.status).toBe("paused_hidden");
    expect(mocks.diagnose).not.toHaveBeenCalled();

    // Foreground restored -> same-render-frame capture & DOM hit-test succeeds on private preview!
    runtime.setDocumentVisible(true);
    const uploaded = await runtime.diagnostics.runSameFrameDiagnostic({
      seed: "seed1",
      actionId: "jump",
      viewport: { width: 844, height: 390 },
      inputObserved: true,
      audible: false,
      phases: ["before", "after"],
      captureSameFrame: (phase) => ({
        phase,
        tick: phase === "before" ? 1 : 4,
        atMs: phase === "before" ? 0 : 64,
        bytes: new Uint8Array(phase === "before" ? [1, 2, 3] : [4, 5, 6]),
        source: "same_render_frame",
      }),
      runDomHitTest: () => ({ hitTarget: true, inSafeArea: true }),
    });
    expect(uploaded.status).toBe("uploaded");
    expect(uploaded.receipt).toMatchObject({
      authority: "device_diagnostic",
      foreground: true,
      hitTarget: true,
      inputObserved: true,
      result: "observed",
    });
    expect(mocks.capture).toHaveBeenCalledTimes(2);
    expect(mocks.diagnose).toHaveBeenCalledTimes(1);

    // User explicitly accepts the queued candidate preview -> swaps cleanly and revokes old mount.
    expect(await runtime.applyPendingPreview()).toBe("mounted");
    expect(runtime.getSnapshot().activePreviewBuildId).toBe("build_2");
    expect(runtime.getSnapshot().pendingPreview).toBeNull();
    expect(mocks.revoke).toHaveBeenCalledWith("mount_1", 1);
    runtime.dispose();
  });

  it("pins shared-site previews and diagnostics to the configured prefix and parent", async () => {
    const policy = { allowSameSite: true, hostPrefix: "px7m4k", previewDomain: "bigsmart.cc" };
    const origin = "https://px7m4k-" + "a".repeat(32) + ".bigsmart.cc";
    expect(parseStrictPreviewTargetOrigin(origin).ok).toBe(false);
    expect(parseStrictPreviewTargetOrigin(origin, policy).ok).toBe(true);
    expect(extractOriginFromPreviewUrl("blob:" + origin + "/object", policy).ok).toBe(false);
    expect(extractOriginFromPreviewUrl(origin.replace("https://", "https://user@"), policy).ok).toBe(false);
    const isolated = origin.replace("bigsmart.cc", "preview.example");
    expect(parseStrictPreviewTargetOrigin(isolated, { hostPrefix: "px7m4k" }).ok).toBe(true);
    expect(parseStrictPreviewTargetOrigin(isolated).ok).toBe(false);
    for (const invalid of [origin.replace("px7m4k", "d"), origin.replace("px7m4k", "g"),
      origin.replace("px7m4k", "other"), origin.replace("bigsmart.cc", "sub.bigsmart.cc"),
      origin.replace("bigsmart.cc", "preview.example"), origin + ":8080", origin + "/path"]) {
      expect(parseStrictPreviewTargetOrigin(invalid, policy).ok).toBe(false);
    }
    const { transport, mocks } = createMockTransport();
    const base = await mocks.preview("build_1");
    mocks.preview.mockResolvedValue({ ...base, url: origin + "/index.html" });
    const runtime = createStudioRuntime({ transport, previewPolicy: policy });
    expect(await runtime.mountOrQueuePreview("build_1", 1)).toBe("mounted");
    expect(runtime.getSnapshot().activePreview?.origin).toBe(origin);
    expect(runtime.diagnostics.getAuthorizedOrigin()).toBe(origin);
    mocks.preview.mockResolvedValue({ ...base, url: PRIVATE_PREVIEW_URL });
    expect(await runtime.mountOrQueuePreview("build_1", 1)).toBe("rejected");
    expect(runtime.getSnapshot().activePreview?.origin).toBe(origin);
    runtime.dispose();
  });

  it("strictly disables diagnostics on public play mounts and expired private preview grants", () => {
    const { transport } = createMockTransport();
    const nowMs = Date.parse(failureFixtures.expiredPreview.now);
    const runtime = createStudioRuntime({ transport, now: () => nowMs });

    // Public play mount origin (`g-<releaseId>.bigsmart.cc`) MUST be strictly refused.
    const publicAuth = runtime.diagnostics.authorizeMount({
      jobId: "job_1",
      revision: 1,
      buildId: "build_1",
      artifactDigest: starterManifests[0].artifactDigest,
      mountId: "mount_pub",
      generation: 1,
      previewUrl: `https://g-${starterManifests[0].releaseId}.bigsmart.cc/index.html`,
      expiresAt: FUTURE_EXPIRES,
    });
    expect(publicAuth.enabled).toBe(false);
    expect(runtime.diagnostics.getState()).toBe("disabled");

    // Expired private grant MUST also be refused.
    const expiredAuth = runtime.diagnostics.authorizeMount({
      jobId: "job_1",
      revision: 1,
      buildId: failureFixtures.expiredPreview.grant.buildId,
      artifactDigest: starterManifests[0].artifactDigest,
      mountId: failureFixtures.expiredPreview.grant.mountId,
      generation: failureFixtures.expiredPreview.grant.generation,
      previewUrl: PRIVATE_PREVIEW_URL,
      expiresAt: failureFixtures.expiredPreview.grant.expiresAt,
    });
    expect(expiredAuth.enabled).toBe(false);
    expect(expiredAuth.reason).toBe("preview_grant_expired");

    // Origin guard checks shared domain / wildcard / public play rejections explicitly.
    expect(parseStrictPreviewTargetOrigin(PRIVATE_PREVIEW_ORIGIN).ok).toBe(true);
    expect(parseStrictPreviewTargetOrigin("http://127.0.0.1:45678").ok).toBe(true);
    expect(parseStrictPreviewTargetOrigin("*").ok).toBe(false);
    expect(parseStrictPreviewTargetOrigin(`https://g-${starterManifests[0].releaseId}.bigsmart.cc`).ok).toBe(false);
    expect(parseStrictPreviewTargetOrigin(`https://d-${"a".repeat(32)}.bigsmart.cc`).ok).toBe(false);
    runtime.dispose();
  });
});

describe("Shared Studio Runtime — Paired comparison, model pinning & log sanitization", () => {
  function makeValidFrames(buildId: string, revision: number, artifactDigest: string, afterDigest: string): StudioFrameCapture[] {
    return [
      {
        authority: "device_diagnostic",
        jobId: "job_cmp",
        revision,
        buildId,
        artifactDigest,
        mountId: "mount_1",
        generation: 1,
        viewport: { width: 844, height: 390 },
        seed: "seed1",
        actionId: "jump",
        phase: "before",
        tick: 1,
        atMs: 0,
        frameDigest: DIGEST_A,
        source: "same_render_frame",
      },
      {
        authority: "device_diagnostic",
        jobId: "job_cmp",
        revision,
        buildId,
        artifactDigest,
        mountId: "mount_1",
        generation: 1,
        viewport: { width: 844, height: 390 },
        seed: "seed1",
        actionId: "jump",
        phase: "after",
        tick: 6,
        atMs: 96,
        frameDigest: afterDigest,
        source: "same_render_frame",
      },
    ];
  }

  function makeValidReceipt(buildId: string, revision: number, artifactDigest: string, afterDigest: string): StudioDiagnosticReceipt {
    return {
      authority: "device_diagnostic",
      jobId: "job_cmp",
      revision,
      buildId,
      artifactDigest,
      mountId: "mount_1",
      generation: 1,
      viewport: { width: 844, height: 390 },
      seed: "seed1",
      actionId: "jump",
      inputObserved: true,
      hitTarget: true,
      audible: false,
      foreground: true,
      frameDigests: [DIGEST_A, afterDigest],
      result: "observed",
    };
  }

  it("evaluates paired before/after action replays, rejects incomplete fixtures, and supports keep/restore bestRevisionId", async () => {
    const baseBuild = makeBuild("build_1", 1, DIGEST_A);
    const candBuild = makeBuild("build_2", 2, DIGEST_B);

    const baseline = buildComparisonSideFromBuild({
      label: "baseline",
      build: baseBuild,
      seed: "seed1",
      actionId: "jump",
      viewport: { width: 844, height: 390 },
      frames: makeValidFrames("build_1", 1, DIGEST_A, DIGEST_C),
      receipt: makeValidReceipt("build_1", 1, DIGEST_A, DIGEST_C),
      frameTimeMs: 16.4,
    });
    const candidate = buildComparisonSideFromBuild({
      label: "candidate",
      build: candBuild,
      seed: "seed1",
      actionId: "jump",
      viewport: { width: 844, height: 390 },
      frames: makeValidFrames("build_2", 2, DIGEST_B, DIGEST_D),
      receipt: makeValidReceipt("build_2", 2, DIGEST_B, DIGEST_D),
      frameTimeMs: 16.6,
      scoreDelta: 0.4,
    });

    // Incomplete/fake diagnostic fixtures MUST recommend keep_best.
    const badCandidate = {
      ...candidate,
      receipt: failureFixtures.blockedTouch as unknown as StudioDiagnosticReceipt,
    };
    const badEval = evaluatePairedComparison(baseline, badCandidate);
    expect(badEval.comparable).toBe(false);
    expect(badEval.recommendedAction).toBe("keep_best");

    // Valid improved candidate recommends keep_candidate.
    const goodEval = evaluatePairedComparison(baseline, candidate);
    expect(goodEval.comparable).toBe(true);
    expect(goodEval.verdict).toBe("improved");
    expect(goodEval.recommendedAction).toBe("keep_candidate");

    // Test keepCandidate vs restoreBest on the runtime state machine.
    const { transport, mocks } = createMockTransport();
    const runtime = createStudioRuntime({ transport, reconnectDelayMs: 0 });
    await runtime.startBlank({ prompt: "Make a rooftop runner" });
    await runtime.mountOrQueuePreview("build_2", 2, undefined, { forceSwap: true });

    const opened = runtime.openComparison({ baseline, candidate });
    expect(opened?.evaluation.verdict).toBe("improved");
    expect(runtime.getSnapshot().bestRevisionId).toBe(1);

    // First verify restoreBest keeps v1 and issues a `restore` edit command.
    await runtime.restoreBest();
    expect(mocks.edit).toHaveBeenCalledWith(
      expect.objectContaining({ change: { kind: "restore", revision: 1 } }),
      expect.any(AbortSignal),
    );
    expect(runtime.getSnapshot().bestRevisionId).toBe(1);
    expect(runtime.getSnapshot().activePreviewBuildId).toBe("build_1");

    // Re-open comparison and keepCandidate to promote bestRevisionId -> 2.
    runtime.openComparison({ baseline, candidate });
    await runtime.keepCandidate();
    expect(mocks.edit).toHaveBeenCalledWith(
      expect.objectContaining({ change: { kind: "keep", revision: 2 } }),
      expect.any(AbortSignal),
    );
    expect(runtime.getSnapshot().bestRevisionId).toBe(2);
    expect(runtime.getSnapshot().activePreviewBuildId).toBe("build_2");
    runtime.dispose();
  });

  it("enforces user-pinned model choices without silent downgrade and sanitizes raw staging paths", () => {
    const adapters: ModelAdapterCapabilities[] = [
      {
        provider: "deepseek",
        model: "deepseek-reasoner",
        efforts: ["high"],
        channel: "cloud_api",
        capabilities: ["text", "tools", "streaming"],
        contextTokens: 128_000,
        billingUnit: "credits",
        requiresReferenceImage: false,
      },
    ];
    const { transport } = createMockTransport();
    const runtime = createStudioRuntime({
      transport,
      adapters,
      permittedProviders: ["deepseek"],
    });

    // Pinning an unavailable provider MUST fail explicitly instead of silently downgrading to deepseek!
    const rejected = runtime.setModelChoice({
      mode: "explicit",
      provider: "codex",
      model: "gpt-5.3-codex",
      effort: "xhigh",
    });
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.code).toBe("ROUTE_UNAVAILABLE");

    // Pinning an available exact model+effort succeeds.
    expect(
      runtime.setModelChoice({
        mode: "explicit",
        provider: "deepseek",
        model: "deepseek-reasoner",
        effort: "high",
      }),
    ).toEqual({ ok: true });

    // Path sanitization strips internal CAS/staging/host paths completely.
    const raw =
      "Updated build from tenant/user1/cas/abcdef and staging/job1/attempt1/index.html at /tmp/voxa-build/out.js";
    expect(containsLeakedInternalPath(raw)).toBe(true);
    const cleaned = sanitizeUserFacingText(raw);
    expect(containsLeakedInternalPath(cleaned)).toBe(false);
    expect(cleaned).not.toContain("tenant/user1/cas");
    expect(cleaned).not.toContain("staging/job1");
    expect(cleaned).not.toContain("/tmp/voxa-build");

    // Instant title helper works on varied 1-sentence prompts.
    expect(deriveInstantStudioTitle("Build me a 3D neon drift racer game")).toBe("Neon Drift Racer");
    runtime.dispose();
  });
});


it("keeps the public picker on the runner defaults with the complete Studio effort range", () => {
  expect(STUDIO_MODEL_PRESETS.map(p => [p.id, p.model, p.label])).toEqual([
    ["auto", "auto", "Auto Route"],
    ["deepseek", "deepseek-flash", "DeepSeek V4.1 Flash"],
    ["gemini", "gemini-3.8-flash", "Gemini 3.8 Flash"],
    ["codex", "gpt-6.2-sol", "GPT-6.2 Sol"],
    ["claude", "claude-sonnet-5.5", "Claude Sonnet 5.5"],
  ]);
  for (const preset of STUDIO_MODEL_PRESETS) {
    expect(preset.supportedEfforts).toEqual(["medium", "high", "xhigh"]);
    if (preset.provider !== "auto") expect(preset.choice).toMatchObject({
      mode: "explicit", provider: preset.provider, model: preset.model, effort: preset.defaultEffort,
    });
  }
});

it("aborts a superseded workspace even when its response ignores the signal",async()=>{
  const {WorkspaceSession,mergeMessages}=await import("../src/runtime/workspace.js");
  const transport=createCloudStudioTransport();
  type Workspace=import("@pressmake/cloud-contract").Workspace;
  let resolve!:(w:Workspace)=>void;
  const stale=new Promise<Workspace>(done=>{resolve=done});
  const page=(projectId:string)=>({project:{projectId}} as Workspace);
  transport.loadWorkspace=vi.fn().mockReturnValueOnce(stale).mockResolvedValueOnce(page("b"));
  const session=new WorkspaceSession(transport);
  const pending=session.navigate("a");
  const oldSignal=session.signal;
  await session.navigate("b");
  resolve(page("a"));
  expect(await pending).toBeNull();
  expect(oldSignal.aborted).toBe(true);
  expect(session.current?.project.projectId).toBe("b");
  const msg={messageId:2} as Workspace["messages"]["items"][number];
  expect(mergeMessages([msg],[{...msg},{...msg,messageId:1}])).toEqual([{messageId:1},msg]);
});

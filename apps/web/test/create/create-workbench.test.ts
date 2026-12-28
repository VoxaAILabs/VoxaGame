import { createCreateTranslator } from "../../src/create/i18n.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  StudioBuildSchema,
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
} from "@pressmake/cloud-contract/fixtures/web-studio-fixtures";
import type {
  StudioDiagnosticReceipt,
  StudioFrameCapture,
  StudioProgress,
} from "@pressmake/protocol/studio";
import {
  buildComparisonSideFromBuild,
  containsLeakedInternalPath,
  type StudioTransport,
} from "@pressmake/studio-ui/runtime";
import {
  CREATE_STUDIO_CSS,
  clearRegisteredCreateLocaleMessages,
  openCreate,
  registerCreateLocaleMessages,
  type CreateWorkbenchHandle,
} from "../../src/create/index.js";
import { createMockDomEnvironment } from "./dom-harness.js";

const DIGEST_A = "a".repeat(64);
const DIGEST_B = "b".repeat(64);
const DIGEST_C = "c".repeat(64);
const DIGEST_D = "d".repeat(64);
const PRIVATE_PREVIEW_URL = `https://${failureFixtures.expiredPreview.grant.host}/index.html`;
const FUTURE_EXPIRES = "2099-01-01T00:00:00Z";

function makeJob(overrides: Partial<StudioJob> = {}): StudioJob {
  return {
    jobId: "job_ui_1",
    projectId: "proj_ui_1",
    userId: "user_1",
    commandId: "cmd_ui_1",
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
    projectId: "proj_ui_1",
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

function makeRevision(revision: number): StudioRevision {
  return {
    projectId: "proj_ui_1",
    revision,
    parentRevision: revision > 1 ? revision - 1 : null,
    jobId: `job_${revision}`,
    briefDigest: DIGEST_A,
    constraintsDigest: DIGEST_A,
    sourceManifestDigest: DIGEST_A,
    assetManifestDigest: DIGEST_B,
    configDigest: DIGEST_C,
    createdAt: "2026-12-20T12:00:05Z",
  };
}

function makeBuild(buildId: string, revision: number, artifactDigest: string): StudioBuild {
  return StudioBuildSchema.parse({
    buildId,
    projectId: "proj_ui_1",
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

function createMockUiTransport(overrides: Partial<StudioTransport> = {}) {
  let mountSeq = 0;
  const start = vi.fn(async (input) => makeJob({ commandId: input.commandId }));
  const fork = vi.fn(async (input): Promise<StudioForkResponse> => ({
    projectId: "proj_remix_ui",
    revision: 1,
    sourceReleaseId: input.releaseId,
    sourceManifestDigest: input.expectedManifestDigest,
  }));
  const project = vi.fn(async (projectId: string) => makeProject({ projectId }));
  const revision = vi.fn(async (_p: string, rev: number) => makeRevision(rev));
  const edit = vi.fn(async (input) =>
    makeJob({
      jobId: `job_edit_${input.commandId}`,
      projectId: input.projectId,
      commandId: input.commandId,
      baseRevision: input.baseRevision,
      status: "succeeded",
      stage: "done",
      lastSeq: 1,
    }),
  );
  const progress = vi.fn(async function* (jobId: string, afterSeq: number): AsyncIterable<StudioProgress> {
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
        usage: { unit: "credits", amount: 4 },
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
  });
  const cancel = vi.fn(async () => {});
  const preview = vi.fn(async (buildId: string) => {
    mountSeq += 1;
    const rev = buildId === "build_2" ? 2 : 1;
    const digest = buildId === "build_2" ? DIGEST_B : starterManifests[0].artifactDigest;
    return {
      build: makeBuild(buildId, rev, digest),
      mount: makeMountConfig(buildId, digest, `mount_${mountSeq}`, mountSeq),
      url: `${PRIVATE_PREVIEW_URL}?build=${buildId}`,
      expiresAt: FUTURE_EXPIRES,
    };
  });
  const revoke = vi.fn(async () => {});
  const capture = vi.fn(async () => {});
  const diagnose = vi.fn(async () => {});

  const transport: StudioTransport = {
    mode: "cloud",
    start,
    fork,
    project,
    revision,
    edit,
    progress,
    cancel,
    preview,
    revoke,
    capture,
    diagnose,
    ...overrides,
  };

  return { transport, mocks: { start, fork, project, revision, edit, progress, cancel, preview, revoke, capture, diagnose } };
}

afterEach(() => {
  clearRegisteredCreateLocaleMessages();
});

describe("Web Studio UI — Apple Craft workbench & entrypoints", () => {
  it("retains the current frame when the owner reselects it during a slow history switch", async () => {
    const env = createMockDomEnvironment();
    const { transport, mocks } = createMockUiTransport();
    let handle!: CreateWorkbenchHandle;
    await openCreate(env.asRoot, new URL("https://play.example/create"), {
      transport, onMounted: h => { handle = h; },
    });
    await handle.runtime.startBlank({ prompt: "Make an exploration game" });
    await handle.runtime.mountOrQueuePreview("build_2", 2);
    const current = handle.runtime.getSnapshot().activePreview;
    let release!: () => void;
    const delayed = await mocks.preview("build_1");
    mocks.preview.mockImplementationOnce(() => new Promise(resolve => {
      release = () => resolve(delayed);
    }));
    const select = (rev: number) => {
      const history = env.root.querySelector(".vs-history-btn")!;
      history.click();
      env.root.querySelector(".vs-history")!.querySelectorAll("button")
        .find(b => b.textContent.startsWith("v" + rev))!.click();
      expect(history.getAttribute("aria-expanded")).toBe("false");
    };
    select(1);
    await vi.waitFor(() => expect(release).toBeDefined());
    select(2);
    release();
    const stale = delayed.mount.identity;
    await vi.waitFor(() => expect(mocks.revoke).toHaveBeenCalledWith(stale.mountId, stale.generation));
    expect(handle.runtime.getSnapshot().activePreview).toBe(current);
    handle.dispose();
  });

  it("deduplicates stop and never overwrites the next job on late cancellation", async () => {
    const env = createMockDomEnvironment();
    const { transport, mocks } = createMockUiTransport();
    let handle!: CreateWorkbenchHandle;
    await openCreate(env.asRoot, new URL("https://play.example/create"), {
      transport, onMounted: h => { handle = h; },
    });
    const job = makeJob({ status: "waiting", stage: "waiting_decision" });
    await handle.runtime.attachToJob(job);
    const cancel = env.root.querySelector(".vs-stop")!;
    let release!: () => void;
    mocks.cancel.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    cancel.click();
    cancel.click();
    expect(mocks.cancel).toHaveBeenCalledOnce();
    await handle.runtime.attachToJob({ ...job, jobId: "next" });
    release();
    await Promise.resolve();
    expect(handle.runtime.getSnapshot().activeJob).toMatchObject({ jobId: "next", status: "waiting" });
    expect(cancel.disabled).toBe(false);
    handle.dispose();
  });

  it.each([
    ["waiting_decision", "Waiting for your answer"],
    ["pending_reconciliation", "Paused while we verify model usage"],
  ])("keeps %s in technical details and presents a friendly banner", async (stage, label) => {
    const env = createMockDomEnvironment();
    const { transport } = createMockUiTransport({
      async *progress(jobId) {
        yield { type: "snapshot", data: { jobId, seq: 11, status: "waiting", stage, at: "2026-12-20T12:00:01Z" } };
      },
    });
    let handle!: CreateWorkbenchHandle;
    await openCreate(env.asRoot, new URL("https://play.bigsmart.cc/create?lang=en"), {
      document: env.asDocument, transport, onMounted: h => { handle = h; },
    });
    await handle.runtime.attachToJob(makeJob());
    expect(env.root.querySelector('[data-testid="progress-stage"]')!.textContent).toBe(label);
    env.root.querySelector('[data-testid="technical-logs-toggle"]')!.click();
    const details = env.root.querySelector('[data-testid="technical-logs-panel"]')!.textContent;
    expect(details).toContain(stage);
    expect(details).not.toContain("resuming");
    handle.dispose();
  });

  it("mounts blank 1-sentence creation with immediate editable title, collapsed technical logs, and zero leaked staging paths", async () => {
    const env = createMockDomEnvironment();
    const { transport, mocks } = createMockUiTransport();
    let handle!: CreateWorkbenchHandle;

    const status = await openCreate(env.asRoot, new URL("https://play.bigsmart.cc/create?lang=en"), {
      document: env.asDocument,
      transport,
      onMounted: (h) => {
        handle = h;
      },
    });
    expect(status).toBe(200);

    // Apple Craft stylesheet injected and technical logs strictly collapsed by default.
    expect(CREATE_STUDIO_CSS).toContain("#0d0e11");
    expect(CREATE_STUDIO_CSS).toContain("tabular-nums");
    const logsToggle = env.root.querySelector('[data-testid="technical-logs-toggle"]')!;
    const logsPanel = env.root.querySelector('[data-testid="technical-logs-panel"]')!;
    expect(logsToggle.getAttribute("aria-expanded")).toBe("false");
    expect(logsPanel.hasAttribute("hidden")).toBe(true);

    // IME composing Enter MUST NOT submit the composer.
    const composer = env.root.querySelector('[data-testid="composer-input"]')!;
    composer.value = 'Make a 2D game called "Skyline Fox" with double jump.';
    composer.dispatchEvent("keydown", { key: "Enter", shiftKey: false, isComposing: true, keyCode: 229 });
    expect(mocks.start).not.toHaveBeenCalled();

    // Real Enter submits blank 1-sentence start and derives title immediately.
    composer.dispatchEvent("keydown", { key: "Enter", shiftKey: false, isComposing: false });
    await vi.waitFor(() => expect(mocks.start).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(handle.runtime.getSnapshot().activePreviewBuildId).toBe("build_1"));

    const titleInput = env.root.querySelector('[data-testid="studio-title-input"]')!;
    expect(titleInput.value).toBe("Skyline Fox");

    // Technical logs remain collapsed until explicitly toggled.
    expect(logsToggle.getAttribute("aria-expanded")).toBe("false");
    expect(logsPanel.hasAttribute("hidden")).toBe(true);
    logsToggle.click();
    expect(logsToggle.getAttribute("aria-expanded")).toBe("true");
    expect(logsPanel.hasAttribute("hidden")).toBe(false);
    expect(logsPanel.textContent).toContain("seq 1");

    // User-facing completion summary contains zero raw staging/CAS paths.
    const assistantMessages = env.root.querySelectorAll('[data-testid="msg-assistant"]');
    expect(assistantMessages.length).toBeGreaterThan(0);
    for (const msgEl of assistantMessages) {
      expect(containsLeakedInternalPath(msgEl.textContent)).toBe(false);
    }

    // Usage readout is visible and tabular.
    const usage = env.root.querySelector('[data-testid="usage-readout"]')!;
    expect(usage.textContent).toContain("4 credits");

    // Sandboxed iframe uses exact private preview origin & no-referrer policy.
    const iframe = env.root.querySelector('[data-testid="stage-iframe"]')!;
    expect(iframe.getAttribute("sandbox")).toBe("allow-scripts allow-same-origin");
    expect(iframe.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(iframe.getAttribute("data-preview-origin")).toBe(`https://${failureFixtures.expiredPreview.grant.host}`);

    handle.dispose();
    handle.runtime.dispose();
  });

  it("loads shared-site previews through a grant-bound mount without passing capabilities to the portal", async () => {
    const env = createMockDomEnvironment();
    const { transport, mocks } = createMockUiTransport();
    const origin = "https://px7m4k-" + "a".repeat(32) + ".bigsmart.cc";
    const url = origin + "/mount_1/1/" + "b".repeat(43) + "/index.html";
    const base = await mocks.preview("build_1");
    mocks.preview.mockResolvedValue({ ...base, url });
    env.root.setAttribute("data-preview-domain", "bigsmart.cc");
    env.root.setAttribute("data-preview-host-prefix", "px7m4k");
    env.root.setAttribute("data-preview-same-site", "1");
    env.root.setAttribute("data-sandbox", "g-{releaseId}.bigsmart.cc");
    let handle!: CreateWorkbenchHandle;
    await openCreate(env.asRoot, new URL("https://play.bigsmart.cc/create"), {
      document: env.asDocument, transport, onMounted: (h) => { handle = h; },
    });
    expect(await handle.runtime.mountOrQueuePreview("build_1", 1)).toBe("mounted");
    const stage = env.root.querySelector('[data-testid="stage-iframe"]')!;
    expect(stage.getAttribute("src")).toBe("/create/preview/mount_1/1");
    const child = env.doc.createElement("iframe");
    const frame = Object.assign(stage, {contentDocument: { querySelector: () => child }}) as
      typeof stage & {onload: () => void};
    child.setAttribute("data-preview-origin", "https://wrong.example");
    frame.onload();
    expect(child).not.toHaveProperty("src");
    child.setAttribute("data-preview-origin", origin);
    frame.onload();
    expect(child).toHaveProperty("src", url);
    handle.dispose();
    handle.runtime.dispose();
  });

  it("supports official template start directly from borderless template gallery", async () => {
    const env = createMockDomEnvironment();
    const { transport, mocks } = createMockUiTransport();
    let handle!: CreateWorkbenchHandle;

    await openCreate(env.asRoot, new URL("https://play.bigsmart.cc/create"), {
      document: env.asDocument,
      transport,
      onMounted: (h) => {
        handle = h;
      },
    });

    const card = env.root.querySelector('[data-testid="template-card-pixel-dash"]')!;
    card.click();

    await vi.waitFor(() => expect(mocks.start).toHaveBeenCalledTimes(1));
    expect(mocks.start).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "template", templateId: "pixel-dash" }),
      expect.any(AbortSignal),
    );
    await vi.waitFor(() => expect(handle.runtime.getSnapshot().activePreviewBuildId).toBe("build_1"));
    handle.dispose();
    handle.runtime.dispose();
  });

  it("renders GET /create?remix=<releaseId> attribution with zero side effects and forks once on explicit click", async () => {
    const env = createMockDomEnvironment();
    const { transport, mocks } = createMockUiTransport();
    const releaseId = starterManifests[0].releaseId;
    let handle!: CreateWorkbenchHandle;

    const status = await openCreate(
      env.asRoot,
      new URL(`https://play.bigsmart.cc/create?remix=${releaseId}`),
      {
        document: env.asDocument,
        transport,
        onMounted: (h) => {
          handle = h;
        },
      },
    );
    expect(status).toBe(200);

    // GET MUST have zero side effects and zero charges!
    expect(mocks.fork).not.toHaveBeenCalled();
    expect(mocks.start).not.toHaveBeenCalled();
    expect(mocks.edit).not.toHaveBeenCalled();

    const banner = env.root.querySelector('[data-testid="remix-banner"]')!;
    expect(banner.textContent).toContain("Pixel Dash");
    const forkBtn = env.root.querySelector('[data-testid="remix-fork-btn"]')!;
    forkBtn.click();

    await vi.waitFor(() => expect(mocks.fork).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(env.root.querySelector('[data-testid="remix-starter-btn"]')).not.toBeNull());

    // Clicking contextual 1-click starter prompt submits an edit right away!
    const starterBtn = env.root.querySelector('[data-testid="remix-starter-btn"]')!;
    starterBtn.click();
    await vi.waitFor(() => expect(mocks.edit).toHaveBeenCalledTimes(1));
    expect(mocks.edit).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "proj_remix_ui",
        baseRevision: 1,
        change: expect.objectContaining({ kind: "prompt" }),
      }),
      expect.any(AbortSignal),
    );

    handle.dispose();
    handle.runtime.dispose();
  });

  it("protects active play from mid-play preview swaps, handles paired comparison keep/restore, model selector, locale switch & publish flow", async () => {
    const env = createMockDomEnvironment();
    const { transport, mocks } = createMockUiTransport();
    const navigated: string[] = [];
    let handle!: CreateWorkbenchHandle;

    await openCreate(env.asRoot, new URL("https://play.bigsmart.cc/create?lang=en"), {
      document: env.asDocument,
      transport,
      onNavigate: (href) => navigated.push(href),
      onPublish: async (input) => ({
        releaseId: starterManifests[0].releaseId,
        shareUrl: `https://play.bigsmart.cc/g/${starterManifests[0].releaseId}`,
        revision: input.revision,
      }),
      onMounted: (h) => {
        handle = h;
      },
    });

    // Mount v1 build and simulate real player input on stage.
    await handle.runtime.startBlank({ prompt: "Make a rooftop dash game" });
    const stageWrap = env.root.querySelector('[data-testid="stage-frame-wrap"]')!;
    const iframe = env.root.querySelector('[data-testid="stage-iframe"]')!;
    expect(iframe.getAttribute("data-build-id")).toBe("build_1");

    stageWrap.dispatchEvent("pointerdown");
    expect(handle.runtime.getSnapshot().stageInteraction).toBe("playing");
    expect(handle.runtime.getSnapshot().diagnosticState).toBe("paused_user_input");

    // Candidate build_2 completes while user is playing: iframe MUST NOT swap!
    await handle.runtime.mountOrQueuePreview("build_2", 2);
    expect(iframe.getAttribute("data-build-id")).toBe("build_1");
    const pendingBar = env.root.querySelector('[data-testid="pending-candidate-bar"]');
    expect(pendingBar).not.toBeNull();

    // Hidden tab pauses diagnostics immediately.
    env.doc.hidden = true;
    env.doc.dispatchEvent("visibilitychange");
    expect(handle.runtime.getSnapshot().diagnosticState).toBe("paused_hidden");
    env.doc.hidden = false;
    env.doc.dispatchEvent("visibilitychange");

    // Clicking "Switch to v2" swaps iframe cleanly.
    env.root.querySelector('[data-testid="pending-switch-btn"]')!.click();
    await vi.waitFor(() => expect(iframe.getAttribute("data-build-id")).toBe("build_2"));

    // Paired before/after comparison UI with keep best / keep candidate actions.
    const mkFrames = (buildId: string, rev: number, digest: string, after: string): StudioFrameCapture[] => [
      {
        authority: "device_diagnostic",
        jobId: "job_ui_1",
        revision: rev,
        buildId,
        artifactDigest: digest,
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
        jobId: "job_ui_1",
        revision: rev,
        buildId,
        artifactDigest: digest,
        mountId: "mount_1",
        generation: 1,
        viewport: { width: 844, height: 390 },
        seed: "seed1",
        actionId: "jump",
        phase: "after",
        tick: 5,
        atMs: 80,
        frameDigest: after,
        source: "same_render_frame",
      },
    ];
    const mkReceipt = (buildId: string, rev: number, digest: string, after: string): StudioDiagnosticReceipt => ({
      authority: "device_diagnostic",
      jobId: "job_ui_1",
      revision: rev,
      buildId,
      artifactDigest: digest,
      mountId: "mount_1",
      generation: 1,
      viewport: { width: 844, height: 390 },
      seed: "seed1",
      actionId: "jump",
      inputObserved: true,
      hitTarget: true,
      audible: false,
      foreground: true,
      frameDigests: [DIGEST_A, after],
      result: "observed",
    });

    handle.runtime.openComparison({
      baseline: buildComparisonSideFromBuild({
        label: "baseline",
        build: makeBuild("build_1", 1, DIGEST_A),
        seed: "seed1",
        actionId: "jump",
        viewport: { width: 844, height: 390 },
        frames: mkFrames("build_1", 1, DIGEST_A, DIGEST_C),
        receipt: mkReceipt("build_1", 1, DIGEST_A, DIGEST_C),
      }),
      candidate: buildComparisonSideFromBuild({
        label: "candidate",
        build: makeBuild("build_2", 2, DIGEST_B),
        seed: "seed1",
        actionId: "jump",
        viewport: { width: 844, height: 390 },
        frames: mkFrames("build_2", 2, DIGEST_B, DIGEST_D),
        receipt: mkReceipt("build_2", 2, DIGEST_B, DIGEST_D),
      }),
      force: true,
    });

    expect(env.root.querySelector('[data-testid="comparison-panel"]')).not.toBeNull();
    env.root.querySelector('[data-testid="compare-keep-candidate-btn"]')!.click();
    await vi.waitFor(() => expect(handle.runtime.getSnapshot().bestRevisionId).toBe(2));
    expect(mocks.edit).toHaveBeenCalledWith(
      expect.objectContaining({ change: { kind: "keep", revision: 2 } }),
      expect.any(AbortSignal),
    );

    // Model selector pins explicit Codex model cleanly.
    env.root.querySelector('[data-testid="model-selector-btn"]')!.click();
    env.root.querySelector('[data-testid="model-option-codex"]')!.click();
    expect(handle.runtime.getSnapshot().modelChoice).toMatchObject({
      mode: "explicit",
      provider: "codex",
    });

    // Bilingual zh-CN / en-US locale readiness with pluggable message catalog.
    registerCreateLocaleMessages("zh-CN", { "nav.playFeed": "Play Feed (ZH)" });
    env.root.querySelector('[data-testid="locale-toggle-btn"]')!.click();
    expect(handle.getLocale()).toBe("zh-CN");
    expect(env.root.querySelector('[data-testid="play-feed-link"]')!.textContent).toBe("Play Feed (ZH)");

    // Publish / Share / Enter Play Feed flow.
    env.root.querySelector('[data-testid="publish-btn"]')!.click();
    env.root.querySelector('[data-testid="publish-confirm-btn"]')!.click();
    await vi.waitFor(() =>
      expect(handle.runtime.getSnapshot().publishedReleaseId).toBe(starterManifests[0].releaseId),
    );
    expect(env.root.querySelector('[data-testid="published-share-link"]')).not.toBeNull();
    env.root.querySelector('[data-testid="publish-enter-feed-link"]')!.click();
    expect(navigated).toEqual(["/play"]);

    handle.dispose();
    handle.runtime.dispose();
  });
});

it("disables unconfigured models, filters Auto and sends the exact selected model and effort", async () => {
  const env = createMockDomEnvironment();
  env.root.setAttribute("data-studio-providers", "deepseek,gemini,codex");
  const { transport, mocks } = createMockUiTransport();
  let handle!: CreateWorkbenchHandle;
  await openCreate(env.asRoot, new URL("https://play.bigsmart.cc/create?lang=en"), {
    document: env.asDocument, transport, onMounted: h => { handle = h; },
  });
  const field = (id: string) => env.root.querySelector('[data-testid="' + id + '"]')!;
  const menu = () => field("model-selector-btn").click();
  const providers = ["deepseek", "gemini", "codex"];
  expect(handle.runtime.getSnapshot().modelChoice).toEqual({ mode: "auto", allowedProviders: providers, effort: "high" });
  for (const [provider, model, label] of [
    ["deepseek", "deepseek-flash", "DeepSeek V4.1 Flash"],
    ["gemini", "gemini-3.8-flash", "Gemini 3.8 Flash"],
    ["codex", "gpt-6.2-sol", "GPT-6.2 Sol"],
  ]) {
    menu();
    expect(field("model-option-claude").disabled).toBe(true);
    expect(field("model-option-claude").textContent).toContain("unavailable");
    field("model-option-" + provider).click();
    expect(field("model-selector-btn").textContent).toContain(label);
    for (const effort of ["medium", "high", "xhigh"]) {
      menu();
      field("model-effort-" + effort).click();
      expect(handle.runtime.getSnapshot().modelChoice).toEqual({ mode: "explicit", provider, model, effort });
    }
  }
  menu();
  field("model-option-auto").click();
  menu();
  field("model-effort-xhigh").click();
  await handle.runtime.startBlank({ prompt: "Make an original 3D game.", engine: "three-3d" });
  expect(mocks.start).toHaveBeenCalledWith(expect.objectContaining({
    modelChoice: { mode: "auto", allowedProviders: providers, effort: "xhigh" },
  }), expect.any(AbortSignal));
  handle.dispose();
});

it("keeps the Chinese gallery and composer on a single home surface without mounting a game",async()=>{
  const env=createMockDomEnvironment();
  const {transport,mocks}=createMockUiTransport();
  let handle!:CreateWorkbenchHandle;
  await openCreate(env.asRoot,new URL("https://play.bigsmart.cc/create?lang=zh"),{transport,onMounted:h=>{handle=h}});
  const { t } = createCreateTranslator("zh-CN");
  expect(env.root.textContent).toContain(t("entry.headline"));
  expect(env.root.textContent).toContain(t("entry.templatesHeading"));
  expect(env.root.querySelectorAll(".vs-tile")).toHaveLength(9);
  expect(env.root.textContent).toContain("玄武岩海湾");
  expect(env.root.textContent).toContain("断潮行动");
  expect(env.root.textContent).toContain("开放世界赛车");
  expect(env.root.textContent).toContain("圣符峡谷");
  expect(env.root.querySelector('[data-testid="play-pixel-dash"]')).toBeTruthy();
  expect(env.root.querySelector('[data-testid="play-reedlight-post"]')).toBeTruthy();
  expect(env.root.querySelector("iframe")).toBeNull();
  expect(mocks.start).not.toHaveBeenCalled();
  handle.dispose();
});

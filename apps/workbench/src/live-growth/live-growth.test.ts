import { readFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LiveStageProgressSnapshot } from "@pressmake/protocol";
import { setActiveWorkbenchLocale } from "../i18n/runtime-locale.js";
import { shouldReplayCommittedDraftPatches } from "../preview-stage.js";
import { SingleStageController } from "../stage-controller.js";
import { createTurnController, mapCreationDepthModeToEffortMode, resolveCreationDepthMode } from "../turns.js";
import type { PreviewSessionInfo, RevisionEvidenceResponse, StudioProjectSnapshot } from "../types.js";
import {
  LiveGrowthStateStore,
  MAX_VISIBLE_BUBBLES,
  MilestoneTimelineView,
  type LiveGrowthMountCandidateOptions,
  type LiveMountResult,
  savedJobRevision,
  createLiveGrowthController,
  formatDeepStageElapsed,
  isSafeAudioDataUrl,
  isSafeHexColor,
  isSafeImageDataUrl,
  parseLiveGrowthEvent,
  projectDeepStageTimelinePresentation,
  shouldDeferLiveAutoSwap,
  type AuditionAudioHandle,
} from "./index.js";

const CAND_UUID_1 = "11111111-1111-4111-8111-111111111111";
const CAND_UUID_2 = "22222222-2222-4222-8222-222222222222";
const CAND_UUID_3 = "33333333-3333-4333-8333-333333333333";
const CAND_UUID_4 = "44444444-4444-4444-8444-444444444444";

const TINY_PNG_DATA_URL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8nAAAAAASUVORK5CYII=";
const TINY_PNG_DATA_URL_2 = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const TINY_WAV_DATA_URL = "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=";
const TINY_WAV_DATA_URL_2 = "data:audio/wav;base64,UklGRigAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQQAAAAA";

class FakeClassList {
  private readonly tokens = new Set<string>();
  add(...names: string[]) {
    for (const n of names) if (n) this.tokens.add(n);
  }
  remove(...names: string[]) {
    for (const n of names) this.tokens.delete(n);
  }
  toggle(name: string, force?: boolean): boolean {
    const next = force !== undefined ? force : !this.tokens.has(name);
    if (next) this.tokens.add(name);
    else this.tokens.delete(name);
    return next;
  }
  contains(name: string): boolean {
    return this.tokens.has(name);
  }
  setFromString(raw: string) {
    this.tokens.clear();
    for (const part of raw.split(/\s+/)) if (part) this.tokens.add(part);
  }
  toString() {
    return [...this.tokens].join(" ");
  }
}

class SafeElement {
  readonly tagName: string;
  id = "";
  type = "";
  disabled = false;
  hidden = false;
  title = "";
  src = "";
  alt = "";
  readonly classList = new FakeClassList();
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, string> = {};
  readonly children: SafeElement[] = [];
  private readonly attrs = new Map<string, string>();
  private readonly listeners = new Map<string, Array<(ev: { stopPropagation(): void; preventDefault(): void }) => void>>();
  private _text = "";
  rect = { left: 160, top: 520, right: 272, bottom: 604, width: 112, height: 84 };

  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }

  get className(): string {
    return this.classList.toString();
  }
  set className(val: string) {
    this.classList.setFromString(val);
  }

  get childElementCount(): number {
    return this.children.length;
  }

  get innerHTML(): string {
    throw new Error("innerHTML read forbidden in live-growth tests");
  }
  set innerHTML(_val: string) {
    throw new Error("innerHTML write forbidden in live-growth tests");
  }

  get textContent(): string {
    if (this.children.length === 0) return this._text;
    return this.children.map((c) => c.textContent).join("");
  }
  set textContent(val: string) {
    this.children.length = 0;
    this._text = val;
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
    if (name === "id") this.id = value;
  }
  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  appendChild(node: SafeElement): SafeElement {
    this.children.push(node);
    return node;
  }
  append(...nodes: SafeElement[]): void {
    for (const n of nodes) this.children.push(n);
  }
  replaceChildren(...nodes: SafeElement[]): void {
    this.children.length = 0;
    for (const n of nodes) this.children.push(n);
  }
  addEventListener(
    type: string,
    fn: (ev: { stopPropagation(): void; preventDefault(): void }) => void,
  ): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  removeEventListener(): void {}
  dispatch(type: string): void {
    for (const fn of this.listeners.get(type) ?? []) {
      fn({ stopPropagation() {}, preventDefault() {} });
    }
  }
  click(): void {
    if (this.disabled) return;
    this.dispatch("click");
  }
  getBoundingClientRect() {
    return { ...this.rect };
  }

  findAll(predicate: (el: SafeElement) => boolean): SafeElement[] {
    const out: SafeElement[] = [];
    const walk = (node: SafeElement) => {
      if (predicate(node)) out.push(node);
      for (const child of node.children) walk(child);
    };
    walk(this);
    return out;
  }
  find(predicate: (el: SafeElement) => boolean): SafeElement | undefined {
    return this.findAll(predicate)[0];
  }
}

class FakeAudio implements AuditionAudioHandle {
  src: string;
  currentTime = 0;
  playCalls = 0;
  pauseCalls = 0;
  playing = false;
  private readonly listeners = new Map<string, Set<() => void>>();

  constructor(src: string) {
    this.src = src;
  }
  async play(): Promise<void> {
    this.playCalls += 1;
    this.playing = true;
  }
  pause(): void {
    this.pauseCalls += 1;
    this.playing = false;
  }
  addEventListener(type: "ended" | "error" | "pause", listener: () => void): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }
  removeEventListener(type: "ended" | "error" | "pause", listener: () => void): void {
    this.listeners.get(type)?.delete(listener);
  }
  emit(type: "ended" | "error" | "pause"): void {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn();
  }
}

function makeSnapshot(revisions: number[], previewRev: number | null, sessionId = "sess-1"): StudioProjectSnapshot {
  return {
    projectSessionId: sessionId,
    workspaceDir: "/tmp/demo-game",
    canonicalWorkspaceDir: "/tmp/demo-game",
    project: {
      projectId: "proj-1",
      name: "极光机甲赛",
      engineId: "three-3d",
      skeletonId: "blank",
      createdAt: "2026-12-08T00:00:00.000Z",
    } as StudioProjectSnapshot["project"],
    pointers: {
      projectId: "proj-1",
      updatedAt: "2026-12-08T01:00:00.000Z",
      workerEpoch: 1,
      previewRev,
      casVersion: Math.max(1, revisions.length),
      publishedRev: null,
      publishedDigestLabel: null,
    },
    revisions: revisions.map((rev) => ({
      revision: rev,
      projectId: "proj-1",
      parentRevision: rev > 1 ? rev - 1 : null,
      summary: rev === 1 ? "完成首版可玩骨架" : `第 ${rev} 版玩法与美术打磨`,
      artifactDigestHex: String(rev).repeat(64).slice(0, 64),
      createdAt: "2026-12-08T01:00:00.000Z",
      evidenceId: `ev-${rev}`,
      verificationTrack: "full",
    })) as unknown as StudioProjectSnapshot["revisions"],
    syncState: {
      syncedCasVersion: Math.max(1, revisions.length),
      pendingSyncSourceRev: null,
    } as StudioProjectSnapshot["syncState"],
    activeTurn: null,
    busyByOtherProcess: false,
    needsRepair: false,
    config: null,
    constraints: null,
    assets: [],
  } as unknown as StudioProjectSnapshot;
}

function makePreview(overrides: Partial<PreviewSessionInfo> = {}): PreviewSessionInfo {
  return {
    projectSessionId: "sess-1",
    baseUrl: "http://127.0.0.1:4123",
    origin: "http://127.0.0.1:4123",
    revision: 1,
    isPrebuiltSample: false,
    artifactDigestHex: "a".repeat(64),
    artifactDigestLabel: "aaaaaaaaaaaa",
    bridgeNonce: "nonce-1",
    frameAncestorsOrigin: "file://",
    seed: 42,
    sceneId: "main",
    ...overrides,
  };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("live-growth contract parsing & safety validation", () => {
  it("parses all 3 LiveGrowthEvent variants and rejects malformed payloads", () => {
    const building = parseLiveGrowthEvent({
      type: "live_preview_building",
      probeState: "editing_in_progress",
      message: "正在编写多文件改动...",
      keepingLastGood: true,
      timestamp: "2026-12-08T02:00:00.000Z",
    });
    expect(building).toMatchObject({
      type: "live_preview_building",
      probeState: "editing_in_progress",
      message: "正在编写多文件改动...",
      keepingLastGood: true,
    });

    const updated = parseLiveGrowthEvent({
      type: "live_preview_updated",
      candidateId: CAND_UUID_1,
      artifactDigestHex: "f".repeat(64),
      milestoneIndex: 2,
      stageKind: "model3d",
      badgeLabel: "✨ 新 3D 模型已生成 · 可查看",
      milestoneLabel: "换上3D角色",
      changedFiles: ["assets/hero.glb"],
      buildDurationMs: 140,
      muteByDefault: true,
      timestamp: "2026-12-08T02:00:10.000Z",
    });
    expect(updated).toMatchObject({
      type: "live_preview_updated",
      candidateId: CAND_UUID_1,
      stageKind: "model3d",
      milestoneIndex: 2,
      muteByDefault: true,
    });

    const bubble = parseLiveGrowthEvent({
      type: "live_growth_bubble",
      bubble: {
        bubbleId: "b-vfx-1",
        kind: "vfx",
        title: "新特效已生成",
        vfxSummary: {
          recipeId: "slash-gold",
          layerCount: 4,
          palette: ["#38BDF8", "url(bad)", "#FACC15"],
        },
        timestamp: "2026-12-08T02:00:12.000Z",
      },
    });
    expect(bubble?.type).toBe("live_growth_bubble");
    if (bubble?.type === "live_growth_bubble") {
      expect(bubble.bubble.vfxSummary?.palette).toEqual(["#38BDF8", "#FACC15"]);
    }

    expect(parseLiveGrowthEvent(null)).toBeNull();
    expect(parseLiveGrowthEvent({ type: "unknown_event" })).toBeNull();
    expect(parseLiveGrowthEvent({ type: "live_preview_building", probeState: "bad", message: "x" })).toBeNull();
    // Canonical @pressmake/protocol schema rejects non-UUID candidateId & short artifactDigestHex
    expect(
      parseLiveGrowthEvent({
        type: "live_preview_updated",
        candidateId: "not-a-uuid",
        artifactDigestHex: "f".repeat(64),
        milestoneIndex: 1,
        stageKind: "graybox",
        badgeLabel: "✨ 新画面可查看 · 亮屏骨架",
        milestoneLabel: "亮屏骨架",
        changedFiles: [],
        buildDurationMs: 10,
        muteByDefault: true,
        timestamp: "2026-12-08T02:00:10.000Z",
      }),
    ).toBeNull();
    expect(parseLiveGrowthEvent({ type: "live_preview_updated", candidateId: "", stageKind: "graybox" })).toBeNull();
    expect(parseLiveGrowthEvent({ type: "live_growth_bubble", bubble: { bubbleId: "b", kind: "invalid" } })).toBeNull();
  });

  it("skips committed-workspace draft patch replay for candidate / live-growth previews", () => {
    expect(
      shouldReplayCommittedDraftPatches({
        abActive: false,
        isCandidatePreview: true,
        bridgeConnected: true,
        viewingWorkspaceRevision: true,
        aiPreviewPending: false,
      }),
    ).toBe(false);

    expect(
      shouldReplayCommittedDraftPatches({
        abActive: false,
        isCandidatePreview: false,
        bridgeConnected: true,
        viewingWorkspaceRevision: true,
        aiPreviewPending: false,
      }),
    ).toBe(true);
  });

  it("strictly validates image/audio data URLs and hex color swatches", () => {
    expect(isSafeImageDataUrl(TINY_PNG_DATA_URL)).toBe(true);
    expect(isSafeImageDataUrl("data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=")).toBe(false);
    expect(isSafeImageDataUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeImageDataUrl("https://evil.example/a.png")).toBe(false);

    expect(isSafeAudioDataUrl(TINY_WAV_DATA_URL)).toBe(true);
    expect(isSafeAudioDataUrl("data:text/html;base64,PHNjcmlwdD4=")).toBe(false);
    expect(isSafeAudioDataUrl("file:///etc/passwd")).toBe(false);

    expect(isSafeHexColor("#38bdf8")).toBe(true);
    expect(isSafeHexColor("#fff")).toBe(true);
    expect(isSafeHexColor("#38bdf8aa")).toBe(true);
    expect(isSafeHexColor("url(javascript:alert(1))")).toBe(false);
    expect(isSafeHexColor("#123; color: red")).toBe(false);
  });
});

describe("SingleStageController muted live-growth preview helpers", () => {
  it("appends pm_muted=1 cleanly while preserving existing query params and posts pm:preview:setMuted to exact origin", async () => {
    const stage = new SingleStageController();
    const preview = makePreview({ baseUrl: "http://127.0.0.1:4123/?custom=keep" });

    const mutedUrl = stage.buildPreviewUrl(preview, true, true);
    expect(mutedUrl).toContain("custom=keep");
    expect(mutedUrl).toContain("seed=42");
    expect(mutedUrl).toContain("scene=main");
    expect(mutedUrl).toContain("pm_rev=1");
    expect(mutedUrl).toContain("pm_bridge=1");
    expect(mutedUrl).toContain("pm_muted=1");

    const unmutedUrl = stage.buildPreviewUrl(preview, true, false);
    expect(unmutedUrl).toContain("custom=keep");
    expect(unmutedUrl).not.toContain("pm_muted");

    // Preserve trailing slash on subpath baseUrls so relative ./assets and ./game.js resolve inside the subpath
    const subpathUrl = new URL(
      stage.buildPreviewUrl(makePreview({ baseUrl: "http://127.0.0.1:4123/draft" }), true, false),
    );
    expect(subpathUrl.pathname).toBe("/draft/");
    expect(subpathUrl.searchParams.get("pm_bridge")).toBe("1");

    // Safe no-op before mount
    expect(stage.setPreviewMuted(true)).toBe(false);

    const postMessage = vi.fn();
    let src = "about:blank";
    const iframe = Object.assign(new EventTarget(), {
      contentWindow: { postMessage },
    });
    Object.defineProperty(iframe, "src", {
      get: () => src,
      set: (url: string) => {
        src = url;
        queueMicrotask(() => iframe.dispatchEvent(new Event("load")));
      },
    });

    const res = await stage.mount(iframe as unknown as HTMLIFrameElement, {
      preview: makePreview(),
      enableBridge: false,
      muted: true,
    });
    expect(res.mounted).toBe(true);
    expect(src).toContain("pm_muted=1");
    expect(stage.isPreviewMuted()).toBe(true);

    expect(stage.setPreviewMuted(false)).toBe(true);
    expect(stage.isPreviewMuted()).toBe(false);
    expect(postMessage).toHaveBeenCalledTimes(2);
    expect(postMessage).toHaveBeenCalledWith(
      { type: "pm:preview:setMuted", protocolVersion: 1, nonce: preview.bridgeNonce, requestSeq: 2, muted: false },
      "http://127.0.0.1:4123",
    );

    // Verified pm:preview:muteAck updates awaitingGesture state & rejects spoofed origins/sources
    const ackCb = vi.fn();
    stage.onMuteAck(ackCb);
    expect(
      stage.handleMuteAckMessageEvent({
        origin: "http://127.0.0.1:9999",
        source: iframe.contentWindow,
        data: { type: "pm:preview:muteAck", protocolVersion: 1, nonce: preview.bridgeNonce, requestSeq: 2, muted: false, awaitingGesture: true },
      }),
    ).toBeNull();
    expect(
      stage.handleMuteAckMessageEvent({
        origin: "http://127.0.0.1:4123",
        source: {},
        data: { type: "pm:preview:muteAck", protocolVersion: 1, nonce: preview.bridgeNonce, requestSeq: 2, muted: false, awaitingGesture: true },
      }),
    ).toBeNull();
    expect(ackCb).not.toHaveBeenCalled();

    const verifiedAck = stage.handleMuteAckMessageEvent({
      origin: "http://127.0.0.1:4123",
      source: iframe.contentWindow,
      data: { type: "pm:preview:muteAck", protocolVersion: 1, nonce: preview.bridgeNonce, requestSeq: 2, muted: false, awaitingGesture: true },
    });
    expect(verifiedAck).toEqual({ muted: false, awaitingGesture: true });
    expect(stage.isMuteAwaitingGesture()).toBe(true);
    expect(ackCb).toHaveBeenCalledWith({ muted: false, awaitingGesture: true });
  });

  it("checks stage ownership after capture and restores the previous URL and mute on a rejected candidate", async () => {
    const originalWindow = globalThis.window;
    const fakeWindow = new EventTarget();
    vi.stubGlobal("window", fakeWindow);
    const stage = new SingleStageController();
    const previous = makePreview({ revision: 1, bridgeNonce: "" });
    const candidate = makePreview({ isDraft: true, candidateId: CAND_UUID_1, origin: "http://127.0.0.1:4124", baseUrl: "http://127.0.0.1:4124" });
    const navigations: string[] = [];
    const target = {
      postMessage(data: { type: string }) {
        if (data.type !== "pm:preview:checkFrame") return;
        fakeWindow.dispatchEvent(Object.assign(new Event("message"), { source: target, origin: candidate.origin,
          data: { type: "pm:preview:frameReady", protocolVersion: 1, nonce: candidate.bridgeNonce, artifactDigestHex: candidate.artifactDigestHex },
        }));
      },
    };
    const iframe = Object.assign(new EventTarget(), { contentWindow: target });
    Object.defineProperty(iframe, "src", {
      get: () => navigations.at(-1) ?? "about:blank",
      set: (url: string) => {
        navigations.push(url);
        queueMicrotask(() => iframe.dispatchEvent(new Event("load")));
      },
    });
    const frame = iframe as unknown as HTMLIFrameElement;
    const settle = vi.fn(async (_accept: boolean) => false);
    const freeze = vi.fn((_url: string | null) => {});
    try {
      await stage.mount(frame, { preview: previous, muted: true, enableBridge: false });
      const currentUrl = navigations.at(-1);
      const run = await stage.mount(frame, {
        preview: candidate, enableBridge: false, captureFreezeFrame: true,
        captureRect: async () => TINY_PNG_DATA_URL,
        onFreezeFrame: freeze,
        candidateSwap: { canLeaveCurrentFrame: () => false, canRestore: () => true, settle },
      });
      expect(run.mounted).toBe(false);
      expect(navigations).toEqual([currentUrl]);
      expect(stage.getCurrentPreview()).toBe(previous);
      expect(settle.mock.calls).toEqual([[false]]);

      const rejected = await stage.mount(frame, {
        preview: candidate, enableBridge: false, captureFreezeFrame: true,
        captureRect: async () => TINY_PNG_DATA_URL,
        onFreezeFrame: freeze,
        candidateSwap: { canLeaveCurrentFrame: () => true, canRestore: () => true, settle },
      });
      expect(rejected.mounted).toBe(false);
      expect(settle.mock.calls).toEqual([[false], [true], [false]]);
      expect(navigations.some((url) => url.startsWith(candidate.origin))).toBe(true);
      expect(navigations.at(-1)).toBe(currentUrl);
      expect(stage.getCurrentPreview()).toBe(previous);
      expect(stage.isPreviewMuted()).toBe(true);
      expect(freeze.mock.calls.map(([url]) => url)).toEqual([null, TINY_PNG_DATA_URL, null]);
    } finally {
      stage.dispose();
      vi.stubGlobal("window", originalWindow);
    }
  });
});

describe("LiveGrowthController stage HUD, bubbles, audio audition & milestone timeline", () => {
  let prevDocument: unknown;
  let prevWindow: unknown;
  let hudEl: SafeElement;
  let bubblesEl: SafeElement;
  let timelineEl: SafeElement;

  beforeEach(() => {
    prevDocument = globalThis.document;
    prevWindow = globalThis.window;
    (globalThis as unknown as { document: unknown }).document = {
      createElement: (tag: string) => new SafeElement(tag),
      createElementNS: (_ns: string, tag: string) => new SafeElement(tag),
    };
    (globalThis as unknown as { window: unknown }).window = {
      innerWidth: 1280,
      innerHeight: 800,
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
    };
    hudEl = new SafeElement("div");
    bubblesEl = new SafeElement("aside");
    timelineEl = new SafeElement("section");
  });

  afterEach(() => {
    (globalThis as unknown as { document: unknown }).document = prevDocument;
    (globalThis as unknown as { window: unknown }).window = prevWindow;
  });

  it("handles calm live_preview_building, auto-mounts live_preview_updated muted, toggles unmute live, and captures thumbnail", async () => {
    let snap: StudioProjectSnapshot | null = makeSnapshot([], null);
    let mountedPreview: PreviewSessionInfo | null = null;
    const setPreviewMuted = vi.fn(() => true);
    const onMountLiveCandidate = vi.fn(async (candidateId: string) => {
      const digest = candidateId === CAND_UUID_1 ? "b".repeat(64) : "c".repeat(64);
      mountedPreview = makePreview({
        isDraft: true,
        candidateId,
        artifactDigestHex: digest,
        revision: null,
        turnToken: "turn-1",
      });
      return { ok: true as const, preview: mountedPreview };
    });
    const onCaptureThumbnail = vi.fn(async () => TINY_PNG_DATA_URL);
    const onChromeUpdated = vi.fn();

    const ctrl = createLiveGrowthController({
      hudContainer: hudEl as unknown as HTMLElement,
      bubblesContainer: bubblesEl as unknown as HTMLElement,
      timelineContainer: timelineEl as unknown as HTMLElement,
      getSnapshot: () => snap,
      getMountedPreview: () => mountedPreview,
      getActiveTurnToken: () => "turn-1",
      isProjectSwitching: () => false,
      setPreviewMuted,
      onMountLiveCandidate,
      onCaptureThumbnail,
      onChromeUpdated,
      captureThumbnailDelayMs: 0,
    });

    ctrl.beginTurn("turn-1", "sess-1");

    // 1. Calm building event stays suppressed while blank stage awaits its first real AI preview
    const handledBuild = ctrl.handleStudioEvent({
      seq: 1,
      projectId: "proj-1",
      projectSessionId: "sess-1",
      turnToken: "turn-1",
      timestamp: "2026-12-08T02:01:00.000Z",
      event: {
        type: "live_preview_building",
        probeState: "editing_in_progress",
        message: "正在编写多文件改动...",
        keepingLastGood: true,
        timestamp: "2026-12-08T02:01:00.000Z",
      },
    });
    expect(handledBuild).toBe(true);
    expect(hudEl.classList.contains("hidden")).toBe(true);
    expect(onMountLiveCandidate).not.toHaveBeenCalled();

    // 2. Live update auto-mounts with captureFreeze + default muted=true + isLiveGrowth=true
    const handledUpdate = ctrl.handleStudioEvent({
      seq: 2,
      projectId: "proj-1",
      projectSessionId: "sess-1",
      turnToken: "turn-1",
      timestamp: "2026-12-08T02:01:05.000Z",
      event: {
        type: "live_preview_updated",
        candidateId: CAND_UUID_1,
        artifactDigestHex: "b".repeat(64),
        milestoneIndex: 1,
        stageKind: "model3d",
        badgeLabel: "✨ 新 3D 模型已生成 · 可查看",
        milestoneLabel: "换上3D角色",
        changedFiles: ["assets/hero.glb"],
        buildDurationMs: 160,
        muteByDefault: true,
        timestamp: "2026-12-08T02:01:05.000Z",
      },
    });
    expect(handledUpdate).toBe(true);
    expect(onMountLiveCandidate).toHaveBeenCalledWith(CAND_UUID_1, expect.objectContaining({
      captureFreeze: true,
      muted: true,
      isLiveGrowth: true,
    }));
    await flushMicrotasks();

    expect(hudEl.classList.contains("hidden")).toBe(false);
    expect(timelineEl.textContent).toContain("画面预览 · 玩法待验证");
    expect(timelineEl.textContent).not.toContain("就绪");
    expect(hudEl.textContent).not.toContain("✨");
    expect(onCaptureThumbnail).toHaveBeenCalledTimes(1);
    expect(onChromeUpdated).toHaveBeenCalled();

    const handledBuildOnLive = ctrl.handleStudioEvent({
      seq: 21,
      projectId: "proj-1",
      projectSessionId: "sess-1",
      turnToken: "turn-1",
      timestamp: "2026-12-08T02:01:08.000Z",
      event: {
        type: "live_preview_building",
        probeState: "editing_in_progress",
        message: "正在编写多文件改动...",
        keepingLastGood: true,
        timestamp: "2026-12-08T02:01:08.000Z",
      },
    });
    expect(handledBuildOnLive).toBe(true);
    expect(hudEl.classList.contains("hidden")).toBe(false);
    expect(timelineEl.textContent).toContain("画面预览 · 玩法待验证");
    expect(timelineEl.find(node => node.tagName === "IMG")).toBeUndefined();

    // 3. Click Mute/Unmute button toggles live without reloading
    const muteBtn = hudEl.find((node) => node.dataset.action === "toggle-mute");
    expect(muteBtn).toBeDefined();
    expect(muteBtn?.textContent).toContain("开启游戏声音");
    muteBtn!.click();
    expect(setPreviewMuted).toHaveBeenCalledWith(false);
    expect(ctrl.isAutoMuted()).toBe(false);

    const muteBtnAfter = hudEl.find((node) => node.dataset.action === "toggle-mute");
    expect(muteBtnAfter?.textContent).toContain("静音");
    expect(muteBtnAfter?.textContent).not.toContain("已静音");

    // Awaiting gesture ack displays calm user-gesture hint
    ctrl.handleMuteAck({ muted: false, awaitingGesture: true });
    expect(hudEl.find((node) => node.dataset.action === "toggle-mute")?.textContent).toContain("点一下画面开启声音");
    ctrl.handleMuteAck({ muted: false, awaitingGesture: false });

    // 4. An occupied stage offers a manual update and retains the explicit unmute choice
    ctrl.handleStudioEvent({
      seq: 3,
      projectId: "proj-1",
      projectSessionId: "sess-1",
      turnToken: "turn-1",
      timestamp: "2026-12-08T02:01:12.000Z",
      event: {
        type: "live_preview_updated",
        candidateId: CAND_UUID_2,
        artifactDigestHex: "c".repeat(64),
        milestoneIndex: 2,
        stageKind: "vfx_audio",
        badgeLabel: "✨ 新特效已生成 · 可查看",
        milestoneLabel: "接入技能特效",
        changedFiles: ["src/vfx/slash.vfx.json"],
        buildDurationMs: 120,
        muteByDefault: true,
        timestamp: "2026-12-08T02:01:12.000Z",
      },
    });
    expect(onMountLiveCandidate).toHaveBeenCalledTimes(1);
    expect(ctrl.applyPendingCandidate()).toBe(true);
    await flushMicrotasks();
    expect(onMountLiveCandidate).toHaveBeenLastCalledWith(CAND_UUID_2, expect.objectContaining({
      captureFreeze: true,
      muted: false,
      isLiveGrowth: true,
    }));

    // 5. Turn commits cleanly -> transitions in-turn checkpoints into committed revisions & hides active HUD pill
    snap = makeSnapshot([1], 1);
    mountedPreview = makePreview({ revision: 1 });
    ctrl.finishTurn("committed", snap, mountedPreview);
    expect(hudEl.classList.contains("hidden")).toBe(true);
    expect(ctrl.hasLivePreview()).toBe(false);
    ctrl.dispose();
  });

  it("never interrupts an actively playing user in stageFrame, offers one manual switch, deduplicates candidate_preview_ready, and only inherits thumbnails on exact digest match", async () => {
    const fakeStageFrame = new SafeElement("iframe");
    let activeElement: unknown = null;
    let pointerLockElement: unknown = null;
    (globalThis as unknown as { document: Record<string, unknown> }).document = {
      createElement: (tag: string) => new SafeElement(tag),
      createElementNS: (_ns: string, tag: string) => new SafeElement(tag),
      get activeElement() {
        return activeElement;
      },
      get pointerLockElement() {
        return pointerLockElement;
      },
    };

    const digest1 = "1".repeat(64);
    const digest2 = "2".repeat(64);
    const digest3 = "3".repeat(64);
    let activeTurnToken = "turn-play";
    let snap: StudioProjectSnapshot | null = makeSnapshot([], null);
    let mountedPreview: PreviewSessionInfo | null = null;
    const getMountedPreview = (): PreviewSessionInfo | null => mountedPreview;
    const onMountLiveCandidate = vi.fn(async (candidateId: string) => {
      const digest = candidateId === CAND_UUID_1 ? digest1 : candidateId === CAND_UUID_2 ? digest2 : digest3;
      mountedPreview = makePreview({
        isDraft: true,
        candidateId,
        artifactDigestHex: digest,
        revision: null,
        turnToken: activeTurnToken,
      });
      return { ok: true as const, preview: mountedPreview };
    });

    const ctrl = createLiveGrowthController({
      hudContainer: hudEl as unknown as HTMLElement,
      bubblesContainer: bubblesEl as unknown as HTMLElement,
      timelineContainer: timelineEl as unknown as HTMLElement,
      getSnapshot: () => snap,
      getMountedPreview,
      getActiveTurnToken: () => activeTurnToken,
      getActiveTab: () => "game",
      getStageFrame: () => fakeStageFrame,
      isProjectSwitching: () => false,
      setPreviewMuted: vi.fn(),
      onMountLiveCandidate,
      onCaptureThumbnail: async () => TINY_PNG_DATA_URL_2,
      captureThumbnailDelayMs: 0,
    });

    ctrl.beginTurn("turn-play", "sess-1");

    // 1. Blank stage auto-mounts first candidate immediately (muted=true)
    ctrl.handleStudioEvent({
      seq: 1,
      projectId: "proj-1",
      projectSessionId: "sess-1",
      turnToken: "turn-play",
      timestamp: "2026-12-08T02:20:00.000Z",
      event: {
        type: "live_preview_updated",
        candidateId: CAND_UUID_1,
        artifactDigestHex: digest1,
        milestoneIndex: 1,
        stageKind: "graybox",
        badgeLabel: "✨ 新画面可查看 · 亮屏骨架",
        milestoneLabel: "亮屏骨架",
        changedFiles: ["src/main.ts"],
        buildDurationMs: 90,
        muteByDefault: true,
        thumbnailDataUrl: TINY_PNG_DATA_URL,
        timestamp: "2026-12-08T02:20:00.000Z",
      },
    });
    await flushMicrotasks();
    expect(onMountLiveCandidate).toHaveBeenCalledTimes(1);
    expect(getMountedPreview()?.candidateId).toBe(CAND_UUID_1);

    ctrl.handleCandidatePreviewReady(CAND_UUID_1, digest1, "turn-play", true);
    expect(onMountLiveCandidate).toHaveBeenCalledTimes(1);
    expect(timelineEl.textContent).toContain("草稿可玩 · 尚未保存");

    // 2. User focuses inside stageFrame (actively playing!) -> subsequent update MUST NOT auto-swap!
    activeElement = fakeStageFrame;
    ctrl.handleStudioEvent({
      seq: 2,
      projectId: "proj-1",
      projectSessionId: "sess-1",
      turnToken: "turn-play",
      timestamp: "2026-12-08T02:20:10.000Z",
      event: {
        type: "live_preview_updated",
        candidateId: CAND_UUID_2,
        artifactDigestHex: digest2,
        milestoneIndex: 2,
        stageKind: "model3d",
        badgeLabel: "✨ 新 3D 模型已生成 · 可查看",
        milestoneLabel: "换上3D角色",
        changedFiles: ["assets/hero.glb"],
        buildDurationMs: 110,
        muteByDefault: true,
        thumbnailDataUrl: TINY_PNG_DATA_URL_2,
        timestamp: "2026-12-08T02:20:10.000Z",
      },
    });
    await flushMicrotasks();
    expect(onMountLiveCandidate).toHaveBeenCalledTimes(1);
    expect(getMountedPreview()?.candidateId).toBe(CAND_UUID_1);

    const swapBtn = timelineEl.find((n) => n.dataset.action === "apply-pending-candidate");
    expect(swapBtn).toBeDefined();
    expect(swapBtn?.textContent).toBe("试新版");
    expect(swapBtn?.textContent).not.toContain("✨");
    expect(swapBtn?.dataset.candidateId).toBe(CAND_UUID_2);

    // A third update while user is still playing coalesces cleanly to the latest pending candidate
    ctrl.handleStudioEvent({
      seq: 3,
      projectId: "proj-1",
      projectSessionId: "sess-1",
      turnToken: "turn-play",
      timestamp: "2026-12-08T02:20:20.000Z",
      event: {
        type: "live_preview_updated",
        candidateId: CAND_UUID_3,
        artifactDigestHex: digest3,
        milestoneIndex: 3,
        stageKind: "vfx_audio",
        badgeLabel: "✨ 新特效已生成 · 可查看",
        milestoneLabel: "接入技能特效",
        changedFiles: ["src/vfx/slash.vfx.json"],
        buildDurationMs: 100,
        muteByDefault: true,
        thumbnailDataUrl: TINY_PNG_DATA_URL_2,
        timestamp: "2026-12-08T02:20:20.000Z",
      },
    });
    expect(onMountLiveCandidate).toHaveBeenCalledTimes(1);
    const latestSwapBtn = timelineEl.find((n) => n.dataset.action === "apply-pending-candidate");
    expect(latestSwapBtn?.dataset.candidateId).toBe(CAND_UUID_3);

    expect(latestSwapBtn).toBe(swapBtn);
    latestSwapBtn!.click();
    await flushMicrotasks();
    expect(onMountLiveCandidate).toHaveBeenCalledTimes(2);
    expect(onMountLiveCandidate).toHaveBeenLastCalledWith(CAND_UUID_3, expect.objectContaining({
      captureFreeze: true,
      muted: true,
      isLiveGrowth: true,
    }));
    expect(timelineEl.find((n) => n.dataset.action === "apply-pending-candidate")).toBeUndefined();

    // Verify pure shouldDeferLiveAutoSwap helper covers pointerLock, annotate, record, A/B, tuning, and non-game tab
    expect(shouldDeferLiveAutoSwap({ hasMountedPreview: true, pointerLockElement: {} })).toBe(true);
    expect(shouldDeferLiveAutoSwap({ hasMountedPreview: true, isAnnotating: true })).toBe(true);
    expect(shouldDeferLiveAutoSwap({ hasMountedPreview: true, isRecording: true })).toBe(true);
    expect(shouldDeferLiveAutoSwap({ hasMountedPreview: true, isAbComparing: true })).toBe(true);
    expect(shouldDeferLiveAutoSwap({ hasMountedPreview: true, isTuningActive: true })).toBe(true);
    expect(shouldDeferLiveAutoSwap({ hasMountedPreview: true, activeTab: "code" })).toBe(true);
    expect(shouldDeferLiveAutoSwap({ hasMountedPreview: true, activeTab: "game" })).toBe(true);

    // 4. Safe thumbnail provenance: mismatching committed artifactDigestHex MUST NOT inherit live thumbnail!
    const mismatchSnap = makeSnapshot([1], 1);
    (mismatchSnap.revisions[0] as unknown as { artifactDigestHex: string }).artifactDigestHex = "f".repeat(64);
    ctrl.finishTurn("committed", mismatchSnap, makePreview({ revision: 1, artifactDigestHex: "f".repeat(64) }));
    expect(ctrl.getCommittedThumbnail(1, "f".repeat(64))).toBeUndefined();

    // 5. Exact matching committed artifactDigestHex DOES inherit the live thumbnail!
    activeTurnToken = "turn-match";
    ctrl.beginTurn("turn-match", "sess-1");
    ctrl.handleStudioEvent({
      seq: 10,
      projectId: "proj-1",
      projectSessionId: "sess-1",
      turnToken: "turn-match",
      timestamp: "2026-12-08T02:25:00.000Z",
      event: {
        type: "live_preview_updated",
        candidateId: CAND_UUID_2,
        artifactDigestHex: "2".repeat(64),
        milestoneIndex: 1,
        stageKind: "polish",
        badgeLabel: "✨ 实机试玩通过 · 可试玩",
        milestoneLabel: "成品打磨",
        changedFiles: ["src/main.ts"],
        buildDurationMs: 80,
        muteByDefault: true,
        timestamp: "2026-12-08T02:25:00.000Z",
      },
    });
    expect(ctrl.applyPendingCandidate()).toBe(true);
    await flushMicrotasks();
    const matchSnap = makeSnapshot([1, 2], 2);
    ctrl.finishTurn("committed", matchSnap, makePreview({ revision: 2, artifactDigestHex: digest2 }));
    expect(ctrl.getCommittedThumbnail(2, digest2)).toBe(TINY_PNG_DATA_URL_2);
    expect(ctrl.getCommittedThumbnail(2, digest1)).toBeUndefined();
    expect(ctrl.getCommittedThumbnail(2, undefined)).toBeUndefined();
    expect(ctrl.getCommittedThumbnail(2, "")).toBeUndefined();
    expect(ctrl.getCommittedThumbnail(99, undefined)).toBeUndefined();

    pointerLockElement = null;
    activeElement = null;
    ctrl.dispose();
  });

  function stageHarness() {
    const snap = makeSnapshot([], null);
    const frame = Object.assign(new SafeElement("iframe"), {
      focus: vi.fn(() => { Object.assign(document, { activeElement: frame }); }),
    });
    const requests: Array<{ id: string; options: LiveGrowthMountCandidateOptions; resolve: (r: LiveMountResult) => void }> = [];
    const diagnostic = vi.fn();
    const metric = vi.fn();
    let mounted: PreviewSessionInfo | null = null;
    const guards = { recording: false, annotating: false, comparing: false, tuning: false, picking: false,
      visible: true, switching: false, tab: "game" };
    const ctrl = createLiveGrowthController({
      hudContainer: hudEl as unknown as HTMLElement, bubblesContainer: bubblesEl as unknown as HTMLElement,
      timelineContainer: timelineEl as unknown as HTMLElement,
      getSnapshot: () => snap, getMountedPreview: () => mounted,
      getActiveTurnToken: () => "turn", getActiveTab: () => guards.tab,
      getStageFrame: () => frame, isProjectSwitching: () => guards.switching,
      isStageVisible: () => guards.visible, isStageRecording: () => guards.recording,
      isAnnotatorOpen: () => guards.annotating, isAbComparing: () => guards.comparing,
      isTuningActive: () => guards.tuning, isPickModeActive: () => guards.picking,
      setPreviewMuted: vi.fn(), onDiagnostic: diagnostic, onTurnMetric: metric,
      onMountLiveCandidate: (id, options) => new Promise(resolve => requests.push({ id, options, resolve })),
    });
    ctrl.beginTurn("turn", "sess-1");
    const button = () => timelineEl.find(el => el.classList.contains("pm-lg-primary"))!;
    const ready = (id: string, verified = false) => ctrl.handleCandidatePreviewReady(id, "a".repeat(64), "turn", verified);
    const finish = async (index: number, ok = true) => {
      const req = requests[index]!;
      const preview = makePreview({ candidateId: req.id, turnToken: "turn", revision: null, isDraft: true });
      if (ok && !req.options.signal.aborted) mounted = preview;
      req.resolve(ok ? { ok: true, preview } : { ok: false, reason: "frame", restored: !!mounted });
      await flushMicrotasks();
    };
    return { ctrl, requests, button, frame, guards, ready, finish, diagnostic, metric, snap, mounted: () => mounted };
  }

  it("offers controls without a full verification claim and preserves a running original even without frame focus", async () => {
    const h = stageHarness();
    h.ready(CAND_UUID_1);
    expect(h.button().hidden).toBe(true);
    await h.finish(0);
    expect(h.button().textContent).toBe("试操作");
    expect(timelineEl.textContent).toContain("桌面操作已测试 · 尚未保存");
    expect(h.frame.focus).not.toHaveBeenCalled();
    expect(h.metric).not.toHaveBeenCalledWith("first-playable", expect.anything());
    h.ctrl.noteDraftPlaying!({ ...h.mounted()!, turnToken: "other" });
    expect(h.ctrl.isPlayingDraft!()).toBe(false);
    h.ctrl.noteDraftPlaying!(h.mounted()!);
    expect(h.ctrl.isPlayingDraft!()).toBe(true);
    h.ready(CAND_UUID_2, true);
    expect(h.requests).toHaveLength(1);
    expect(h.button().textContent).toBe("试新版");
    expect(h.frame.focus).not.toHaveBeenCalled();
    h.ctrl.fenceTurn("turn");
    expect(h.ctrl.isPlayingDraft!()).toBe(true);
    h.ctrl.resetForProjectSwitch("other");
    expect(h.ctrl.isPlayingDraft!()).toBe(false);
    h.ctrl.dispose();
  });

  it("keeps the desktop trial ahead of newer compile-only builds while the stage is hidden", async () => {
    const h = stageHarness();
    h.guards.visible = false;
    h.ready(CAND_UUID_1);
    const timestamp = new Date().toISOString();
    h.ctrl.handleStudioEvent({
      seq: 2, projectId: "proj-1", projectSessionId: "sess-1", turnToken: "turn", timestamp,
      event: {
        type: "live_preview_updated", candidateId: CAND_UUID_2, artifactDigestHex: "b".repeat(64),
        milestoneIndex: 2, stageKind: "gameplay", badgeLabel: "New script", milestoneLabel: "Update",
        changedFiles: ["src/main.ts"], buildDurationMs: 90, muteByDefault: true, timestamp,
      },
    });
    expect(h.requests).toHaveLength(0);
    h.guards.visible = true;
    h.ctrl.refreshStageAvailability!();
    expect(h.requests[0]?.id).toBe(CAND_UUID_1);
    await h.finish(0);
    expect(h.button().textContent).toBe("试操作");
    h.ctrl.dispose();
  });

  it("prioritizes an identified checkpoint over a pending visual and preserves it across later drafts", async () => {
    const h = stageHarness();
    h.ready(CAND_UUID_1);
    expect(h.requests).toHaveLength(1);
    h.ctrl.setDeepStageProgress!({
      jobId: "test", depthMode: "deep-aaa", hasOwner: true, paused: false, resumable: false,
      stageReceipts: [], activeAssetJobs: [], elapsedMs: 0, estimatedCostUsd: 0, unmetRequirements: [],
      previewActivity: { testing: false, checkpointCandidateId: CAND_UUID_2 },
    });
    h.ready(CAND_UUID_2, true);
    expect(h.requests[0]!.options.signal.aborted).toBe(true);
    h.ready(CAND_UUID_3);
    await h.finish(0, false);
    expect(h.requests[1]?.id).toBe(CAND_UUID_2);
    await h.finish(1);
    expect(timelineEl.textContent).toContain("已锁定");
    expect(timelineEl.textContent).toContain("尚未保存");
    h.ready(CAND_UUID_4, true);
    expect(h.requests).toHaveLength(2);
    expect(h.button().dataset.candidateId).toBe(CAND_UUID_4);
    h.button().click();
    await h.finish(2);
    expect(timelineEl.textContent).toContain("另一份可玩草稿");
    expect(h.button().dataset.candidateId).toBe(CAND_UUID_2);
    expect(h.requests).toHaveLength(3);
    h.ctrl.dispose();
  });

  it("does not resurrect a retired preview on a delayed ready receipt", async () => {
    const h = stageHarness();
    h.ready(CAND_UUID_1);
    h.ctrl.handleCandidateEvicted(CAND_UUID_1, "turn");
    await h.finish(0, false);
    expect(h.ready(CAND_UUID_1, true)).toBe(false);
    expect(h.requests).toHaveLength(1);
    expect(h.ctrl.hasSeenCandidate(CAND_UUID_1)).toBe(false);
    h.ctrl.dispose();
  });

  it("exposes failed checkpoint mounts and allows a retry without claiming a playable frame", async () => {
    const h = stageHarness();
    h.ctrl.setDeepStageProgress!({
      jobId: "test", depthMode: "deep-aaa", hasOwner: true, paused: false, resumable: false,
      stageReceipts: [], activeAssetJobs: [], elapsedMs: 0, estimatedCostUsd: 0, unmetRequirements: [],
      previewActivity: { testing: false, checkpointCandidateId: CAND_UUID_1 },
    });
    h.ready(CAND_UUID_1, true);
    await h.finish(0, false);
    expect(timelineEl.textContent).toContain("未能打开预览");
    expect(h.button().textContent).toBe("重试");
    h.button().click();
    expect(h.requests[1]?.options.intent).toBe("manual");
    h.ctrl.fenceTurn("turn");
    expect(h.requests[1]?.options.signal.aborted).toBe(true);
    await h.finish(1);
    expect(h.metric.mock.calls.map(call => call[0])).not.toContain("first-playable");
    h.ctrl.dispose();
  });

  it("keeps automatic first-frame probes quiet but offers retry for an explicit failed open", async () => {
    const h = stageHarness();
    expect(timelineEl.textContent).toContain("正在制作第一版");
    h.ready(CAND_UUID_1);
    expect(timelineEl.textContent).toContain("正在打开草稿");
    expect(h.button().hidden).toBe(true);
    await h.finish(0, false);
    const retry = h.button();
    expect(timelineEl.textContent).not.toContain("草稿没能打开");
    expect(retry.hidden).toBe(true);
    h.ready(CAND_UUID_1);
    expect(h.requests).toHaveLength(1);
    expect(h.ctrl.applyPendingCandidate()).toBe(true);
    expect(h.requests[1]?.options.intent).toBe("manual");
    await h.finish(1, false);
    expect(timelineEl.textContent).toContain("草稿没能打开");
    expect(retry.textContent).toBe("重试");
    retry.click();
    Object.assign(document, { activeElement: new SafeElement("textarea") });
    await h.finish(2);
    expect(h.frame.focus).not.toHaveBeenCalled();
    expect(timelineEl.textContent).toContain("桌面操作已测试 · 尚未保存");
    expect(timelineEl.textContent).not.toContain("草稿可玩");
    h.ready(CAND_UUID_1, true);
    expect(h.requests).toHaveLength(3);
    expect(h.metric.mock.calls.map(call => call[0])).toEqual(["first-build", "first-confirmed-frame", "first-playable"]);
    expect(timelineEl.textContent).toContain("草稿可玩 · 尚未保存");
    setActiveWorkbenchLocale("en-US");
    h.ctrl.refreshLocale?.();
    expect(timelineEl.textContent + hudEl.textContent).not.toMatch(/[一-鿿]/);
    expect(hudEl.textContent).toBe("Unmute Game");
    h.ctrl.setAutoMuted(false);
    expect(hudEl.textContent).toBe("Mute Game");
    setActiveWorkbenchLocale("zh-CN");
    h.ctrl.dispose();
  });

  it.each([false, true])("pins C while A settles (positive ACK already started: %s) and D stays pending", async confirming => {
    const h = stageHarness();
    h.ready(CAND_UUID_1);
    if (confirming) h.requests[0]!.options.trace("confirm");
    h.ready(CAND_UUID_2);
    h.button().click();
    h.ready(CAND_UUID_3);
    h.button().click();
    h.ready(CAND_UUID_4);
    expect(h.requests[0]!.options.signal.aborted).toBe(!confirming);
    expect(h.requests).toHaveLength(1);
    await h.finish(0);
    expect(h.requests.map(r => r.id)).toEqual([CAND_UUID_1, CAND_UUID_3]);
    expect(h.requests[1]!.options.intent).toBe("manual");
    await h.finish(1);
    expect(h.frame.focus).toHaveBeenCalledTimes(1);
    expect(h.button().dataset.candidateId).toBe(CAND_UUID_4);
    expect(h.requests).toHaveLength(2);
    expect(JSON.stringify(h.diagnostic.mock.calls)).not.toContain("nonce");
    h.ctrl.dispose();
  });

  it("does not wait on a stalled prepare or accept its late completion after C mounts", async () => {
    const h = stageHarness();
    h.ready(CAND_UUID_1);
    h.ready(CAND_UUID_2);
    h.button().click();
    h.ready(CAND_UUID_3);
    h.button().click();
    await flushMicrotasks();
    expect(h.requests.map(request => request.id)).toEqual([CAND_UUID_1, CAND_UUID_3]);
    await h.finish(1);
    expect(h.frame.focus).toHaveBeenCalledTimes(1);
    expect(h.requests[0]?.options.canSwap()).toBe(false);
    const before = timelineEl.textContent;
    await h.finish(0);
    expect(timelineEl.textContent).toBe(before);
    expect(h.frame.focus).toHaveBeenCalledTimes(1);
    h.ctrl.dispose();
  });

  it("follows distinct snapshots after failed probes, retires retries, and fences late ACKs", async () => {
    const h = stageHarness();
    h.ready(CAND_UUID_1);
    h.ready(CAND_UUID_2);
    await h.finish(0, false);
    expect(h.requests[1]?.id).toBe(CAND_UUID_2);
    await h.finish(1, false);
    h.ctrl.handleCandidateEvicted(CAND_UUID_2, "turn");
    expect(h.ctrl.hasSeenCandidate(CAND_UUID_2, "a".repeat(64))).toBe(false);
    expect(h.button().hidden).toBe(true);
    expect(timelineEl.textContent).toContain("正在制作第一版");
    h.ready(CAND_UUID_3, true);
    expect(h.requests).toHaveLength(3);
    expect(h.requests[2]?.options.intent).toBe("auto");
    h.ctrl.fenceTurn("turn");
    await h.finish(2);
    expect(h.frame.focus).not.toHaveBeenCalled();
    expect(h.button().hidden).toBe(true);
    expect(h.ctrl.hasMilestoneCandidate(CAND_UUID_3)).toBe(false);
    expect(h.ready(CAND_UUID_4)).toBe(false);
    h.ctrl.dispose();
  });

  it("keeps same-digest IDs distinct, upgrades the untouched first visual once and focuses Play without reload", async () => {
    const h = stageHarness();
    h.ready(CAND_UUID_1);
    await h.finish(0);
    h.ready(CAND_UUID_2, true);
    expect(h.requests[1]?.options.intent).toBe("auto");
    await h.finish(1);
    expect(h.frame.focus).not.toHaveBeenCalled();
    expect(h.button().textContent).toBe("试玩");
    h.button().click();
    expect(h.frame.focus).toHaveBeenCalledTimes(1);
    expect(h.button().hidden).toBe(true);
    h.ready(CAND_UUID_3, true);
    expect(h.requests).toHaveLength(2);
    expect(h.button().textContent).toBe("试新版");
    h.button().click();
    await h.finish(2, false);
    expect(timelineEl.textContent).toContain("新版没能打开，已返回上一版");
    expect(h.button().textContent).toBe("重试");
    h.ctrl.dispose();
  });

  it("matches mounted ID, session, turn and digest independently from receipt order and saved pointers", () => {
    const store = new LiveGrowthStateStore();
    store.beginTurn("turn", "sess-1");
    const snap = makeSnapshot([1], 1);
    const digest = "a".repeat(64);
    store.recordCandidate(CAND_UUID_1, digest, "turn", false);
    store.recordCandidate(CAND_UUID_2, digest, "turn", true);
    expect(store.recordCandidate(CAND_UUID_1, "b".repeat(64), "turn", true).handled).toBe(false);
    expect(store.isVerified(CAND_UUID_1)).toBe(false);
    const preview = makePreview({ isDraft: true, candidateId: CAND_UUID_2, turnToken: "turn" });
    for (const invalid of [null, { ...preview, turnToken: "old" }, { ...preview, projectSessionId: "old" },
      { ...preview, artifactDigestHex: "c".repeat(64) }]) {
      store.syncCommittedRevisions(snap, invalid);
      expect(store.getSnapshot().selectedMilestoneId).toBeNull();
    }
    store.syncCommittedRevisions(snap, preview);
    expect(store.getSnapshot().activeLiveCandidateId).toBe(CAND_UUID_2);
    store.evictCandidate(CAND_UUID_2);
    store.syncCommittedRevisions(snap, preview);
    expect(store.getSnapshot().selectedMilestoneId).toBeNull();
    expect(store.isVerified(CAND_UUID_2)).toBe(false);
    store.recordCandidate(CAND_UUID_3, digest, "turn", false);
    expect(store.getSnapshot().pendingCandidate?.candidateId).toBe(CAND_UUID_3);
  });

  it("guards both explicit and automatic requests and resumes once when the stage becomes visible", async () => {
    const h = stageHarness();
    h.guards.visible = false;
    h.ready(CAND_UUID_1);
    expect(h.ctrl.applyPendingCandidate()).toBe(false);
    h.guards.visible = true;
    h.ctrl.refreshStageAvailability?.();
    await h.finish(0);
    h.frame.dispatch("focus");
    h.ready(CAND_UUID_2, true);
    for (const key of ["recording", "annotating", "comparing", "tuning", "picking", "switching"] as const) {
      h.guards[key] = true;
      expect(h.ctrl.applyPendingCandidate()).toBe(false);
      expect(h.button().disabled).toBe(true);
      h.guards[key] = false;
    }
    h.guards.tab = "assets";
    expect(h.ctrl.applyPendingCandidate()).toBe(false);
    h.guards.tab = "game";
    Object.assign(document, { pointerLockElement: {} });
    expect(h.ctrl.applyPendingCandidate()).toBe(false);
    Object.assign(document, { pointerLockElement: null });
    h.ctrl.refreshStageAvailability?.();
    expect(h.requests).toHaveLength(1);
    h.button().click();
    h.guards.tab = "assets";
    h.ctrl.refreshStageAvailability?.();
    expect(h.requests[1]!.options.canSwap()).toBe(false);
    await h.finish(1);
    expect(h.frame.focus).not.toHaveBeenCalled();
    h.ctrl.dispose();
  });

  it("renders all live bubble kinds safely, trims to latest 5, and manages inline audio audition cleanly", async () => {
    const snap = makeSnapshot([1], 1);
    const createdAudios: FakeAudio[] = [];
    const readWorkspaceMediaAsset = vi.fn(async () => ({ dataUrl: TINY_WAV_DATA_URL_2 }));

    const ctrl = createLiveGrowthController({
      hudContainer: hudEl as unknown as HTMLElement,
      bubblesContainer: bubblesEl as unknown as HTMLElement,
      timelineContainer: timelineEl as unknown as HTMLElement,
      getSnapshot: () => snap,
      getMountedPreview: () => makePreview(),
      getActiveTurnToken: () => "turn-2",
      isProjectSwitching: () => false,
      setPreviewMuted: vi.fn(),
      onMountLiveCandidate: vi.fn(async () => ({ ok: false, reason: "prepare", restored: false } as const)),
      readWorkspaceMediaAsset,
      createAudio: (src) => {
        const audio = new FakeAudio(src);
        createdAudios.push(audio);
        return audio;
      },
    });

    ctrl.beginTurn("turn-2", "sess-1");
    const mediaRef = { attemptId: "attempt-2", assetId: CAND_UUID_1, sha256Hex: "a".repeat(64) };

    const emitBubble = (seq: number, bubble: Record<string, unknown>) => {
      ctrl.handleStudioEvent({
        seq,
        projectId: "proj-1",
        projectSessionId: "sess-1",
        turnToken: "turn-2",
        timestamp: "2026-12-08T02:05:00.000Z",
        event: { type: "live_growth_bubble", bubble },
      });
    };

    // Emit 6 bubbles to verify auto-trimming to MAX_VISIBLE_BUBBLES (5)
    emitBubble(1, {
      bubbleId: "b-0-evicted",
      kind: "image",
      title: "旧贴图",
      thumbnailDataUrl: TINY_PNG_DATA_URL,
      timestamp: "2026-12-08T02:05:00.000Z",
    });
    emitBubble(2, {
      bubbleId: "b-1-img",
      kind: "playtest_screenshot",
      title: "<script>alert(1)</script> 实机截图",
      subtitle: "桌面视口首帧",
      thumbnailDataUrl: TINY_PNG_DATA_URL,
      timestamp: "2026-12-08T02:05:01.000Z",
    });
    emitBubble(3, {
      bubbleId: "b-2-glb",
      kind: "model3d",
      title: "3D 主角模型已上线",
      model3dSummary: { triangles: 12400, meshes: 3, animations: 2, bytes: 420 * 1024 },
      timestamp: "2026-12-08T02:05:02.000Z",
    });
    emitBubble(4, {
      bubbleId: "b-3-vfx",
      kind: "vfx",
      title: "新特效已生成",
      vfxSummary: {
        recipeId: "frost-nova",
        layerCount: 5,
        palette: ["#38BDF8", "#E0F2FE", "bad-color", "#0EA5E9"],
      },
      timestamp: "2026-12-08T02:05:03.000Z",
    });
    emitBubble(5, {
      bubbleId: "b-4-sfx",
      kind: "audio_sfx",
      title: "斩击音效已接入",
      durationSec: 1.8,
      audioDataUrl: TINY_WAV_DATA_URL,
      timestamp: "2026-12-08T02:05:04.000Z",
    });
    emitBubble(6, {
      bubbleId: "b-5-bgm",
      kind: "audio_music",
      title: "主题背景音乐已就绪",
      relPath: "assets/audio/theme_bgm.wav",
      mediaRef,
      durationSec: 42,
      timestamp: "2026-12-08T02:05:05.000Z",
    });

    expect(bubblesEl.find((n) => n.classList.contains("pm-lg-bubble-card"))).toBeUndefined();
    bubblesEl.find((n) => n.classList.contains("pm-lg-bubbles-toggle"))!.click();
    const cards = bubblesEl.findAll((node) => node.classList.contains("pm-lg-bubble-card"));
    expect(cards).toHaveLength(MAX_VISIBLE_BUBBLES);
    expect(cards.some((c) => c.dataset.bubbleId === "b-0-evicted")).toBe(false);

    // Safe textContent rendering (no script tag created!)
    expect(bubblesEl.find((n) => n.tagName === "SCRIPT")).toBeUndefined();
    expect(cards[0]!.textContent).toContain("<script>alert(1)</script> 实机截图");
    expect(cards[0]!.find((n) => n.tagName === "IMG")?.src).toBe(TINY_PNG_DATA_URL);

    // Model3D metrics
    expect(cards[1]!.textContent).toContain("12.4k 面 · 3 网格 · 2 动画");

    // VFX swatches strictly filtered to valid hex colors
    const swatches = cards[2]!.findAll((n) => n.classList.contains("pm-lg-vfx-swatch"));
    expect(swatches).toHaveLength(3);
    expect(swatches.map((s) => s.style.backgroundColor)).toEqual(["#38BDF8", "#E0F2FE", "#0EA5E9"]);
    expect(cards[2]!.textContent).toContain("5 层特效");

    // Inline SFX audio play
    const sfxPlayBtn = cards[3]!.find((n) => n.dataset.action === "play-audio");
    sfxPlayBtn!.click();
    await flushMicrotasks();
    expect(createdAudios).toHaveLength(1);
    expect(createdAudios[0]!.src).toBe(TINY_WAV_DATA_URL);
    expect(createdAudios[0]!.playCalls).toBe(1);
    expect(createdAudios[0]!.playing).toBe(true);

    // Lazy BGM audio play pauses SFX first and fetches via readWorkspaceMediaAsset(turnToken)
    const bgmPlayBtn = bubblesEl
      .find((n) => n.dataset.bubbleId === "b-5-bgm")
      ?.find((n) => n.dataset.action === "play-audio");
    bgmPlayBtn!.click();
    await flushMicrotasks();

    expect(createdAudios[0]!.pauseCalls).toBeGreaterThanOrEqual(1);
    expect(createdAudios[0]!.playing).toBe(false);
    expect(readWorkspaceMediaAsset).toHaveBeenCalledWith({
      projectId: "proj-1",
      projectSessionId: "sess-1",
      relPath: "assets/audio/theme_bgm.wav",
      mediaRef,
      turnToken: "turn-2",
    });
    expect(createdAudios).toHaveLength(2);
    expect(createdAudios[1]!.src).toBe(TINY_WAV_DATA_URL_2);
    expect(createdAudios[1]!.playCalls).toBe(1);

    // Project switch immediately stops active audio & clears bubbles
    ctrl.resetForProjectSwitch("sess-2");
    expect(createdAudios[1]!.pauseCalls).toBeGreaterThanOrEqual(1);
    expect(createdAudios[1]!.playing).toBe(false);
    expect(bubblesEl.classList.contains("hidden")).toBe(true);
    ctrl.dispose();
  });

  it("shows only valid in-turn milestones and ignores late events after the turn closes", async () => {
    const snap = makeSnapshot([1, 2], 2);
    const onMountLiveCandidate = vi.fn(async () => ({ ok: false, reason: "prepare", restored: false } as const));
    const ctrl = createLiveGrowthController({
      hudContainer: hudEl as unknown as HTMLElement,
      bubblesContainer: bubblesEl as unknown as HTMLElement,
      timelineContainer: timelineEl as unknown as HTMLElement,
      getSnapshot: () => snap,
      getMountedPreview: () => makePreview({ revision: 2 }),
      getActiveTurnToken: () => "turn-3",
      isProjectSwitching: () => false,
      setPreviewMuted: vi.fn(),
      onMountLiveCandidate,
    });

    ctrl.syncProjectSnapshot(snap, makePreview({ revision: 2 }));
    expect(timelineEl.classList.contains("hidden")).toBe(true);
    ctrl.beginTurn("turn-3", "sess-1");
    const event = {
      seq: 10,
      projectId: "proj-1",
      projectSessionId: "sess-1",
      turnToken: "turn-3",
      timestamp: "2026-12-08T02:10:00.000Z",
      event: {
        type: "live_preview_updated",
        candidateId: CAND_UUID_1,
        artifactDigestHex: "d".repeat(64),
        milestoneIndex: 1,
        stageKind: "graybox",
        badgeLabel: "✨ 新画面可查看 · 亮屏骨架",
        milestoneLabel: "亮屏骨架",
        changedFiles: ["src/main.ts"],
        buildDurationMs: 95,
        muteByDefault: true,
        thumbnailDataUrl: TINY_PNG_DATA_URL,
        timestamp: "2026-12-08T02:10:00.000Z",
      },
    } as const;
    ctrl.handleStudioEvent({ ...event, event: { ...event.event, changedFiles: [...event.event.changedFiles] } });
    expect(ctrl.hasMilestoneCandidate(CAND_UUID_1)).toBe(true);
    const item = timelineEl.find(n => n.dataset.candidateId === CAND_UUID_1)!;
    item.dispatch("mouseenter");
    expect(timelineEl.find(n => n.classList.contains("pm-lg-milestone-popover"))).toBeUndefined();
    item.click();
    expect(onMountLiveCandidate).toHaveBeenCalledWith(CAND_UUID_1, expect.objectContaining({
      captureFreeze: true, muted: true, isLiveGrowth: true,
    }));
    await flushMicrotasks();

    ctrl.handleCandidateEvicted(CAND_UUID_1, "turn-3");
    expect(ctrl.hasMilestoneCandidate(CAND_UUID_1)).toBe(false);
    expect(item.hidden).toBe(true);
    ctrl.finishTurn("failed", snap);
    ctrl.handleStudioEvent({ ...event, event: { ...event.event, changedFiles: [...event.event.changedFiles] } });
    expect(timelineEl.classList.contains("hidden")).toBe(true);
    expect(hudEl.classList.contains("hidden")).toBe(true);
    expect(onMountLiveCandidate).toHaveBeenCalledTimes(1);
    ctrl.dispose();
  });

});

describe("live-growth.css Apple HIG & macOS Craft hygiene", () => {
  it("hides preview-only More actions and empty groups together while keeping recording controls outside the menu independent", async () => {
    const css = await readFile(new URL("./live-growth.css", import.meta.url), "utf8");
    const empty = css.slice(css.indexOf('.stage-pane:not([data-has-preview="true"])')).split("}")[0]!;
    expect(empty).toContain(".stage-more-popover > :is(");
    for (const selector of [".pm-lg-tools", "#btn-more-annotate", "#btn-capture-cover", "#btn-record-clip",
      "#btn-aspect-toggle", ".stage-more-sep"]) expect(empty).toContain(selector);
    expect(empty).toContain("display: none");
  });

  it("uses frosted glass, dark+light theme parity, tabular-nums, and zero neon purple glows", async () => {
    const css = await readFile(new URL("./live-growth.css", import.meta.url), "utf8");
    expect(css).toContain("backdrop-filter: blur(24px) saturate(180%)");
    expect(css).toContain('[data-theme="light"]');
    expect(css).toContain("font-variant-numeric: tabular-nums");
    expect(css).toContain("aspect-ratio: 16 / 9");
    expect(css).toContain('.stage-pane[data-has-project="false"] .pm-lg-timeline');
    expect(css).toContain(".window.stage-fullscreen .pm-lg-timeline");
    expect(css).not.toMatch(/#(?:a855f7|c026d3|d946ef|9333ea)|magenta/i);
  });
});

describe("Wave 3D deep creation stage timeline — observable events, pause/resume/cancel, bilingual en-US 0-CJK & Apple Craft restraint", () => {
  let prevDocument: unknown;
  let prevWindow: unknown;

  beforeEach(() => {
    prevDocument = globalThis.document;
    prevWindow = globalThis.window;
    (globalThis as unknown as { document: unknown }).document = {
      createElement: (tag: string) => new SafeElement(tag),
      createElementNS: (_ns: string, tag: string) => new SafeElement(tag),
    };
    (globalThis as unknown as { window: unknown }).window = {
      innerWidth: 1280,
      innerHeight: 800,
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
    };
    setActiveWorkbenchLocale("zh-CN");
  });

  afterEach(() => {
    setActiveWorkbenchLocale("zh-CN");
    (globalThis as unknown as { document: unknown }).document = prevDocument;
    (globalThis as unknown as { window: unknown }).window = prevWindow;
  });

  it.each([
    ["Time budget reached", "已达时间上限", "time limit reached"],
    ["Cost budget reached", "已达费用上限", "cost limit reached"],
    ["Turn was cancelled", "本轮已取消", "turn cancelled"],
    ["budget_exhausted", "已用完创作预算", "creation budget exhausted"],
    ["critic_unavailable", "画面评审暂不可用", "visual review unavailable"],
    ["pending_visual_review", "等待画面评审", "visual review pending"],
  ])("localizes stopped_with_gaps reason %s in both locales", (reason, zh, en) => {
    const snapshot = makeDeepProgressFixture({ terminal: true, hasOwner: false, unmetRequirements: [reason] });
    expect(projectDeepStageTimelinePresentation(snapshot).unmetHint).toBe("还差：" + zh);
    setActiveWorkbenchLocale("en-US");
    expect(projectDeepStageTimelinePresentation(snapshot).unmetHint).toBe("Remaining: " + en);
  });

  it.each([
    ["refinement_author_failed", "精修生成失败", "Refinement generation failed"],
    ["refinement_verification_failed", "精修版验证失败", "Refinement verification failed"],
    ["refinement_regressed", "首版可玩，画面待改进", "v1 playable, refining visuals"],
    ["rejected_regression", "首版可玩，画面待改进", "v1 playable, refining visuals"],
    ["refinement_build_failed", "构建失败", "build failed"],
    ["refinement_timeout", "精修超时", "timed out"],
    ["evidence_invalid", "证据无效", "Invalid gameplay evidence"],
    ["performance_regressed", "性能下降", "ran slower"],
    ["critic_unavailable", "画面评审不可用", "Visual review unavailable"],
  ] as const)("distinguishes %s in the terminal headline without leaking diagnostics", (outcome, zh, en) => {
    const snapshot = makeDeepProgressFixture({ terminal: true, hasOwner: false, bestRevision: 1,
      unmetRequirements: [outcome], stageReceipts: [{
        ...makeDeepProgressFixture().stageReceipts[0]!, stage: "targeted-refinement",
        status: "failed", outcome, unmetNote: "内部错误详情",
      }] });
    const chinese = projectDeepStageTimelinePresentation(snapshot);
    expect(chinese.headline).toContain(zh);
    expect(chinese.headline + chinese.unmetHint).not.toContain("保留上一版");
    setActiveWorkbenchLocale("en-US");
    const view = projectDeepStageTimelinePresentation(snapshot);
    expect(view.headline).toContain(en);
    expect(view.headline + view.unmetHint).not.toMatch(/previous version/i);
    expect(view.unmetHint).not.toContain(outcome);
    expect(view.headline + view.unmetHint).not.toMatch(/\p{Script=Han}/u);
  });

  it("does not describe an unconfirmed dispatch as an unstarted author", () => {
    const snapshot = makeDeepProgressFixture({ terminal: true, hasOwner: false, bestRevision: 1,
      stageReceipts: [{ ...makeDeepProgressFixture().stageReceipts[0]!, stage: "targeted-refinement",
        status: "failed", outcome: "refinement_author_failed", refinementDispatch: "unconfirmed",
        unmetNote: "No private location available for the Codex isolation probe." }] });
    expect(projectDeepStageTimelinePresentation(snapshot).headline).toContain("精修生成失败");
  });

  it("explains a blocked personal-context review without exposing the diagnostic", () => {
    const snapshot = makeDeepProgressFixture({ terminal: true, hasOwner: false, bestRevision: 1,
      unmetRequirements: ["critic_unavailable"], stageReceipts: [{
        ...makeDeepProgressFixture().stageReceipts[0]!, stage: "visual-critic",
        status: "skipped_unmet", outcome: "critic_unavailable",
        unmetNote: 'critic_unavailable {"phase":"launch","errno":"REVIEW_INSTRUCTIONS","elapsedMs":12,"retryable":false}',
      }] });
    const zh = projectDeepStageTimelinePresentation(snapshot);
    expect(zh.headline).toContain("外部指令");
    expect(zh.unmetHint).toContain("独立");
    setActiveWorkbenchLocale("en-US");
    const en = projectDeepStageTimelinePresentation(snapshot);
    expect(en.headline).toContain("external instructions");
    expect(en.unmetHint).toContain("separate");
    expect(en.headline + en.unmetHint).not.toMatch(/errno|REVIEW_INSTRUCTIONS|critic_unavailable/);
  });

  it("distinguishes timed-out, disconnected, busy, and interrupted visual reviews without leaking diagnostics", () => {
    const cases = [
      {
        label: "timeout",
        snapshot: makeDeepProgressFixture({
          terminal: true, hasOwner: false, bestRevision: 1, visualDeliveryStatus: "pending_visual_review",
          unmetRequirements: ["critic_unavailable"],
          stageReceipts: [{
            ...makeDeepProgressFixture().stageReceipts[0]!, stage: "visual-critic",
            status: "skipped_unmet", outcome: "critic_unavailable",
            unmetNote: 'critic_unavailable {"phase":"provider","errno":"ETIMEDOUT","elapsedMs":301200,"retryable":false}',
          }],
        }),
        zhHeadline: "响应超时", enHeadline: "timed out",
      },
      {
        label: "disconnect",
        snapshot: makeDeepProgressFixture({
          terminal: true, hasOwner: false, bestRevision: 1, visualDeliveryStatus: "pending_visual_review",
          unmetRequirements: ["critic_unavailable"],
          stageReceipts: [{
            ...makeDeepProgressFixture().stageReceipts[0]!, stage: "visual-critic",
            status: "skipped_unmet", outcome: "critic_unavailable",
            unmetNote: 'critic_unavailable {"phase":"bridge","errno":"ECONNRESET","elapsedMs":12000,"retryable":false}',
          }],
        }),
        zhHeadline: "连接中断", enHeadline: "disconnected",
      },
      {
        label: "provider busy",
        snapshot: makeDeepProgressFixture({
          terminal: true, hasOwner: false, bestRevision: 1, visualDeliveryStatus: "pending_visual_review",
          unmetRequirements: ["critic_unavailable"],
          stageReceipts: [{
            ...makeDeepProgressFixture().stageReceipts[0]!, stage: "visual-critic",
            status: "skipped_unmet", outcome: "critic_unavailable",
            unmetNote: 'critic_unavailable {"phase":"provider","errno":"HTTP_503","elapsedMs":5400,"retryable":true}',
          }],
        }),
        zhHeadline: "暂时不可用", enHeadline: "temporarily unavailable",
      },
      {
        label: "exhausted quota",
        snapshot: makeDeepProgressFixture({
          terminal: true, hasOwner: false, bestRevision: 1, visualDeliveryStatus: "pending_visual_review",
          unmetRequirements: ["critic_unavailable"],
          stageReceipts: [{
            ...makeDeepProgressFixture().stageReceipts[0]!, stage: "visual-critic",
            status: "skipped_unmet", outcome: "critic_unavailable",
            unmetNote: 'critic_unavailable {"phase":"provider","errno":"QUOTA_EXCEEDED","elapsedMs":4200,"retryable":false}',
          }],
        }),
        zhHeadline: "额度已用尽", enHeadline: "quota exhausted",
      },
      {
        label: "interrupted before ledger commit",
        snapshot: makeDeepProgressFixture({
          terminal: false, hasOwner: false, paused: false, resumable: true, bestRevision: 1,
          visualDeliveryStatus: "pending_visual_review", unmetRequirements: [],
          stageReceipts: [{ ...makeDeepProgressFixture().stageReceipts[0]!, stage: "visual-critic",
            status: "completed", outcome: "visual_passed" }],
        }),
        zhHeadline: "已中断", enHeadline: "interrupted",
      },
      {
        label: "interrupted on reopen",
        snapshot: makeDeepProgressFixture({
          terminal: false, hasOwner: false, paused: false, bestRevision: 1, visualDeliveryStatus: "pending_visual_review",
          unmetRequirements: [],
          stageReceipts: [{
            ...makeDeepProgressFixture().stageReceipts[0]!, stage: "visual-critic",
            status: "running",
          }],
        }),
        zhHeadline: "已中断", enHeadline: "interrupted",
      },
    ];
    for (const entry of cases) {
      setActiveWorkbenchLocale("zh-CN");
      const zh = projectDeepStageTimelinePresentation(entry.snapshot);
      expect(zh.headline, entry.label).toContain(entry.zhHeadline);
      expect(zh.headline, entry.label).not.toContain("已取消");
      expect(zh.headline + (zh.unmetHint ?? ""), entry.label).not.toMatch(/ETIMEDOUT|ECONNRESET|HTTP_503|critic_unavailable|errno/);
      setActiveWorkbenchLocale("en-US");
      const en = projectDeepStageTimelinePresentation(entry.snapshot);
      expect(en.headline, entry.label).toContain(entry.enHeadline);
      expect(en.headline, entry.label).not.toMatch(/cancel/i);
      expect(en.headline + (en.unmetHint ?? ""), entry.label).not.toMatch(/ETIMEDOUT|ECONNRESET|HTTP_503|critic_unavailable|errno/);
    }
    setActiveWorkbenchLocale("zh-CN");
  });

  it("shows a stage-limit headline rather than cancelled when bootstrap stops with budget_exhausted", () => {
    const snapshot = makeDeepProgressFixture({
      terminal: true,
      hasOwner: false,
      bestRevision: 0,
      unmetRequirements: ["Time budget reached"],
      stageReceipts: [{
        ...makeDeepProgressFixture().stageReceipts[0]!,
        stage: "bootstrap-playable",
        status: "skipped_unmet",
        outcome: "budget_exhausted",
        unmetNote: "Creation deadline exceeded",
      }],
    });
    const zh = projectDeepStageTimelinePresentation(snapshot);
    expect(zh.headline).toBe("已达阶段限制");
    expect(zh.headline).not.toContain("已取消");
    expect(zh.unmetHint).toBe("还差：已达时间上限");

    setActiveWorkbenchLocale("en-US");
    const en = projectDeepStageTimelinePresentation(snapshot);
    expect(en.headline).toBe("Stage limit reached");
    expect(en.headline).not.toMatch(/cancel/i);
    expect(en.unmetHint).toBe("Remaining: time limit reached");
    expect(en.headline + (en.unmetHint ?? "")).not.toMatch(/\p{Script=Han}/u);
  });

  it("distinguishes a refined playable revision from the matching delivery receipt", () => {
    setActiveWorkbenchLocale("en-US");
    const draft = makeDeepProgressFixture({ terminal: true, hasOwner: false, bestRevision: 2 });
    expect(projectDeepStageTimelinePresentation(draft).headline).not.toContain("ready for delivery");
    expect(projectDeepStageTimelinePresentation({ ...draft, deliverableRevision: 1 }).headline).not.toContain("ready for delivery");
    expect(projectDeepStageTimelinePresentation({ ...draft, deliverableRevision: 2 }).headline).toBe("v2 Ready to Publish");
  });

  function makeDeepProgressFixture(
    overrides: Partial<LiveStageProgressSnapshot> = {},
  ): LiveStageProgressSnapshot {
    return {
      jobId: "job-wave3d-1",
      depthMode: "deep-aaa",
      activeStage: "asset-production",
      hasOwner: true, heartbeatAtIso: new Date().toISOString(),
      stageReceipts: [
        {
          stage: "bootstrap-playable",
          status: "completed",
          assignedProviderId: "anthropic",
          assignedModelId: "claude-sonnet-4.5",
          actualProviderId: "anthropic",
          actualModelId: "claude-sonnet-4.5",
          wallTimeMs: 38_000,
          estimatedCostUsd: 0.12,
          updatedAtIso: "2026-12-14T02:00:38.000Z",
        },
        {
          stage: "asset-production",
          status: "running",
          assignedProviderId: "openai",
          assignedModelId: "gpt-5.2-codex",
          wallTimeMs: 42_000,
          estimatedCostUsd: 0.08,
          updatedAtIso: "2026-12-14T02:01:20.000Z",
        },
      ],
      activeAssetJobs: [
        {
          jobId: "asset-1",
          slotId: "street-block-north",
          track: "zero-blender",
          status: "running",
          label: "街区",
          progressPct: 45,
        },
        {
          jobId: "asset-2",
          slotId: "hero-sports-car-lod0",
          track: "blender-managed",
          status: "running",
          label: "主车",
          progressPct: 20,
        },
      ],
      elapsedMs: 80_000,
      estimatedCostUsd: 0.2,
      paused: false,
      resumable: true,
      unmetRequirements: ["hero-sports-car-lod0: Blender unavailable on host"],
      ...overrides,
    };
  }

  it("requires the job revision, workspace pointer and a formal record in this project for the stop promise", () => {
    const snap = makeSnapshot([1], 1);
    const job = makeDeepProgressFixture({ bestRevision: 1 });
    expect(savedJobRevision(snap, job)).toBe(1);
    expect(savedJobRevision(makeSnapshot([], 1), job)).toBeNull();
    expect(savedJobRevision(makeSnapshot([1, 2], 2), job)).toBeNull();
    expect(savedJobRevision(snap, { ...job, bestRevision: 2 })).toBeNull();
    expect(savedJobRevision({ ...snap, revisions: [{ ...snap.revisions[0]!, projectId: "other" }] }, job)).toBeNull();
  });

  it("withdraws stale, orphaned and terminal controls even when an earlier critic receipt was running", () => {
    setActiveWorkbenchLocale("en-US");
    const active = makeDeepProgressFixture();
    for (const patch of [{ hasOwner: false }, { terminal: true }, { heartbeatAtIso: "2000-01-01T00:00:00Z" }]) {
      const ui = projectDeepStageTimelinePresentation({ ...active, ...patch });
      expect(ui.showControlBar).toBe(false);
      expect(ui.stages.some(step => step.status === "running")).toBe(false);
      expect(ui.headline).not.toMatch(/[\u4e00-\u9fff]/);
    }
    setActiveWorkbenchLocale("zh-CN");
  });

  it("renders single-row neutral pause/resume & stop controls for deep-aaa/auto-refine, honest stage counts, and unmet Blender hint (only flipping paused on host ACK)", async () => {
    const store = new LiveGrowthStateStore();
    const container = new SafeElement("section");
    const onPause = vi.fn(async () => store.setDeepStageProgress(makeDeepProgressFixture({ paused: true })));
    const onResume = vi.fn(async () => store.setDeepStageProgress(makeDeepProgressFixture({ paused: false })));
    const onCancel = vi.fn(async () => true);

    const view = new MilestoneTimelineView({
      container: container as unknown as HTMLElement,
      store,
      onSelectLiveCandidate: vi.fn(),
      onPauseDeepCreation: onPause,
      onResumeDeepCreation: onResume,
      onCancelDeepCreation: onCancel,
    });

    expect(store.setDeepStageProgress(makeDeepProgressFixture())).toBe(true);
    expect(store.shouldShowTimeline()).toBe(true);
    view.render();

    expect(container.classList.contains("hidden")).toBe(false);
    expect(container.textContent).toContain("3A 深度");
    expect(container.textContent).toContain("街区与主车资产构建中");
    expect(container.textContent).toContain("1/5 · 01:20 · $0.20");
    expect(container.textContent).toContain("还差：Blender 实机建模");

    // Click Pause -> transitions to Paused · Resumable ONLY after host ACK resolves true
    const pauseBtn = container.find((el) => el.dataset.action === "deep-stage-pause");
    expect(pauseBtn?.textContent).toBe("暂停");
    const receipt = store.getDeepStageProgress()!;
    expect(store.setDeepStageProgress({ ...receipt })).toBe(false);
    pauseBtn!.dispatch("pointerdown");
    for (let i = 1; i <= 35; i++) {
      store.setDeepStageProgress({ ...receipt, elapsedMs: receipt.elapsedMs + 1000 * i });
      view.render();
      expect(container.find(el => el.dataset.action === "deep-stage-pause")).toBe(pauseBtn);
    }
    pauseBtn!.click();
    await flushMicrotasks();
    expect(onPause).toHaveBeenCalledWith("job-wave3d-1");
    expect(container.textContent).toContain("已暂停");

    const resumeBtn = container.find((el) => el.dataset.action === "deep-stage-resume");
    expect(resumeBtn?.textContent).toBe("继续");
    resumeBtn!.click();
    await flushMicrotasks();
    expect(onResume).toHaveBeenCalledWith("job-wave3d-1");
    expect(store.getDeepStageProgress()?.paused).toBe(false);

    // A job receipt alone cannot prove that this project has a saved revision.
    const stopBtn = container.find((el) => el.dataset.action === "deep-stage-stop");
    expect(stopBtn?.textContent).toBe("停止制作（本轮草稿尚未保存）");
    expect(stopBtn?.classList.contains("pm-deep-stage-stop-btn")).toBe(true);
    stopBtn!.click();
    expect(stopBtn!.classList.contains("is-confirming")).toBe(true);
    stopBtn!.click();
    await flushMicrotasks();
    expect(onCancel).toHaveBeenCalledWith("job-wave3d-1");

    // P1-4: Missing or rejected host pause handler MUST NOT optimistically flip paused state!
    const noAckStore = new LiveGrowthStateStore();
    const noAckContainer = new SafeElement("section");
    noAckStore.setDeepStageProgress(makeDeepProgressFixture({ paused: false }));
    const noAckView = new MilestoneTimelineView({
      container: noAckContainer as unknown as HTMLElement,
      store: noAckStore,
      onSelectLiveCandidate: vi.fn(),
      onPauseDeepCreation: async () => false,
    });
    noAckView.render();
    noAckContainer.find((el) => el.dataset.action === "deep-stage-pause")!.click();
    await flushMicrotasks();
    expect(noAckStore.getDeepStageProgress()?.paused).toBe(false);
    expect(noAckContainer.find((el) => el.dataset.action === "deep-stage-pause")).toBeDefined();
    noAckView.dispose();

    expect(container.find(el => el.classList.contains("pm-deep-stage-step"))).toBeUndefined();
    const steps = projectDeepStageTimelinePresentation(store.getDeepStageProgress()!).stages;
    expect(steps.map(s => s.status).slice(0, 3)).toEqual(["completed", "running", "pending"]);

    // fast-prototype hides the multi-stage pause/stop control strip
    store.setDeepStageProgress(
      makeDeepProgressFixture({
        depthMode: "fast-prototype",
        activeStage: undefined,
        activeAssetJobs: [],
        unmetRequirements: [],
        stageReceipts: [
          {
            stage: "bootstrap-playable",
            status: "completed",
            assignedProviderId: "anthropic",
            assignedModelId: "claude-sonnet-4.5",
            actualProviderId: "anthropic",
            actualModelId: "claude-sonnet-4.5",
            wallTimeMs: 18_000,
            updatedAtIso: "2026-12-14T02:00:18.000Z",
          },
        ],
      }),
    );
    view.render();
    expect(container.find((el) => el.dataset.action === "deep-stage-pause")).toBeUndefined();
    expect(container.find((el) => el.dataset.action === "deep-stage-stop")).toBeUndefined();
    expect(container.textContent).not.toContain("保留");
    view.dispose();
  });

  it("P1-4 regression: renders zero CJK characters in en-US even when activeAssetJobs.label and unmetRequirements contain Chinese text", () => {
    setActiveWorkbenchLocale("en-US");
    const CJK_RE = /[\u4e00-\u9fff]/;

    const activePres = projectDeepStageTimelinePresentation(
      makeDeepProgressFixture({
        activeAssetJobs: [
          {
            jobId: "asset-zh-1",
            slotId: "hero-sports-car-lod0",
            track: "blender-managed",
            status: "running",
            label: "主车模型 LOD0",
          },
          {
            jobId: "asset-zh-2",
            slotId: "custom-building-01",
            track: "zero-blender",
            status: "running",
            label: "自定义霓虹街角",
          },
        ],
        unmetRequirements: [
          "主车产物尚未生成",
          "hero-sports-car-lod0: 主车模型待补充",
        ],
      }),
    );
    const pausedPres = projectDeepStageTimelinePresentation(
      makeDeepProgressFixture({ paused: true, activeAssetJobs: [] }),
    );
    const enOutputs = [
      activePres.depthModeLabel,
      activePres.headline,
      activePres.progressText,
      activePres.pauseResumeLabel,
      activePres.stopRefiningLabel,
      activePres.unmetHint ?? "",
      pausedPres.headline,
      pausedPres.pauseResumeLabel,
      formatDeepStageElapsed(3_725_000),
      ...activePres.stages.map((s) => s.label),
    ];
    for (const text of enOutputs) {
      expect(text.length).toBeGreaterThan(0);
      expect(CJK_RE.test(text), `Unexpected CJK in en-US deep-stage output: "${text}"`).toBe(false);
    }
    expect(activePres.headline).toContain("hero vehicle");
    expect(activePres.unmetHint).toContain("Remaining:");
    expect(formatDeepStageElapsed(3_725_000)).toBe("1:02:05");

    // Dishonest completed receipt (no actualModelId + wallTimeMs=0) is never counted as completed
    const dishonestPres = projectDeepStageTimelinePresentation(
      makeDeepProgressFixture({
        stageReceipts: [
          {
            stage: "bootstrap-playable",
            status: "completed",
            assignedProviderId: "anthropic",
            assignedModelId: "claude-sonnet-4.5",
            wallTimeMs: 0,
            updatedAtIso: "2026-12-14T02:00:00.000Z",
          },
        ],
      }),
    );
    expect(dishonestPres.completedCount).toBe(0);

    // Effort <-> CreationDepthMode mappings
    expect(resolveCreationDepthMode("fast")).toBe("fast-prototype");
    expect(resolveCreationDepthMode("auto")).toBe("auto-refine");
    expect(resolveCreationDepthMode("deep")).toBe("deep-aaa");
    expect(resolveCreationDepthMode("fast", "deep-aaa")).toBe("deep-aaa");
    expect(mapCreationDepthModeToEffortMode("fast-prototype")).toBe("fast");
    expect(mapCreationDepthModeToEffortMode("auto-refine")).toBe("auto");
    expect(mapCreationDepthModeToEffortMode("deep-aaa")).toBe("deep");
  });

  it("wires depthMode, pauseDeepCreation, resumeDeepCreation, and cancelDeepCreation cleanly in createTurnController", async () => {
    const submitAgentTurn = vi.fn(async (_request: unknown) => ({ workspaceConflict: true }));
    const pauseCreationJob = vi.fn(async () => ({ ok: true, paused: true }));
    const resumeCreationJob = vi.fn(async () => ({ ok: true, paused: false }));
    const cancelCreationJob = vi.fn(async () => ({ ok: true, cancelled: true }));
    const cancelActiveTurn = vi.fn(async () => ({ outcome: "cancelled" as const }));
    const onLiveStageProgress = vi.fn();
    const showToast = vi.fn();

    const snap = makeSnapshot([1], 1);
    const project = { snapshot: snap, projectSwitching: false };
    const turn = {
      isMutatingTurn: false, activeTurnToken: null as string | null, activeTurnCancelledLocally: false,
      activeTurnPhase: "", liveTimeline: [], liveStreamText: "", liveStreamSteps: [], liveProgressTimerId: null,
    };
    const persisted = makeDeepProgressFixture({ paused: true });
    const getCreationJobProgress = vi.fn(async () => persisted);
    const turns = createTurnController({
      dom: {
        composerInput: { value: "", style: {} },
        btnComposerEffort: { dataset: {}, textContent: "", title: "" },
        turnProgressLabel: { textContent: "" },
        composerQueueBar: { classList: new FakeClassList() },
        composerQueueTitle: { textContent: "" },
        composerQueueList: { replaceChildren: vi.fn() },
        composerRetryBanner: { classList: new FakeClassList() },
        composerRetryText: { textContent: "" },
      } as never,
      desktop: {
        getCreationJobProgress,
        submitAgentTurn,
        pauseCreationJob,
        resumeCreationJob,
        cancelCreationJob,
        cancelActiveTurn,
      } as never,
      stage: {
        getCurrentPreview: () => makePreview(),
        getAbState: () => null,
      } as never,
      state: {
        project, turn,
        stage: { selectedObject: null },
        shell: { activeTab: "game" },
        tuning: {},
        settings: {},
      } as never,
      shell: {
        isAnyWriteRunning: () => false,
        isSyncPendingSnapshot: () => false,
        isCurrentWorkspaceRevision: () => true,
        showToast,
        updateStatusChrome: vi.fn(),
      } as never,
      settings: { t: (k: string) => k, isAiReady: () => true, openAiSettingsModal: vi.fn() } as never,
      skills: { closeSkillMentionPopover: vi.fn() } as never,
      assets: { renderAssetsPanel: vi.fn() } as never,
      tuning: { renderTuningPanel: vi.fn() } as never,
      preview: { hasUsableStageBox: () => false, captureStageFreezeUrl: vi.fn(), clearSelectionUi: vi.fn() } as never,
      projects: { refreshSnapshot: vi.fn(async () => snap) } as never,
      revisions: { renderVersionPopover: vi.fn(), resetDiffComparison: vi.fn() } as never,
      stream: {
        expandLiveTimeline: vi.fn(),
        renderStream: vi.fn(),
        addNote: vi.fn(),
        getCurrentAiErrorContext: () => ({}),
      } as never,
      onLiveStageProgress,
    });

    await turns.runAiAgentTurn("Build an AAA WebGPU game");
    expect(submitAgentTurn.mock.calls.at(-1)?.[0]).not.toHaveProperty("depthMode");
    turns.setCreationDepthMode("deep-aaa", true);
    expect(turns.getCreationDepthMode()).toBe("deep-aaa");
    expect(turns.getComposerEffortMode()).toBe("deep");
    expect(showToast).toHaveBeenCalledWith("deepStage.switchedDeep");

    await turns.runAiAgentTurn("Upgrade road puddle reflections");
    expect(submitAgentTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: "Upgrade road puddle reflections",
        effortMode: "deep",
        depthMode: "deep-aaa",
      }),
    );

    expect(await turns.pauseDeepCreation("Playtesting current build")).toBe(true);
    expect(pauseCreationJob).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "proj-1",
        projectSessionId: "sess-1",
        reason: "Playtesting current build",
      }),
    );

    expect(await turns.resumeDeepCreation()).toBe(true);
    expect(resumeCreationJob).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "proj-1",
        projectSessionId: "sess-1",
      }),
    );

    expect(await turns.cancelDeepCreation("Keep playable v1")).toBe(true);
    expect(cancelCreationJob).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "proj-1",
        projectSessionId: "sess-1",
        reason: "Keep playable v1",
      }),
    );
    expect(onLiveStageProgress).toHaveBeenLastCalledWith(null);

    // Rehydrate after reopen and discard obsolete queries and control ACKs.
    await turns.restoreCreationJobProgress(snap);
    expect(getCreationJobProgress).toHaveBeenCalledWith({ projectId: "proj-1", projectSessionId: "sess-1" });
    expect(turns.getLiveStageProgress()).toEqual(persisted);
    turns.applyExternalStageProgress(null);
    const staleQuery = turns.restoreCreationJobProgress(snap);
    project.snapshot = { ...snap, projectSessionId: "session-b" };
    await staleQuery;
    expect(turns.getLiveStageProgress()).toBeNull();
    project.snapshot = snap;
    turns.applyExternalStageProgress(persisted);
    const staleResume = turns.resumeDeepCreation();
    project.snapshot = { ...snap, projectSessionId: "session-b" };
    expect(await staleResume).toBe(false);
    expect(turns.getLiveStageProgress()?.paused).toBe(true);
    project.snapshot = snap;
    const stalePause = turns.pauseDeepCreation();
    turn.activeTurnToken = "new-turn";
    turn.activeTurnCancelledLocally = false;
    expect(await stalePause).toBe(false);
    const staleCancel = turns.cancelDeepCreation();
    turns.applyExternalStageProgress({ ...persisted, jobId: "job-new" });
    expect(await staleCancel).toBe(false);
    expect(turns.getLiveStageProgress()?.jobId).toBe("job-new");
    expect(turn.activeTurnCancelledLocally).toBe(false);

    // P1-4 regression: when Host IPC is missing or returns { ok: false }, NEVER toast success or mutate local state!
    const missingIpcToasts: string[] = [];
    const missingIpcTurns = createTurnController({
      dom: {
        composerInput: { value: "", style: {} },
        btnComposerEffort: { dataset: {}, textContent: "", title: "" },
        turnProgressLabel: { textContent: "" },
        composerQueueBar: { classList: new FakeClassList() },
        composerQueueTitle: { textContent: "" },
        composerQueueList: { replaceChildren: vi.fn() },
        composerRetryBanner: { classList: new FakeClassList() },
        composerRetryText: { textContent: "" },
      } as never,
      desktop: {
        submitAgentTurn,
        // Intentionally NO pauseCreationJob / resumeCreationJob / cancelCreationJob / cancelActiveTurn!
      } as never,
      stage: {
        getCurrentPreview: () => makePreview(),
        getAbState: () => null,
      } as never,
      state: {
        project: { snapshot: snap, projectSwitching: false },
        turn: {
          isMutatingTurn: false,
          activeTurnToken: null,
          activeTurnCancelledLocally: false,
          activeTurnPhase: "",
          liveTimeline: [],
          liveStreamText: "",
          liveStreamSteps: [],
          liveProgressTimerId: null,
        },
        stage: { selectedObject: null },
        shell: { activeTab: "game" },
        tuning: {},
        settings: {},
      } as never,
      shell: {
        isAnyWriteRunning: () => false,
        isSyncPendingSnapshot: () => false,
        isCurrentWorkspaceRevision: () => true,
        showToast: (msg: string) => missingIpcToasts.push(msg),
        updateStatusChrome: vi.fn(),
      } as never,
      settings: { t: (k: string) => k, isAiReady: () => true, openAiSettingsModal: vi.fn() } as never,
      skills: { closeSkillMentionPopover: vi.fn() } as never,
      assets: { renderAssetsPanel: vi.fn() } as never,
      tuning: { renderTuningPanel: vi.fn() } as never,
      preview: { hasUsableStageBox: () => false, captureStageFreezeUrl: vi.fn(), clearSelectionUi: vi.fn() } as never,
      projects: { refreshSnapshot: vi.fn(async () => snap) } as never,
      revisions: { renderVersionPopover: vi.fn(), resetDiffComparison: vi.fn() } as never,
      stream: {
        expandLiveTimeline: vi.fn(),
        renderStream: vi.fn(),
        addNote: vi.fn(),
        getCurrentAiErrorContext: () => ({}),
      } as never,
    });

    expect(await missingIpcTurns.pauseDeepCreation()).toBe(false);
    expect(await missingIpcTurns.resumeDeepCreation()).toBe(false);
    expect(await missingIpcTurns.cancelDeepCreation()).toBe(false);
    expect(missingIpcToasts).toEqual([
      "deepStage.toastPauseUnsupported",
      "deepStage.toastResumeUnsupported",
      "deepStage.toastStopUnsupported",
    ]);

    // When Host IPC returns { ok: false }, MUST reject without faking success
    const failedToasts: string[] = [];
    const failedIpcTurns = createTurnController({
      dom: {
        composerInput: { value: "", style: {} },
        btnComposerEffort: { dataset: {}, textContent: "", title: "" },
        turnProgressLabel: { textContent: "" },
        composerQueueBar: { classList: new FakeClassList() },
        composerQueueTitle: { textContent: "" },
        composerQueueList: { replaceChildren: vi.fn() },
        composerRetryBanner: { classList: new FakeClassList() },
        composerRetryText: { textContent: "" },
      } as never,
      desktop: {
        submitAgentTurn,
        pauseCreationJob: vi.fn(async () => ({ ok: false })),
        resumeCreationJob: vi.fn(async () => ({ ok: false })),
        cancelCreationJob: vi.fn(async () => ({ ok: false })),
      } as never,
      stage: {
        getCurrentPreview: () => makePreview(),
        getAbState: () => null,
      } as never,
      state: {
        project: { snapshot: snap, projectSwitching: false },
        turn: {
          isMutatingTurn: false,
          activeTurnToken: null,
          activeTurnCancelledLocally: false,
          activeTurnPhase: "",
          liveTimeline: [],
          liveStreamText: "",
          liveStreamSteps: [],
          liveProgressTimerId: null,
        },
        stage: { selectedObject: null },
        shell: { activeTab: "game" },
        tuning: {},
        settings: {},
      } as never,
      shell: {
        isAnyWriteRunning: () => false,
        isSyncPendingSnapshot: () => false,
        isCurrentWorkspaceRevision: () => true,
        showToast: (msg: string) => failedToasts.push(msg),
        updateStatusChrome: vi.fn(),
      } as never,
      settings: { t: (k: string) => k, isAiReady: () => true, openAiSettingsModal: vi.fn() } as never,
      skills: { closeSkillMentionPopover: vi.fn() } as never,
      assets: { renderAssetsPanel: vi.fn() } as never,
      tuning: { renderTuningPanel: vi.fn() } as never,
      preview: { hasUsableStageBox: () => false, captureStageFreezeUrl: vi.fn(), clearSelectionUi: vi.fn() } as never,
      projects: { refreshSnapshot: vi.fn(async () => snap) } as never,
      revisions: { renderVersionPopover: vi.fn(), resetDiffComparison: vi.fn() } as never,
      stream: {
        expandLiveTimeline: vi.fn(),
        renderStream: vi.fn(),
        addNote: vi.fn(),
        getCurrentAiErrorContext: () => ({}),
      } as never,
    });
    expect(await failedIpcTurns.pauseDeepCreation()).toBe(false);
    expect(await failedIpcTurns.resumeDeepCreation()).toBe(false);
    expect(await failedIpcTurns.cancelDeepCreation()).toBe(false);
    expect(failedToasts).toEqual([
      "deepStage.toastPauseFailed",
      "deepStage.toastResumeFailed",
      "deepStage.toastStopFailed",
    ]);
  });

  it.each([false, true])("uses the current host ACK for pause, resume, stop and the version promise (saved: %s)", async saved => {
    setActiveWorkbenchLocale("en-US");
    const hudContainer = new SafeElement("div") as unknown as HTMLElement;
    const bubblesContainer = new SafeElement("div") as unknown as HTMLElement;
    const timelineContainer = new SafeElement("div") as unknown as HTMLElement;
    const snap = makeSnapshot([1], 1);
    const toasts: string[] = [];

    const runningSnapshot: LiveStageProgressSnapshot = {
      jobId: "job-wave3e-ui",
      ...(saved ? { bestRevision: 1 } : {}),
      depthMode: "deep-aaa",
      activeStage: "asset-production",
      hasOwner: true, heartbeatAtIso: new Date().toISOString(),
      stageReceipts: [
        {
          stage: "bootstrap-playable",
          status: "completed",
          assignedProviderId: "openai",
          assignedModelId: "gpt-5.4",
          actualProviderId: "openai",
          actualModelId: "gpt-5.4",
          wallTimeMs: 4200,
          updatedAtIso: "2026-04-17T00:00:00.000Z",
        },
        {
          stage: "asset-production",
          status: "running",
          assignedProviderId: "openai",
          assignedModelId: "gpt-5.4",
          wallTimeMs: 1200,
          updatedAtIso: "2026-04-17T00:00:02.000Z",
        },
      ],
      activeAssetJobs: [
        {
          jobId: "asset-hero",
          slotId: "hero-car",
          track: "blender-managed",
          status: "running",
          label: "主车模型 LOD0",
        },
      ],
      elapsedMs: 5400,
      estimatedCostUsd: 0.05,
      paused: false,
      resumable: true,
      unmetRequirements: [],
    };
    const pausedSnapshot: LiveStageProgressSnapshot = {
      ...runningSnapshot,
      paused: true,
      resumable: true,
    };
    const resumedSnapshot: LiveStageProgressSnapshot = {
      ...runningSnapshot,
      paused: false,
      resumable: true,
    };
    const cancelledSnapshot: LiveStageProgressSnapshot = {
      ...runningSnapshot,
      activeStage: undefined,
      paused: false,
      resumable: false,
      stageReceipts: [
        runningSnapshot.stageReceipts[0]!,
        {
          ...runningSnapshot.stageReceipts[1]!,
          status: "cancelled",
        },
      ],
    };

    let pauseAttempt = 0;
    const pauseCreationJob = vi.fn(async () => {
      pauseAttempt += 1;
      if (pauseAttempt === 1) return { ok: false, paused: false };
      return { ok: true, paused: true, snapshot: pausedSnapshot };
    });
    const resumeCreationJob = vi.fn(async () => ({
      ok: true,
      paused: false,
      snapshot: resumedSnapshot,
    }));
    const cancelCreationJob = vi.fn(async () => ({
      ok: true,
      cancelled: true,
      snapshot: cancelledSnapshot,
    }));

    let liveGrowth!: ReturnType<typeof createLiveGrowthController>;
    const turns = createTurnController({
      dom: {
        composerInput: { value: "", style: {} },
        btnComposerEffort: { dataset: {}, textContent: "", title: "" },
        turnProgressLabel: { textContent: "" },
        composerQueueBar: { classList: new FakeClassList() },
        composerQueueTitle: { textContent: "" },
        composerQueueList: { replaceChildren: vi.fn() },
        composerRetryBanner: { classList: new FakeClassList() },
        composerRetryText: { textContent: "" },
      } as never,
      desktop: {
        submitAgentTurn: vi.fn(),
        pauseCreationJob,
        resumeCreationJob,
        cancelCreationJob,
      } as never,
      stage: {
        getCurrentPreview: () => makePreview(),
        getAbState: () => null,
      } as never,
      state: {
        project: { snapshot: snap, projectSwitching: false },
        turn: {
          isMutatingTurn: true,
          liveTokens: 0,
          reportedSteps: 0,
          activeTurnToken: "tok-wave3e",
          activeTurnCancelledLocally: false,
          activeTurnPhase: "running",
          liveTimeline: [],
          liveStreamText: "",
          liveStreamSteps: [],
          liveProgressTimerId: null,
        },
        stage: { selectedObject: null },
        shell: { activeTab: "game" },
        tuning: {},
        settings: {},
      } as never,
      shell: {
        isAnyWriteRunning: () => false,
        isSyncPendingSnapshot: () => false,
        isCurrentWorkspaceRevision: () => true,
        showToast: (msg: string) => toasts.push(msg),
        updateStatusChrome: vi.fn(),
      } as never,
      settings: { t: (k: string) => k, isAiReady: () => true, openAiSettingsModal: vi.fn() } as never,
      skills: { closeSkillMentionPopover: vi.fn() } as never,
      assets: { renderAssetsPanel: vi.fn() } as never,
      tuning: { renderTuningPanel: vi.fn() } as never,
      preview: { hasUsableStageBox: () => false, captureStageFreezeUrl: vi.fn(), clearSelectionUi: vi.fn() } as never,
      projects: { refreshSnapshot: vi.fn(async () => snap) } as never,
      revisions: { renderVersionPopover: vi.fn(), resetDiffComparison: vi.fn() } as never,
      stream: {
        expandLiveTimeline: vi.fn(),
        renderLiveStream: vi.fn(),
        renderStream: vi.fn(),
        addNote: vi.fn(),
        getCurrentAiErrorContext: () => ({}),
      } as never,
      get liveGrowth() {
        return liveGrowth;
      },
    });

    liveGrowth = createLiveGrowthController({
      hudContainer,
      bubblesContainer,
      timelineContainer,
      getSnapshot: () => snap,
      getMountedPreview: () => makePreview(),
      getActiveTurnToken: () => "tok-wave3e",
      getActiveJobId: () => turns.getLiveStageProgress()?.jobId,
      isProjectSwitching: () => false,
      setPreviewMuted: vi.fn(),
      onMountLiveCandidate: vi.fn(async () => ({ ok: false, reason: "prepare", restored: false } as const)),
      onPauseDeepCreation: (jobId) => turns.pauseDeepCreation(undefined, jobId),
      onResumeDeepCreation: (jobId) => turns.resumeDeepCreation(jobId),
      onCancelDeepCreation: (jobId) => turns.cancelDeepCreation(undefined, jobId),
    });

    // Simulate main.ts desktop.onLiveStageProgress push into turns.applyExternalStageProgress
    const publish = vi.spyOn(liveGrowth, "setDeepStageProgress");
    turns.applyExternalStageProgress(runningSnapshot);
    turns.applyExternalStageProgress(structuredClone(runningSnapshot), "tok-wave3e");
    expect(publish).toHaveBeenCalledTimes(1);
    turns.applyExternalStageProgress({ ...runningSnapshot, elapsedMs: runningSnapshot.elapsedMs + 1000,
      heartbeatAtIso: new Date(Date.now() + 1000).toISOString() }, "tok-wave3e");
    expect(publish).toHaveBeenCalledTimes(2);
    expect(liveGrowth.getDeepStageProgress()?.jobId).toBe("job-wave3e-ui");

    // Verify en-US rendered timeline has ZERO CJK leakage
    const rootTimelineEl = timelineContainer as unknown as SafeElement;
    expect(rootTimelineEl.textContent).not.toMatch(/[\u4e00-\u9fff]/);

    // 1. Click Pause when IPC rejects ({ ok: false }) -> MUST NOT flip paused state locally!
    const findActionBtn = (action: string): SafeElement | undefined =>
      rootTimelineEl.find((el) => el.dataset.action === action);

    const pauseBtn1 = findActionBtn("deep-stage-pause");
    expect(pauseBtn1).toBeDefined();
    pauseBtn1!.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(pauseCreationJob).toHaveBeenCalledTimes(1);
    expect(pauseCreationJob).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "proj-1",
        projectSessionId: "sess-1",
        jobId: "job-wave3e-ui",
        turnToken: "tok-wave3e",
      }),
    );
    expect(liveGrowth.getDeepStageProgress()?.paused).toBe(false);

    // 2. Click Pause when IPC returns real ACK -> UI flips to paused & renders Resume button
    const pauseBtn2 = findActionBtn("deep-stage-pause");
    pauseBtn2!.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(liveGrowth.getDeepStageProgress()?.paused).toBe(true);
    const resumeBtn = findActionBtn("deep-stage-resume");
    expect(resumeBtn).toBeDefined();

    // 3. Click Resume -> IPC ACK updates UI back to active
    resumeBtn!.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(resumeCreationJob).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "proj-1",
        projectSessionId: "sess-1",
        jobId: "job-wave3e-ui",
      }),
    );
    expect(liveGrowth.getDeepStageProgress()?.paused).toBe(false);

    // 4. Click Stop Refining -> IPC ACK cancels job and refreshes UI
    const stopBtn = findActionBtn("deep-stage-stop");
    expect(stopBtn?.textContent).toBe(saved ? "Stop Refining (keep v1)" : "Stop Creating (this draft is unsaved)");
    stopBtn!.click();
    expect(cancelCreationJob).not.toHaveBeenCalled();
    expect(stopBtn!.classList.contains("is-confirming")).toBe(true);
    stopBtn!.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(cancelCreationJob).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "proj-1",
        projectSessionId: "sess-1",
        jobId: "job-wave3e-ui",
      }),
    );
    expect(liveGrowth.getDeepStageProgress()?.resumable).toBe(false);
    expect(findActionBtn("deep-stage-pause")).toBeUndefined();
    expect(findActionBtn("deep-stage-resume")).toBeUndefined();
    expect(findActionBtn("deep-stage-stop")).toBeUndefined();
    expect(toasts).toContain("deepStage.toastPauseFailed");
    expect(toasts).toContain("deepStage.toastPaused");
    expect(toasts).toContain("deepStage.toastResumed");
    expect(toasts).toContain(saved ? "deepStage.toastStoppedSaved" : "deepStage.toastStopped");

    liveGrowth.dispose();
    setActiveWorkbenchLocale("zh-CN");
  });

  it("only sends an explicit retry for the exact stopped job and author run, without a stale turn token", async () => {
    const snap = makeSnapshot([1], 1);
    const resumeCreationJob = vi.fn(async () => ({ ok: false }));
    const turns = createTurnController({
      dom: {}, stage: {},
      desktop: { resumeCreationJob },
      state: { project: { snapshot: snap }, turn: { activeTurnToken: null } },
      stream: { settleRevision: vi.fn() },
      settings: { t: (key: string) => key },
      shell: { isAnyWriteRunning: () => false, isSyncPendingSnapshot: () => false,
        isCurrentWorkspaceRevision: () => true, showToast: vi.fn() },
    } as never);
    const stage = { ...makeDeepProgressFixture().stageReceipts[0]!,
      stage: "targeted-refinement" as const, status: "failed" as const,
      outcome: "refinement_author_failed" as const, runId: "failed-run" };
    const stopped = {
      ...makeDeepProgressFixture({ jobId: "saved-job", terminal: true, hasOwner: false, paused: false,
        bestRevision: 1, stageReceipts: [stage], activeAssetJobs: [], resumable: false }),
      refinementBlocker: "codex_isolation_unavailable" as const,
    };
    turns.applyExternalStageProgress(stopped);
    await turns.resumeDeepCreation(stopped.jobId, stage.runId);
    turns.applyExternalStageProgress({ ...stopped, resumable: true, evidenceId: "wrong-proof" });
    await turns.resumeDeepCreation(stopped.jobId, stage.runId);
    turns.applyExternalStageProgress({ ...stopped, resumable: true });
    await turns.resumeDeepCreation(stopped.jobId, "old");
    await turns.resumeDeepCreation("wrong-job", stage.runId);
    await turns.resumeDeepCreation(stopped.jobId);
    expect(resumeCreationJob).not.toHaveBeenCalled();
    await Promise.all([turns.resumeDeepCreation(stopped.jobId, stage.runId), turns.resumeDeepCreation(stopped.jobId, stage.runId)]);
    expect(resumeCreationJob).toHaveBeenCalledExactlyOnceWith({
      projectId: snap.project.projectId, projectSessionId: snap.projectSessionId,
      jobId: "saved-job", retryRunId: "failed-run",
    });
  });

  it("allows explicit single-flight visual review recovery only under current project authorization", async () => {
    const snap = makeSnapshot([1], 1);
    const resumeCreationJob = vi.fn(async () => ({ ok: true, paused: false }));
    const turns = createTurnController({
      dom: {}, stage: {},
      desktop: { resumeCreationJob },
      state: { project: { snapshot: snap }, turn: { activeTurnToken: null } },
      stream: { settleRevision: vi.fn() },
      settings: { t: (key: string) => key },
      shell: { isAnyWriteRunning: () => false, isSyncPendingSnapshot: () => false,
        isCurrentWorkspaceRevision: () => true, showToast: vi.fn() },
    } as never);
    const timedOutReview = makeDeepProgressFixture({
      jobId: "review-job", terminal: true, hasOwner: false, paused: false, resumable: false,
      bestRevision: 1, visualDeliveryStatus: "pending_visual_review", activeAssetJobs: [],
      stageReceipts: [{
        ...makeDeepProgressFixture().stageReceipts[0]!, stage: "visual-critic",
        status: "skipped_unmet", outcome: "critic_unavailable",
        unmetNote: 'critic_unavailable {"phase":"provider","errno":"ETIMEDOUT","elapsedMs":300500,"retryable":false}',
      }],
    });
    turns.applyExternalStageProgress(timedOutReview);
    await turns.resumeDeepCreation("review-job");
    turns.applyExternalStageProgress({ ...timedOutReview, resumable: true, casVersion: 999 });
    await turns.resumeDeepCreation("review-job");
    turns.applyExternalStageProgress({ ...timedOutReview, resumable: true, evidenceId: "wrong-evidence" });
    await turns.resumeDeepCreation("review-job");
    expect(resumeCreationJob).not.toHaveBeenCalled();

    turns.applyExternalStageProgress({ ...timedOutReview, resumable: true });
    await Promise.all([turns.resumeDeepCreation("review-job"), turns.resumeDeepCreation("review-job")]);
    expect(resumeCreationJob).toHaveBeenCalledExactlyOnceWith({
      projectId: snap.project.projectId, projectSessionId: snap.projectSessionId,
      jobId: "review-job",
    });
  });

  it("clears deepStageProgress and settledProgress when restoreCreationJobProgress returns null and drops mismatched stage events", async () => {
    setActiveWorkbenchLocale("zh-CN");
    const hudContainer = new SafeElement("div") as unknown as HTMLElement;
    const bubblesContainer = new SafeElement("div") as unknown as HTMLElement;
    const timelineContainer = new SafeElement("div") as unknown as HTMLElement;

    const snap = makeSnapshot([1, 2, 3], 3);
    const v1Digest = "1".repeat(64);
    const v2Digest = "2".repeat(64);
    const v3Digest = "3".repeat(64);
    snap.revisions[0]!.artifactDigestHex = v1Digest;
    snap.revisions[1]!.artifactDigestHex = v2Digest;
    snap.revisions[2]!.artifactDigestHex = v3Digest;

    const project = { snapshot: snap, projectSwitching: false };
    const turn = {
      isMutatingTurn: false,
      activeTurnToken: null as string | null,
      activeTurnCancelledLocally: false,
      activeTurnPhase: "",
      liveTimeline: [],
      liveStreamText: "",
      liveStreamSteps: [],
      liveProgressTimerId: null,
    };

    const staleTerminal = makeDeepProgressFixture({
      jobId: "job-v1-v2-stale",
      terminal: true,
      hasOwner: false,
      paused: false,
      resumable: false,
      bestRevision: 2,
      elapsedMs: 2_829_786,
      stageReceipts: [
        {
          stage: "targeted-refinement",
          status: "completed",
          outcome: "visual_passed",
          assignedProviderId: "openai",
          assignedModelId: "gpt-5.4",
          actualProviderId: "openai",
          actualModelId: "gpt-5.4",
          wallTimeMs: 929_000,
          artifactDigestHex: v2Digest,
          updatedAtIso: "2026-12-18T06:22:42.212Z",
        },
      ],
    });
    const getCreationJobProgress = vi.fn(async (): Promise<LiveStageProgressSnapshot | null> => null);
    const clearSettledProgress = vi.fn();
    const settleRevision = vi.fn(async () => {});
    const onLiveStageProgress = vi.fn();

    let liveGrowth!: ReturnType<typeof createLiveGrowthController>;
    const turns = createTurnController({
      dom: {
        composerInput: { value: "", style: {} },
        btnComposerEffort: { dataset: {}, textContent: "", title: "" },
        turnProgressLabel: { textContent: "" },
        composerQueueBar: { classList: new FakeClassList() },
        composerQueueTitle: { textContent: "" },
        composerQueueList: { replaceChildren: vi.fn() },
        composerRetryBanner: { classList: new FakeClassList() },
        composerRetryText: { textContent: "" },
      } as never,
      desktop: { getCreationJobProgress } as never,
      stage: {
        getCurrentPreview: () => makePreview(),
        getAbState: () => null,
      } as never,
      state: {
        project,
        turn,
        stage: { selectedObject: null },
        shell: { activeTab: "game" },
        tuning: {},
        settings: {},
      } as never,
      shell: {
        isAnyWriteRunning: () => false,
        isSyncPendingSnapshot: () => false,
        isCurrentWorkspaceRevision: () => true,
        showToast: vi.fn(),
        updateStatusChrome: vi.fn(),
      } as never,
      settings: { t: (k: string) => k, isAiReady: () => true, openAiSettingsModal: vi.fn() } as never,
      skills: { closeSkillMentionPopover: vi.fn() } as never,
      assets: { renderAssetsPanel: vi.fn() } as never,
      tuning: { renderTuningPanel: vi.fn() } as never,
      preview: { hasUsableStageBox: () => false, captureStageFreezeUrl: vi.fn(), clearSelectionUi: vi.fn() } as never,
      projects: { refreshSnapshot: vi.fn(async () => snap) } as never,
      revisions: { renderVersionPopover: vi.fn(), resetDiffComparison: vi.fn() } as never,
      stream: {
        expandLiveTimeline: vi.fn(),
        renderStream: vi.fn(),
        renderLiveStream: vi.fn(),
        addNote: vi.fn(),
        settleRevision,
        clearSettledProgress,
        getCurrentAiErrorContext: () => ({}),
      } as never,
      get liveGrowth() {
        return liveGrowth;
      },
      onLiveStageProgress,
    });

    liveGrowth = createLiveGrowthController({
      hudContainer,
      bubblesContainer,
      timelineContainer,
      getSnapshot: () => project.snapshot,
      getMountedPreview: () => makePreview(),
      getActiveTurnToken: () => turn.activeTurnToken,
      getActiveJobId: () => turns.getLiveStageProgress()?.jobId,
      isProjectSwitching: () => false,
      setPreviewMuted: vi.fn(),
      onMountLiveCandidate: vi.fn(async () => ({ ok: false, reason: "prepare", restored: false } as const)),
    });

    // Receive genuine v2 progress, then advance the project to the edit.
    snap.pointers.previewRev = 2;
    turns.applyExternalStageProgress(staleTerminal);
    snap.pointers.previewRev = 3;
    expect(liveGrowth.getDeepStageProgress()?.jobId).toBe("job-v1-v2-stale");
    const rootTimelineEl = timelineContainer as unknown as SafeElement;
    expect(rootTimelineEl.textContent).toContain("47:09");

    // Reopen / post-edit restore gets null -> MUST clear latestStageProgress, deepStageProgress, and settledProgress!
    await turns.restoreCreationJobProgress(snap);
    expect(turns.getLiveStageProgress()).toBeNull();
    expect(liveGrowth.getDeepStageProgress()).toBeNull();
    expect(clearSettledProgress).toHaveBeenCalledTimes(1);
    expect(onLiveStageProgress).toHaveBeenLastCalledWith(null);
    expect(rootTimelineEl.textContent).not.toContain("47:09");

    // Defense-in-depth: forged live_stage_progress claiming bestRevision=3 with v1/v2 stageReceipts is dropped.
    const forgedEvent = {
      seq: 1,
      projectId: snap.project.projectId,
      projectSessionId: snap.projectSessionId,
      event: {
        type: "live_stage_progress",
        snapshot: {
          ...staleTerminal,
          bestRevision: 3,
          artifactDigestHex: v3Digest,
        },
      },
    } as never;
    expect(liveGrowth.handleStudioEvent(forgedEvent)).toBe(false);
    expect(liveGrowth.getDeepStageProgress()).toBeNull();

    // Both the desktop push and studio stream enter through the turn controller.
    const forged = { ...staleTerminal, bestRevision: 3, artifactDigestHex: v3Digest };
    turns.applyExternalStageProgress(forged);
    expect.soft(turns.getLiveStageProgress()).toBeNull();
    expect.soft(liveGrowth.getDeepStageProgress()).toBeNull();
    turns.applyExternalStageProgress({ ...staleTerminal, casVersion: 2 });
    expect.soft(liveGrowth.getDeepStageProgress()).toBeNull();
    expect.soft(rootTimelineEl.textContent).not.toContain("47:09");
    const edit = snap.revisions[2]!;
    snap.revisions[2] = { ...edit, artifactDigestHex: v2Digest, artifactSourceRev: "a".repeat(64) };
    turns.applyExternalStageProgress({ ...forged, artifactDigestHex: v2Digest });
    expect(liveGrowth.getDeepStageProgress()).toBeNull();
    snap.revisions[2] = edit;

    // An old null must not clear a new turn or escape its original session.
    const running = makeDeepProgressFixture({ bestRevision: 3 });
    turns.applyExternalStageProgress(running);
    const staleRestore = turns.restoreCreationJobProgress(snap);
    turn.isMutatingTurn = true;
    turn.activeTurnToken = "new-turn";
    liveGrowth.beginTurn(turn.activeTurnToken, snap.projectSessionId);
    liveGrowth.setDeepStageProgress(running);
    await staleRestore;
    expect.soft(liveGrowth.getDeepStageProgress()?.jobId).toBe(running.jobId);
    const switchedRestore = turns.restoreCreationJobProgress(snap);
    project.snapshot = makeSnapshot([1, 2, 3], 3, "session-2");
    await switchedRestore;
    expect(clearSettledProgress).toHaveBeenCalledTimes(1);
    liveGrowth.dispose();
  });
});

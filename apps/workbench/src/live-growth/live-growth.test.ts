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
  computeMilestonePopoverPosition,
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
      return mountedPreview;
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
    expect(hudEl.textContent).toContain("新 3D 模型已就绪 · 查看");
    expect(hudEl.textContent).not.toContain("✨");
    expect(onCaptureThumbnail).toHaveBeenCalledTimes(1);
    expect(onChromeUpdated).toHaveBeenCalled();

    // Calm building event DOES appear once a real preview is already mounted on stage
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
    expect(hudEl.textContent).toContain("正在编写多文件改动...");
    expect(hudEl.textContent).toContain("当前画面保持运行");

    // Verify captured thumbnail populated into the expanded milestone timeline
    timelineEl.find((node) => node.dataset.action === "toggle-timeline")!.click();
    const thumbImg = timelineEl.find((node) => node.tagName === "IMG" && node.classList.contains("pm-lg-milestone-img"));
    expect(thumbImg?.src).toBe(TINY_PNG_DATA_URL);

    // 3. Click Mute/Unmute button toggles live without reloading
    const muteBtn = hudEl.find((node) => node.dataset.action === "toggle-mute");
    expect(muteBtn).toBeDefined();
    expect(muteBtn?.textContent).toContain("已静音 · 点此开启声音");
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

  it("never interrupts an actively playing user in stageFrame, queues calm Apple Craft switch pill, deduplicates candidate_preview_ready, and only inherits thumbnails on exact digest match", async () => {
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
      return mountedPreview;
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

    // Duplicate candidate_preview_ready with SAME artifactDigestHex must NOT double-mount, and upgrades badge honestly!
    ctrl.handleCandidatePreviewReady(CAND_UUID_4, digest1, "turn-play", true);
    expect(onMountLiveCandidate).toHaveBeenCalledTimes(1);
    expect(hudEl.textContent).toContain("实机试玩通过 · 可试玩");
    expect(hudEl.textContent).not.toContain("✨");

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

    const swapBtn = hudEl.find((n) => n.dataset.action === "apply-pending-candidate");
    expect(swapBtn).toBeDefined();
    expect(swapBtn?.textContent).toBe("新版本已就绪 · 切换");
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
    const latestSwapBtn = hudEl.find((n) => n.dataset.action === "apply-pending-candidate");
    expect(latestSwapBtn?.dataset.candidateId).toBe(CAND_UUID_3);

    // 3. Clicking "✨ 有新画面 · 点击切换" swaps immediately with captureFreeze: true!
    latestSwapBtn!.click();
    await flushMicrotasks();
    expect(onMountLiveCandidate).toHaveBeenCalledTimes(2);
    expect(onMountLiveCandidate).toHaveBeenLastCalledWith(CAND_UUID_3, expect.objectContaining({
      captureFreeze: true,
      muted: true,
      isLiveGrowth: true,
    }));
    expect(hudEl.find((n) => n.dataset.action === "apply-pending-candidate")).toBeUndefined();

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

  it("suppresses the top preview pill on blank uninitialized stage before a real AI preview mounts, and renders emoji-free Apple Craft bilingual pills once ready", async () => {
    const snap: StudioProjectSnapshot = makeSnapshot([], null);
    let mountedPreview: PreviewSessionInfo | null = null;
    let resolveMount: ((preview: PreviewSessionInfo | null) => void) | null = null;
    const onMountLiveCandidate = vi.fn(
      () =>
        new Promise<PreviewSessionInfo | null>((resolve) => {
          resolveMount = resolve;
        }),
    );

    const ctrl = createLiveGrowthController({
      hudContainer: hudEl as unknown as HTMLElement,
      bubblesContainer: bubblesEl as unknown as HTMLElement,
      timelineContainer: timelineEl as unknown as HTMLElement,
      getSnapshot: () => snap,
      getMountedPreview: () => mountedPreview,
      getActiveTurnToken: () => "turn-blank-guard",
      isProjectSwitching: () => false,
      setPreviewMuted: vi.fn(),
      onMountLiveCandidate,
      captureThumbnailDelayMs: 0,
    });

    ctrl.beginTurn("turn-blank-guard", "sess-1");

    // While mount is still in-flight (blank stage still visible, mountedPreview === null), pill MUST remain hidden!
    ctrl.handleCandidatePreviewReady(CAND_UUID_1, "a".repeat(64), "turn-blank-guard", false);
    expect(hudEl.classList.contains("hidden")).toBe(true);
    expect(hudEl.textContent).toBe("");

    // Even if the first mount attempt fails/returns null, blank stage MUST NOT pop up a false pill!
    resolveMount!(null);
    await flushMicrotasks();
    expect(hudEl.classList.contains("hidden")).toBe(true);
    expect(hudEl.textContent).toBe("");

    // Once a real AI candidate mounts on stage, the calm Apple Craft pill appears without ✨ or neon green text!
    ctrl.handleCandidatePreviewReady(CAND_UUID_2, "b".repeat(64), "turn-blank-guard", false);
    expect(hudEl.classList.contains("hidden")).toBe(true);

    mountedPreview = makePreview({
      isDraft: true,
      candidateId: CAND_UUID_2,
      artifactDigestHex: "b".repeat(64),
      revision: null,
      turnToken: "turn-blank-guard",
    });
    resolveMount!(mountedPreview);
    await flushMicrotasks();

    expect(hudEl.classList.contains("hidden")).toBe(false);
    expect(hudEl.textContent).toContain("新预览已就绪 · 查看");
    expect(hudEl.textContent).not.toContain("✨");
    expect(hudEl.textContent).not.toContain("游戏已启动");

    // Switching to en-US updates the pill cleanly with 0 CJK characters
    setActiveWorkbenchLocale("en-US");
    ctrl.refreshLocale?.();
    expect(hudEl.textContent).toContain("New preview ready · View");
    expect(/[\u4e00-\u9fff]/.test(hudEl.textContent)).toBe(false);

    // Subsequent candidate while playing shows calm bilingual switch pill (no ✨, 0 CJK in en-US)
    ctrl.handleCandidatePreviewReady(CAND_UUID_3, "c".repeat(64), "turn-blank-guard", false);
    expect(hudEl.classList.contains("hidden")).toBe(false);
    expect(hudEl.textContent).toBe("Updated version ready · Switch");
    expect(hudEl.textContent).not.toContain("✨");
    expect(/[\u4e00-\u9fff]/.test(hudEl.textContent)).toBe(false);

    setActiveWorkbenchLocale("zh-CN");
    ctrl.refreshLocale?.();
    expect(hudEl.textContent).toBe("新版本已就绪 · 切换");
    expect(hudEl.textContent).not.toContain("✨");

    ctrl.dispose();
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
      onMountLiveCandidate: vi.fn(async () => null),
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
    const onMountLiveCandidate = vi.fn(async () => null);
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
    expect(timelineEl.textContent).toContain("本轮试玩");
    expect(timelineEl.classList.contains("is-collapsed")).toBe(true);
    timelineEl.find((n) => n.dataset.action === "toggle-timeline")!.click();
    const item = timelineEl.find((n) => n.dataset.candidateId === CAND_UUID_1)!;
    item.dispatch("mouseenter");
    expect(timelineEl.find((n) => n.classList.contains("pm-lg-milestone-popover"))?.textContent).toContain("亮屏骨架");
    item.find((n) => n.dataset.action === "mount-live-candidate")!.click();
    expect(onMountLiveCandidate).toHaveBeenCalledWith(CAND_UUID_1, expect.objectContaining({
      captureFreeze: true, muted: true, isLiveGrowth: true,
    }));
    await flushMicrotasks();

    ctrl.handleCandidateEvicted(CAND_UUID_1, "turn-3");
    expect(timelineEl.classList.contains("hidden")).toBe(true);
    ctrl.finishTurn("failed", snap);
    ctrl.handleStudioEvent({ ...event, event: { ...event.event, changedFiles: [...event.event.changedFiles] } });
    expect(timelineEl.classList.contains("hidden")).toBe(true);
    expect(hudEl.classList.contains("hidden")).toBe(true);
    expect(onMountLiveCandidate).toHaveBeenCalledTimes(1);
    ctrl.dispose();
  });

  it("clamps anchored milestone preview popover cleanly within viewport boundaries", () => {
    const leftEdge = computeMilestonePopoverPosition(
      { left: 4, top: 520, right: 116, bottom: 604, width: 112, height: 84 },
      1024,
      720,
    );
    expect(leftEdge.left).toBe(12);
    expect(leftEdge.placement).toBe("above");

    const rightEdge = computeMilestonePopoverPosition(
      { left: 940, top: 520, right: 1052, bottom: 604, width: 112, height: 84 },
      1024,
      720,
    );
    expect(rightEdge.left).toBe(1024 - 264 - 12);
    expect(rightEdge.placement).toBe("above");

    const topEdge = computeMilestonePopoverPosition(
      { left: 300, top: 20, right: 412, bottom: 104, width: 112, height: 84 },
      1024,
      720,
    );
    expect(topEdge.placement).toBe("below");
    expect(topEdge.top).toBe(112);
  });
});

describe("live-growth.css Apple HIG & macOS Craft hygiene", () => {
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
    expect(projectDeepStageTimelinePresentation({ ...draft, deliverableRevision: 2 }).headline).toBe("v2 ready for delivery");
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
    const onPause = vi.fn(async () => true);
    const onResume = vi.fn(async () => true);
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
    pauseBtn!.click();
    await flushMicrotasks();
    expect(onPause).toHaveBeenCalledWith("job-wave3d-1");
    expect(container.textContent).toContain("已暂停 · 可继续");

    const resumeBtn = container.find((el) => el.dataset.action === "deep-stage-resume");
    expect(resumeBtn?.textContent).toBe("继续");
    resumeBtn!.click();
    await flushMicrotasks();
    expect(onResume).toHaveBeenCalledWith("job-wave3d-1");
    expect(store.getDeepStageProgress()?.paused).toBe(false);

    // Click Stop refining (keep playable)
    const stopBtn = container.find((el) => el.dataset.action === "deep-stage-stop");
    expect(stopBtn?.textContent).toBe("停止精修（保留当前可玩版）");
    expect(stopBtn?.classList.contains("pm-deep-stage-stop-btn")).toBe(true);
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

    // Expanding shows individual stage steps without faking unexecuted steps as completed
    container.find((el) => el.dataset.action === "toggle-timeline")!.click();
    const steps = container.findAll((el) => el.classList.contains("pm-deep-stage-step"));
    expect(steps).toHaveLength(5);
    expect(steps[0]?.dataset.status).toBe("completed");
    expect(steps[1]?.dataset.status).toBe("running");
    expect(steps[2]?.dataset.status).toBe("pending");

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
    expect(container.textContent).toContain("草稿可玩");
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

  it("Wave 3E: wires createLiveGrowthController timeline pause/resume/stop buttons directly to turns.ts host IPC ACK and keeps en-US CJK-free", async () => {
    setActiveWorkbenchLocale("en-US");
    const hudContainer = new SafeElement("div") as unknown as HTMLElement;
    const bubblesContainer = new SafeElement("div") as unknown as HTMLElement;
    const timelineContainer = new SafeElement("div") as unknown as HTMLElement;
    const snap = makeSnapshot([1], 1);
    const toasts: string[] = [];

    const runningSnapshot: LiveStageProgressSnapshot = {
      jobId: "job-wave3e-ui",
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
      isProjectSwitching: () => false,
      setPreviewMuted: vi.fn(),
      onMountLiveCandidate: vi.fn(async () => null),
      onPauseDeepCreation: (jobId) => turns.pauseDeepCreation(undefined, jobId),
      onResumeDeepCreation: (jobId) => turns.resumeDeepCreation(jobId),
      onCancelDeepCreation: (jobId) => turns.cancelDeepCreation(undefined, jobId),
    });

    // Simulate main.ts desktop.onLiveStageProgress push into turns.applyExternalStageProgress
    turns.applyExternalStageProgress(runningSnapshot);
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
    expect(stopBtn).toBeDefined();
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
    expect(toasts).toContain("deepStage.toastStopped");

    liveGrowth.dispose();
    setActiveWorkbenchLocale("zh-CN");
  });
});

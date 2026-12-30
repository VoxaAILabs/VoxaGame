import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { MediaCapabilitiesStatusSchema, type MediaCapabilitiesStatus } from "@pressmake/protocol";
import type { WorkspaceMediaAssetPreview } from "../types.js";
import { createAudioWaveformStageController } from "./audio-waveform-stage.js";
import {
  classifyWorkshopAudioFailure,
  createMediaTasksAndAiGenController,
  formatWorkshopAudioNoticeCopy,
  rememberAudioRegenMeta,
  resolveWorkshopAudioIntent,
  sanitizeWorkshopAudioText,
} from "./media-tasks-and-ai-gen.js";
import {
  formatAudioStageProvenanceBadge,
  mediaCacheKey,
  type AssetsWorkshopContext,
  type AssetsWorkshopLocalState,
  type AudioStageItem,
} from "./types.js";
import { projectAudioRuntimeEventNotice, projectWorkbenchTurnAudioNotice } from "../turns.js";
import { setActiveWorkbenchLocale } from "../i18n/runtime-locale.js";
import { readMediaTaskQueue } from "../workshop-helpers.js";

const CANARIES = [
  "sk_canary_secret_999",
  "canary_key_123",
  "canary_token_456",
  "canary_url_789",
] as const;

class FakeClassList {
  private readonly set = new Set<string>();
  add(...tokens: string[]): void {
    for (const t of tokens) if (t) this.set.add(t);
  }
  remove(...tokens: string[]): void {
    for (const t of tokens) this.set.delete(t);
  }
  toggle(token: string, force?: boolean): boolean {
    if (force === undefined) {
      if (this.set.has(token)) {
        this.set.delete(token);
        return false;
      }
      this.set.add(token);
      return true;
    }
    if (force) this.set.add(token);
    else this.set.delete(token);
    return force;
  }
  contains(token: string): boolean {
    return this.set.has(token);
  }
}

class FakeElement {
  readonly tagName: string;
  id = "";
  className = "";
  readonly classList = new FakeClassList();
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  readonly children: FakeElement[] = [];
  readonly listeners = new Map<string, Array<(ev: unknown) => void>>();
  parentElement: FakeElement | null = null;
  textContent = "";
  value = "";
  min = "0.5";
  max = "300";
  get valueAsNumber(): number {
    return Number(this.value);
  }
  checked = false;
  disabled = false;
  hidden = false;
  title = "";
  src = "";
  type = "";
  isConnected = true;

  constructor(tagName: string, id = "") {
    this.tagName = tagName.toUpperCase();
    this.id = id;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
    if (name === "id") this.id = value;
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  querySelector(): null {
    return null;
  }

  appendChild<T extends FakeElement>(child: T): T {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  append(...nodes: FakeElement[]): void {
    for (const n of nodes) this.appendChild(n);
  }

  replaceChildren(...nodes: FakeElement[]): void {
    for (const c of this.children) c.parentElement = null;
    this.children.length = 0;
    this.append(...nodes);
  }

  addEventListener(type: string, cb: (ev: unknown) => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(cb);
    this.listeners.set(type, arr);
  }

  click(): void {
    for (const cb of this.listeners.get("click") ?? []) cb({ target: this });
  }

  findById(id: string): FakeElement | null {
    if (this.id === id) return this;
    for (const child of this.children) {
      const hit = child.findById(id);
      if (hit) return hit;
    }
    return null;
  }

  findButtons(): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (el: FakeElement) => {
      if (el.tagName === "BUTTON") out.push(el);
      for (const c of el.children) walk(c);
    };
    walk(this);
    return out;
  }

  allText(): string {
    return [this.textContent, ...this.children.map((c) => c.allText())].filter(Boolean).join(" ");
  }
}

function makeCaps(opts?: {
  sfxResolved?: boolean;
  musicResolved?: boolean;
  configuredElevenLabs?: boolean;
}): MediaCapabilitiesStatus {
  const configuredElevenLabs = opts?.configuredElevenLabs ?? true;
  const sfxResolved = opts?.sfxResolved ?? true;
  const musicResolved = opts?.musicResolved ?? true;
  return MediaCapabilitiesStatusSchema.parse({
    providers: [
      {
        id: "elevenlabs",
        displayName: "ElevenLabs",
        description: "ElevenLabs audio provider",
        kind: "byok-cloud",
        builtIn: true,
        enabled: true,
        requiresSecret: true,
        hasSecret: sfxResolved || musicResolved,
        connected: sfxResolved || musicResolved,
        capabilities: ["speech", "sfx", "music"],
        llmModels: [],
        imageModels: [],
        speechModels: [],
        sfxModels: ["eleven_text_to_sound_v3"],
        musicModels: ["music_v2_5"],
        model3dModels: [],
        sfxProtocol: "elevenlabs-sfx",
        musicProtocol: "elevenlabs-music",
      },
      {
        id: "pressmake-procedural",
        displayName: "内置音频",
        description: "Built-in procedural audio",
        kind: "local-builtin",
        builtIn: true,
        enabled: true,
        requiresSecret: false,
        hasSecret: false,
        connected: true,
        capabilities: ["sfx", "music"],
        llmModels: [],
        imageModels: [],
        speechModels: [],
        sfxModels: ["procedural-sfx"],
        musicModels: ["procedural-bgm"],
        model3dModels: [],
        sfxProtocol: "procedural-wav",
        musicProtocol: "procedural-wav",
      },
    ],
    availableModels: {
      image: [],
      video: [],
      model3d: [],
      speech: [],
      sfx: [
        ...(sfxResolved
          ? [{ providerId: "elevenlabs", providerName: "ElevenLabs", modelId: "eleven_text_to_sound_v3", displayName: "v3", capability: "sfx" as const, protocol: "elevenlabs-sfx" as const }]
          : []),
        { providerId: "pressmake-procedural", providerName: "内置音频", modelId: "procedural-sfx", displayName: "Built-in", capability: "sfx" as const, protocol: "procedural-wav" as const },
      ],
      music: [
        ...(musicResolved
          ? [{ providerId: "elevenlabs", providerName: "ElevenLabs", modelId: "music_v2_5", displayName: "v2.5", capability: "music" as const, protocol: "elevenlabs-music" as const }]
          : []),
        { providerId: "pressmake-procedural", providerName: "内置音频", modelId: "procedural-bgm", displayName: "Built-in", capability: "music" as const, protocol: "procedural-wav" as const },
      ],
    },
    configuredDefaults: {
      ...(configuredElevenLabs
        ? {
            sfx: { providerId: "elevenlabs", modelId: "eleven_text_to_sound_v3" },
            music: { providerId: "elevenlabs", modelId: "music_v2_5" },
          }
        : {}),
    },
    resolvedDefaults: {
      image: null,
      video: null,
      model3d: null,
      speech: null,
      sfx: sfxResolved
        ? { providerId: "elevenlabs", providerName: "ElevenLabs", modelId: "eleven_text_to_sound_v3", displayName: "v3", capability: "sfx", protocol: "elevenlabs-sfx" }
        : null,
      music: musicResolved
        ? { providerId: "elevenlabs", providerName: "ElevenLabs", modelId: "music_v2_5", displayName: "v2.5", capability: "music", protocol: "elevenlabs-music" }
        : null,
    },
    imageAvailable: false,
  });
}

function makeWorkshopAudioHarness(opts?: {
  caps?: MediaCapabilitiesStatus;
  generateSfx?: ReturnType<typeof vi.fn<(req: Record<string, unknown>) => Promise<unknown>>>;
  generateMusic?: ReturnType<typeof vi.fn<(req: Record<string, unknown>) => Promise<unknown>>>;
  resumeMediaOperation?: ReturnType<typeof vi.fn>;
}) {
  const byId = new Map<string, FakeElement>();
  const reg = (tag: string, id: string) => {
    const el = new FakeElement(tag, id);
    byId.set(id, el);
    return el;
  };

  const container = reg("div", "ai-audio-panel");
  const aiAudioKindSelect = reg("select", "ai-audio-kind-select");
  aiAudioKindSelect.value = "sfx";
  const aiAudioPromptInput = reg("textarea", "ai-audio-prompt-input");
  aiAudioPromptInput.value = "metallic sword clash";
  const aiAudioDurationInput = reg("input", "ai-audio-duration-input");
  aiAudioDurationInput.value = "2";
  const aiAudioLoopCheck = reg("input", "ai-audio-loop-check");
  aiAudioLoopCheck.checked = false;
  const aiAudioGenerateBtn = reg("button", "ai-audio-generate-btn");
  const aiAudioResumeBtn = reg("button", "ai-audio-resume-btn");
  const aiAudioStatusHint = reg("div", "ai-audio-status-hint");
  const aiAudioOperationId = reg("input", "ai-audio-operation-id");
  const aiAudioPreviewBox = reg("div", "ai-audio-preview-box");
  const aiAudioPreviewAudio = reg("audio", "ai-audio-preview-audio");
  const aiAudioPreviewMeta = reg("div", "ai-audio-preview-meta");
  const mediaTasksList = reg("div", "media-tasks-list");
  const audioWaveformStage = reg("div", "audio-waveform-stage");
  container.append(aiAudioStatusHint, aiAudioPreviewBox, audioWaveformStage);

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevStorage = globalThis.localStorage;
  const storageMap = new Map<string, string>();
  const fakeStorage = {
    getItem: (k: string) => storageMap.get(k) ?? null,
    setItem: (k: string, v: string) => {
      storageMap.set(k, v);
    },
    removeItem: (k: string) => {
      storageMap.delete(k);
    },
  };
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: fakeStorage,
  });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { localStorage: fakeStorage, addEventListener: () => {}, removeEventListener: () => {} },
  });
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: {
      getElementById: (id: string) => byId.get(id) ?? container.findById(id) ?? null,
      createElement: (tag: string) => new FakeElement(tag),
      querySelector: () => null,
    },
  });

  const generateSfx = opts?.generateSfx ?? vi.fn();
  const generateMusic = opts?.generateMusic ?? vi.fn();
  const resumeMediaOperation = opts?.resumeMediaOperation ?? vi.fn();
  const openAiSettings = vi.fn();
  const loadedStageItems: AudioStageItem[] = [];

  const projectState = {
    projectSwitching: false,
    snapshot: {
      project: { projectId: "proj-A" },
      projectSessionId: "11111111-1111-4111-8111-111111111111",
    },
  };

  const localState = {
    aiAudioBusy: false,
    sfxLastPreview: null,
    ttsLastPreview: null,
    aiAudioLastPreview: null,
    collectedMediaOperations: new Set<string>(),
    mediaNotices: new Map(),
    requestSeq: {
      audio: 0,
      model3d: 0,
      blender: 0,
    },
  } as unknown as AssetsWorkshopLocalState;

  const caps = opts?.caps ?? makeCaps();

  const domSeed: Record<string, FakeElement> = {
    aiAudioKindSelect,
    aiAudioPromptInput,
    aiAudioDurationInput,
    aiAudioLoopCheck,
    aiAudioGenerateBtn,
    aiAudioResumeBtn,
    aiAudioStatusHint,
    aiAudioOperationId,
    aiAudioPreviewBox,
    aiAudioPreviewAudio,
    aiAudioPreviewMeta,
    mediaTasksList,
    aiImageResumeBtn: reg("button", "ai-image-resume-btn"),
    ai3dResumeBtn: reg("button", "ai-3d-resume-btn"),
    ttsResumeBtn: reg("button", "tts-resume-btn"),
    aiImageStatusHint: reg("div", "ai-image-status-hint"),
    ai3dStatusHint: reg("div", "ai-3d-status-hint"),
    ttsStatusHint: reg("div", "tts-status-hint"),
  };
  const domProxy = new Proxy(domSeed, {
    get(target, prop: string) {
      if (!(prop in target)) {
        target[prop] = new FakeElement("div", prop);
      }
      return target[prop];
    },
  });

  const context = {
    dom: domProxy,
    desktop: {
      generateSfxAsset: generateSfx,
      generateMusicAsset: generateMusic,
      resumeMediaOperation,
    },
    state: {
      project: projectState,
      settings: {},
      turn: {},
    },
    settings: {
      getEffectiveMediaCapabilities: () => caps,
      openAiSettingsModal: openAiSettings,
    },
    shell: {
      showToast: vi.fn(),
    },
  } as unknown as AssetsWorkshopContext;

  const controller = createMediaTasksAndAiGenController(context, localState, {
    loadModelIntoInlineViewport: vi.fn(),
    loadAudioIntoWaveformStage: vi.fn(async (item: AudioStageItem) => {
      loadedStageItems.push(item);
    }),
    renderStudio3dShelf: vi.fn(),
    renderAudioStudioShelf: vi.fn(),
    resetWorkspaceMedia: vi.fn(),
    renderAssetsPanel: vi.fn(),
    refreshWorkspaceMediaSection: vi.fn(async () => {}),
  });

  return {
    controller,
    reg,
    container,
    localState,
    loadedStageItems,
    openAiSettings,
    generateSfx,
    generateMusic,
    resumeMediaOperation,
    dom: {
      aiAudioKindSelect,
      aiAudioPromptInput,
      aiAudioDurationInput,
      aiAudioLoopCheck,
      aiAudioStatusHint,
      aiAudioOperationId,
      aiAudioPreviewMeta,
    },
    switchProject(nextProjectId: string, nextSessionId: string) {
      projectState.snapshot = {
        project: { projectId: nextProjectId },
        projectSessionId: nextSessionId,
      };
    },
    cleanup() {
      Object.defineProperty(globalThis, "document", { configurable: true, value: prevDoc });
      Object.defineProperty(globalThis, "window", { configurable: true, value: prevWin });
      Object.defineProperty(globalThis, "localStorage", { configurable: true, value: prevStorage });
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const first = { path: "assets/audio/jump-default.wav", kind: "audio", bytes: 1, editable: false } as const;
const second = { ...first, path: "assets/audio/second.wav" };
const preview = (file: { path: string }, data = "AQ=="): WorkspaceMediaAssetPreview => ({
  path: file.path, kind: "audio", bytes: 1, dataUrl: `data:audio/wav;base64,${data}`,
});
const decoded = {
  duration: 1, numberOfChannels: 1, sampleRate: 44100,
  getChannelData: () => new Float32Array(256),
};

function makeWaveformHarness() {
  const h = makeWorkshopAudioHarness();
  onTestFinished(() => { vi.unstubAllGlobals(); h.cleanup(); });
  const play = h.reg("button", "btn-audio-wave-play");
  const use = h.reg("button", "btn-audio-stage-to-chat");
  const loop = h.reg("button", "btn-audio-wave-loop");
  const title = h.reg("strong", "audio-stage-title");
  const fallbackWrap = h.reg("div", "audio-waveform-fallback");
  const fallback = Object.assign(h.reg("audio", "audio-stage-fallback-audio"), {
    paused: true, pause() { this.paused = true; }, load() {}, removeAttribute() { fallback.src = ""; },
  });
  const stop = vi.fn();
  const decode = vi.fn(async (_bytes: ArrayBuffer) => decoded);
  Object.assign(window, {
    AudioContext: class {
      currentTime = 0;
      decodeAudioData = decode;
      createBufferSource() { return { start: vi.fn(), stop, connect: vi.fn(), disconnect: vi.fn() }; }
    },
  });
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  const read = vi.fn(async ({ relPath }: { relPath: string }) => preview({ path: relPath }));
  const insert = vi.fn();
  const refreshSnapshot = vi.fn();
  const project = {
    projectSwitching: false,
    snapshot: { projectSessionId: "S", project: { projectId: "P" }, pointers: { previewRev: 1, casVersion: 1 } },
  };
  const local = h.localState;
  local.mediaPreviewCache = new Map();
  local.audioStageLoadSeq = 0;
  const stage = createAudioWaveformStageController({
    dom: {}, projects: { refreshSnapshot },
    desktop: {
      readWorkspaceMediaAsset: read,
      synthesizeProceduralAudio: async ({ adoptIntoProject }: { adoptIntoProject: boolean }) => ({
        preset: "jump", wavDataUrl: preview(first, "Aw==").dataUrl, sampleRate: 44100, bytes: 1, durationSec: 1,
        committed: adoptIntoProject, outputPath: "assets/audio/saved.wav",
      }),
    },
    state: { project, settings: {}, turn: {} },
    shell: {
      showToast: vi.fn(),
      isAnyWriteRunning: () => false,
      isCurrentWorkspaceRevision: (snap: typeof project.snapshot) => !project.projectSwitching &&
        snap.projectSessionId === project.snapshot.projectSessionId &&
        snap.pointers.previewRev === project.snapshot.pointers.previewRev &&
        snap.pointers.casVersion === project.snapshot.pointers.casVersion,
    },
  } as unknown as AssetsWorkshopContext, local, {
    insertInstructionIntoComposer: insert, readProjectMediaTasks: () => [], isDeveloperMode: () => false,
    collectExistingWorkspacePaths: () => new Set(), handleAiAudio: vi.fn(), renderMediaCapabilitiesUi: vi.fn(),
    resetWorkspaceMedia: vi.fn(), renderAssetsPanel: vi.fn(), refreshWorkspaceMediaSection: vi.fn(),
  });
  return { ...stage, select: stage.selectWorkspaceAudioFile, local, project, refreshSnapshot, read, decode, stop, insert,
    play, use, loop, title, fallback, fallbackWrap };
}

describe("Audio Workshop selection", () => {
  it("enables Play after a real shelf reselect during native WAV decode in offline Chromium", async () => {
    const { chromium, resolveChromiumBinary } = await import("../../../../packages/playtest/dist/browser.js");
    const wav = await readFile(new URL("../../../../packages/engines/phaser-2d/templates/pixel-dash/assets/audio/jump-default.wav", import.meta.url));
    const pane = await readFile(new URL("../partials/stage-pane.html", import.meta.url), "utf8");
    const bundle = await build({
      entryPoints: [fileURLToPath(new URL("./audio-waveform-stage.ts", import.meta.url))],
      bundle: true, write: false, format: "iife", globalName: "Wave", loader: { ".css": "binary" },
    });
    const { executablePath } = await resolveChromiumBinary();
    const browser = await chromium.launch({ chromiumSandbox: true, ...(executablePath ? { executablePath } : {}) });
    try {
      const page = await browser.newPage({ offline: true });
      await page.setContent(pane.slice(pane.indexOf('<div class="audio-studio-shelf-list"'), pane.indexOf('<div class="audio-studio-dock"')));
      await page.addScriptTag({ content: bundle.outputFiles[0]!.text });
      const result = await page.evaluate(async ({ file, dataUrl }) => {
        const { Wave } = window as unknown as { Wave: typeof import("./audio-waveform-stage.js") };
        const snap = { project: { projectId: "P" }, projectSessionId: "S", pointers: { previewRev: 1, casVersion: 1 } };
        const stage = Wave.createAudioWaveformStageController({
          dom: { appWindow: document.body }, state: { project: { snapshot: snap } },
          desktop: { readWorkspaceMediaAsset: async () => ({ ...file, dataUrl }) },
          shell: { isCurrentWorkspaceRevision: () => true },
        } as unknown as AssetsWorkshopContext, {
          workspaceAudioFiles: [file], audioStageLoadSeq: 0, mediaPreviewCache: new Map(),
        } as unknown as AssetsWorkshopLocalState, {
          readProjectMediaTasks: () => [],
        } as unknown as Parameters<typeof createAudioWaveformStageController>[2]);
        const original = AudioContext.prototype.decodeAudioData;
        let decodes = 0;
        let pending: Promise<AudioBuffer> | undefined;
        AudioContext.prototype.decodeAudioData = function (bytes) {
          decodes++;
          return pending = original.call(this, bytes);
        };
        const play = document.querySelector<HTMLButtonElement>("#btn-audio-wave-play")!;
        await stage.selectWorkspaceAudioFile(file);
        const before = play.disabled && !stage.getAudioStageDebugState().hasBuffer;
        document.querySelector<HTMLButtonElement>("#audio-studio-shelf-list button[data-rel-path]")!.click();
        await pending;
        return { before, decodes, hasBuffer: stage.getAudioStageDebugState().hasBuffer, playDisabled: play.disabled };
      }, { file: { ...first, bytes: wav.length }, dataUrl: `data:audio/wav;base64,${wav.toString("base64")}` });
      expect(result).toEqual({ before: true, decodes: 1, hasBuffer: true, playDisabled: false });
    } finally {
      await browser.close();
    }
  }, 30_000);

  it("shares one read and decode across shelf reselects and a refresh that clears the cache", async () => {
    const h = makeWaveformHarness();
    const read = deferred<WorkspaceMediaAssetPreview>();
    const decode = deferred<typeof decoded>();
    h.read.mockReturnValueOnce(read.promise);
    h.decode.mockReturnValueOnce(decode.promise);
    const load = h.select(first);
    const repeat = h.select({ ...first });
    expect(h.read).toHaveBeenCalledOnce();
    read.resolve(preview(first));
    await Promise.all([load, repeat]);
    await h.select(first);
    expect(h.decode).toHaveBeenCalledOnce();
    h.local.mediaPreviewCache.clear();
    h.stopAudioStagePlayback(false);
    await h.select({ ...first });
    expect(h.use.disabled).toBe(true);
    expect(h.play.disabled).toBe(true);
    decode.resolve(decoded);
    await decode.promise;
    await h.select(first);
    expect(h.decode).toHaveBeenCalledOnce();
    expect(h.getAudioStageDebugState().hasBuffer).toBe(true);
    expect(h.play.disabled).toBe(false);
    expect(h.use.disabled).toBe(false);
  });

  it("stops A and disarms both the controls and handler throughout B's read and decode", async () => {
    const h = makeWaveformHarness();
    await h.select(first);
    h.toggleAudioStagePlayback();
    expect(h.getAudioStageDebugState().playing).toBe(true);
    const read = deferred<WorkspaceMediaAssetPreview>();
    const decode = deferred<typeof decoded>();
    h.read.mockReturnValueOnce(read.promise);
    h.decode.mockReturnValueOnce(decode.promise);
    const load = h.select(second);
    expect(h.stop).toHaveBeenCalledOnce();
    expect(h.title.title).toBe(second.path);
    expect(h.getAudioStageDebugState()).toMatchObject({ playing: false, hasBuffer: false, hasActiveRaf: false });
    expect(h.play.disabled).toBe(true);
    expect(h.loop.disabled).toBe(true);
    expect(h.use.disabled).toBe(true);
    h.handleAudioStageToChat();
    h.toggleAudioStagePlayback();
    expect(h.getAudioStageDebugState().playing).toBe(false);
    read.resolve(preview(second));
    await load;
    h.syncAudioStageControls();
    expect(h.use.disabled).toBe(true);
    h.handleAudioStageToChat();
    expect(h.insert).not.toHaveBeenCalled();
    decode.resolve(decoded);
    await decode.promise;
    expect(h.use.disabled).toBe(false);
    h.handleAudioStageToChat();
    expect(h.insert).toHaveBeenCalledWith(expect.stringContaining(second.path), second.path);
    h.local.audioStageSelectedKey = `file:${first.path}`;
    h.handleAudioStageToChat();
    expect(h.insert).toHaveBeenCalledOnce();
  });

  it("keeps the last A in A-B-A when the first decode and B read settle late", async () => {
    const h = makeWaveformHarness();
    const staleDecode = deferred<typeof decoded>();
    const staleRead = deferred<WorkspaceMediaAssetPreview>();
    h.decode.mockReturnValueOnce(staleDecode.promise);
    await h.select(first);
    h.read.mockReturnValueOnce(staleRead.promise);
    const b = h.select(second);
    await h.select(first);
    expect(h.decode).toHaveBeenCalledTimes(2);
    staleDecode.reject(new Error("old decode"));
    staleRead.resolve(preview(second));
    await b;
    expect(h.local.mediaPreviewCache.size).toBe(1);
    expect(h.getAudioStageDebugState()).toMatchObject({ hasBuffer: true, currentItemKey: `file:${first.path}` });
    expect(h.play.disabled).toBe(false);
    h.handleAudioStageToChat();
    expect(h.insert).toHaveBeenCalledWith(expect.any(String), first.path);
  });

  it("invalidates the same path on revision, payload or project changes", async () => {
    const h = makeWaveformHarness();
    await h.select(first);
    h.toggleAudioStagePlayback();
    const prior = h.project.snapshot;
    h.project.snapshot = { ...prior, pointers: { previewRev: 2, casVersion: 2 } };
    h.handleAudioStageToChat();
    h.syncAudioStageControls();
    expect(h.stop).toHaveBeenCalledOnce();
    expect(h.use.disabled).toBe(true);
    const pending = deferred<WorkspaceMediaAssetPreview>();
    h.read.mockReturnValueOnce(pending.promise);
    const refresh = h.select(first);
    expect(h.stop).toHaveBeenCalledOnce();
    expect(h.use.disabled).toBe(true);
    pending.resolve(preview(first));
    await refresh;
    expect(h.decode).toHaveBeenCalledTimes(2);
    const replaced = deferred<typeof decoded>();
    h.decode.mockReturnValueOnce(replaced.promise);
    const key = mediaCacheKey(h.project.snapshot as Parameters<typeof mediaCacheKey>[0], first.path);
    h.local.mediaPreviewCache.set(key, preview(first, "Ag=="));
    await h.select(first);
    expect(h.decode).toHaveBeenCalledTimes(3);
    expect(h.play.disabled).toBe(true);
    h.project.projectSwitching = true;
    h.handleAudioStageToChat();
    h.project.snapshot = { ...h.project.snapshot, projectSessionId: "S2", project: { projectId: "P2" } };
    h.project.projectSwitching = false;
    const next = deferred<WorkspaceMediaAssetPreview>();
    h.read.mockReturnValueOnce(next.promise);
    const load = h.select(first);
    replaced.resolve(decoded);
    await replaced.promise;
    expect(h.getAudioStageDebugState().hasBuffer).toBe(false);
    h.handleAudioStageToChat();
    expect(h.insert).not.toHaveBeenCalled();
    next.resolve(preview(first));
    await load;
    expect(h.play.disabled).toBe(false);
    h.handleAudioStageToChat();
    expect(h.insert).toHaveBeenCalledOnce();
  });

  it("lets a cancelled read fail late without clearing a retried selection", async () => {
    const h = makeWaveformHarness();
    const read = deferred<WorkspaceMediaAssetPreview>();
    h.read.mockReturnValueOnce(read.promise);
    const cancelled = h.select(first);
    h.clearAudioWaveformStage();
    await h.select(first);
    read.reject(new Error("cancelled"));
    await cancelled;
    expect(h.play.disabled).toBe(false);
    h.handleAudioStageToChat();
    expect(h.insert).toHaveBeenCalledWith(expect.any(String), first.path);
  });

  it("retries a decode ignored during a switch and a fallback that lost its source", async () => {
    const h = makeWaveformHarness();
    const interrupted = deferred<typeof decoded>();
    h.decode.mockReturnValueOnce(interrupted.promise).mockRejectedValueOnce(new Error("no decoder"));
    await h.select(first);
    h.project.projectSwitching = true;
    interrupted.resolve(decoded);
    await interrupted.promise;
    h.project.projectSwitching = false;
    expect(h.getAudioStageDebugState().hasBuffer).toBe(false);
    await h.select(first);
    expect(h.fallback.src).toBe(preview(first).dataUrl);
    h.fallback.removeAttribute();
    h.handleAudioStageToChat();
    expect(h.insert).not.toHaveBeenCalled();
    await h.select(first);
    expect(h.decode).toHaveBeenCalledTimes(3);
    expect(h.play.disabled).toBe(false);
  });

  it("restores the original on audition cancellation and accepts the revision saved by adoption", async () => {
    const h = makeWaveformHarness();
    await h.select(first);
    rememberAudioRegenMeta(h.local, `file:${first.path}`, {
      sourceKind: "sfx", preset: "jump", durationSec: 1, frequencyHz: 440, volume: 0.5, seed: 1,
    });
    expect((await h.handleRegenerateCurrentAudio()).ok).toBe(true);
    const decode = deferred<typeof decoded>();
    h.decode.mockReturnValueOnce(decode.promise);
    const audition = h.toggleRegenCandidateAudition();
    expect(h.getAudioStageDebugState().auditioningCandidate).toBe(true);
    h.dismissRegenCandidate();
    decode.resolve(decoded);
    await audition;
    expect(h.getAudioStageDebugState()).toMatchObject({
      hasPendingCandidate: false, playing: false, hasBuffer: true, currentItemKey: `file:${first.path}`,
    });
    expect((await h.handleRegenerateCurrentAudio()).ok).toBe(true);
    await h.toggleRegenCandidateAudition();
    expect(h.getAudioStageDebugState().playing).toBe(true);
    h.refreshSnapshot.mockImplementationOnce(async () => {
      h.project.snapshot = { ...h.project.snapshot, pointers: { previewRev: 2, casVersion: 2 } };
      h.stopAudioStagePlayback(false);
    });
    expect(await h.adoptRegenCandidate()).toBe(true);
    expect(h.insert).toHaveBeenCalledWith(expect.any(String), "assets/audio/saved.wav");
  });

  it("retries failed and empty reads, reuses a valid native fallback and clears it on switch", async () => {
    const h = makeWaveformHarness();
    h.read.mockRejectedValueOnce(new Error("read failed")).mockResolvedValueOnce({ ...first });
    await h.select(first);
    await h.select(first);
    expect(h.use.disabled).toBe(true);
    h.decode.mockRejectedValueOnce(new Error("decode failed"));
    await h.select(first);
    await h.select(first);
    expect(h.read).toHaveBeenCalledTimes(3);
    expect(h.decode).toHaveBeenCalledOnce();
    expect(h.fallbackWrap.classList.contains("hidden")).toBe(false);
    expect(h.fallback.src).toBe(preview(first).dataUrl);
    expect(h.use.disabled).toBe(false);
    h.fallback.paused = false;
    const load = h.select(second);
    expect(h.fallback.paused).toBe(true);
    expect(h.fallback.src).toBe("");
    expect(h.fallbackWrap.classList.contains("hidden")).toBe(true);
    await load;
    expect(h.play.disabled).toBe(false);
  });
});

describe("Item 68 · Workbench Audio Intent, Separate Preview & Turn Notice Redaction", () => {
  it("promotes save only for the current preview and leaves direct save available", () => {
    const h = makeWorkshopAudioHarness();
    try {
      const dom = {
        sfxPresetChips: new FakeElement("div"), sfxStatusHint: new FakeElement("span"),
        btnSfxPreview: new FakeElement("button"), btnSfxAdopt: new FakeElement("button"),
        sfxFreqInput: new FakeElement("input"), sfxDurationInput: new FakeElement("input"),
        sfxVolumeInput: new FakeElement("input"), sfxSeedInput: new FakeElement("input"),
        sfxOutputPathInput: new FakeElement("input"),
      };
      h.localState.sfxPreset = "jump";
      const audio = createAudioWaveformStageController({
        dom,
        state: { project: { snapshot: { projectSessionId: "sample", project: { skeletonId: "blank" }, pointers: { previewRev: null } } } },
        shell: { isSyncPendingSnapshot: () => false, isAnyWriteRunning: () => false },
        stage: { getAbState: () => null },
      } as unknown as AssetsWorkshopContext, h.localState, {} as Parameters<typeof createAudioWaveformStageController>[2]);
      audio.renderProceduralSfxStudio();
      expect(dom.btnSfxPreview.classList.contains("primary-btn")).toBe(true);
      expect(dom.btnSfxAdopt.disabled).toBe(false);
      expect(dom.sfxPresetChips.children.filter(c => c.getAttribute("aria-pressed") === "true")).toHaveLength(1);
      const item = { key: "mem:sfx", title: "Jump", dataUrl: "data:audio/wav;base64,AA==", sourceKind: "sfx" } as AudioStageItem;
      h.localState.audioStageItem = h.localState.sfxLastPreview = item;
      rememberAudioRegenMeta(h.localState, item.key, {
        sourceKind: "sfx", preset: "jump", frequencyHz: 440, durationSec: 0.22, volume: 0.65, seed: 0,
      });
      audio.syncSfxActions();
      expect(dom.btnSfxAdopt.classList.contains("primary-btn")).toBe(true);
      expect(dom.btnSfxPreview.classList.contains("primary-btn")).toBe(false);
      dom.sfxSeedInput.value = "13";
      audio.syncSfxActions();
      expect(dom.btnSfxPreview.classList.contains("primary-btn")).toBe(true);
      dom.sfxSeedInput.value = "0";
      dom.sfxPresetChips.children.find(chip => chip.dataset.sfxPreset === "coin")!.click();
      expect(dom.btnSfxAdopt.classList.contains("primary-btn")).toBe(false);
      expect(dom.btnSfxAdopt.disabled).toBe(false);
      expect(dom.sfxPresetChips.children.find(c => c.getAttribute("aria-pressed") === "true")!.dataset.sfxPreset).toBe("coin");
    } finally {
      h.cleanup();
    }
  });

  it("sends explicit providerId and model on initial Workshop SFX and BGM generation (even when configured external is currently unavailable)", async () => {
    const generateSfx = vi.fn(async (_req: Record<string, unknown>) => ({
      outcome: "completed",
      provider: "elevenlabs",
      model: "eleven_text_to_sound_v3",
      mediaType: "audio/mpeg",
      bytesBase64: "SUQzAw==",
      durationSec: 1.5,
      provenance: {
        actualSource: "external",
        state: "verified",
      },
    }));
    const generateMusic = vi.fn(async (_req: Record<string, unknown>) => ({
      outcome: "completed",
      provider: "elevenlabs",
      model: "music_v2_5",
      mediaType: "audio/mpeg",
      bytesBase64: "SUQzAw==",
      durationSec: 20,
      provenance: {
        actualSource: "external",
        state: "verified",
      },
    }));

    const h = makeWorkshopAudioHarness({ generateSfx, generateMusic });
    try {
      // Initial SFX call sends explicit providerId & model
      h.dom.aiAudioKindSelect.value = "sfx";
      await h.controller.handleAiAudio(false);
      expect(generateSfx).toHaveBeenCalledTimes(1);
      expect(generateSfx.mock.calls[0]?.[0]).toMatchObject({
        providerId: "elevenlabs",
        model: "eleven_text_to_sound_v3",
      });
      expect(h.loadedStageItems[0]?.provenance?.badgeLabel).toBe("ElevenLabs · 已生成");

      // Initial BGM call sends explicit providerId & model
      h.dom.aiAudioKindSelect.value = "music";
      h.dom.aiAudioPromptInput.value = "epic fighting arena bgm";
      h.dom.aiAudioDurationInput.value = "24";
      await h.controller.handleAiAudio(false);
      expect(generateMusic).toHaveBeenCalledTimes(1);
      expect(generateMusic.mock.calls[0]?.[0]).toMatchObject({
        providerId: "elevenlabs",
        model: "music_v2_5",
      });
      expect(h.loadedStageItems[1]?.provenance?.badgeLabel).toBe("ElevenLabs · 已生成");
    } finally {
      h.cleanup();
    }

    // Even when ElevenLabs has missing credentials (resolvedDefaults.sfx === null), resolveWorkshopAudioIntent retains ElevenLabs!
    const unavailableCaps = makeCaps({ sfxResolved: false, musicResolved: false, configuredElevenLabs: true });
    expect(resolveWorkshopAudioIntent(unavailableCaps, "sfx")).toMatchObject({
      providerId: "elevenlabs",
      model: "eleven_text_to_sound_v3",
      isExternal: true,
      isUnavailable: true,
    });
  });

  it("renders persistent actionable notice on external failure, preserves prior preview, and runs built-in preview as a SEPARATE operation with required badge", async () => {
    const generateSfx = vi.fn()
      // 1st call: ElevenLabs fails
      .mockResolvedValueOnce({
        outcome: "failed",
        provider: "elevenlabs",
        model: "eleven_text_to_sound_v3",
        retryable: true,
        errorMessage: "ElevenLabs auth failed sk_canary_secret_999",
        userNotice: "ElevenLabs 音效暂不可用。请检查服务商连接，或选择「试用内置音效」。",
        canOfferBuiltinPreview: true,
      })
      // 2nd call: User clicks 「试用内置音效」 -> separate built-in operation
      .mockResolvedValueOnce({
        outcome: "completed",
        provider: "pressmake-procedural",
        model: "procedural-sfx",
        mediaType: "audio/wav",
        bytesBase64: "UklGRg==",
        durationSec: 0.6,
        provenance: {
          actualSource: "built-in",
          state: "fallback_preview",
          originExternalProvider: "elevenlabs",
        },
      });

    const h = makeWorkshopAudioHarness({ generateSfx });
    try {
      // Seed an existing verified external preview to prove failures don't clobber it
      const existingVerified: AudioStageItem = {
        key: "mem:ai-audio",
        title: "已验证重击",
        operationId: "op-prior-verified",
        dataUrl: "data:audio/mpeg;base64,SUQz",
        durationSec: 1.2,
        meta: "ElevenLabs · 已生成",
        sourceKind: "ai-audio",
      };
      h.localState.aiAudioLastPreview = existingVerified;

      await h.controller.handleAiAudio(false);
      const firstOpId = (generateSfx.mock.calls[0]?.[0] as { idempotencyKey: string }).idempotencyKey;

      // Prior verified preview stays intact
      expect(h.localState.aiAudioLastPreview).toBe(existingVerified);

      // Persistent inline banner shows exact copy + 「检查服务商连接」 + 「试用内置音效」
      const banner = h.container.findById("ai-audio-intent-notice");
      expect(banner).not.toBeNull();
      expect(banner?.allText()).toContain("ElevenLabs 音效暂不可用。请检查服务商连接，或选择「试用内置音效」。");
      expect(banner?.allText()).not.toContain("sk_canary_secret_999");

      const buttons = banner?.findButtons() ?? [];
      const checkProviderBtn = buttons.find((b) => b.textContent.includes("检查服务商连接"));
      const tryBuiltinBtn = buttons.find((b) => b.textContent.includes("试用内置音效"));
      expect(checkProviderBtn).toBeDefined();
      expect(tryBuiltinBtn).toBeDefined();

      checkProviderBtn!.click();
      expect(h.openAiSettings).toHaveBeenCalledTimes(1);

      // Clicking 「试用内置音效」 runs a SEPARATE operation with fresh operationId & built-in preview badge
      tryBuiltinBtn!.click();
      await vi.waitFor(() => expect(generateSfx).toHaveBeenCalledTimes(2));

      const secondReq = generateSfx.mock.calls[1]?.[0] as {
        idempotencyKey: string;
        providerId?: string;
        retainForAdoption?: boolean;
      };
      expect(secondReq.idempotencyKey).not.toBe(firstOpId);
      expect(secondReq.idempotencyKey).toMatch(/^builtin-preview-11111111-1111-4111-8111-111111111111-[0-9a-f]{64}$/);
      expect(secondReq.providerId).toBe("pressmake-procedural");
      expect(secondReq.retainForAdoption).toBe(true);

      await vi.waitFor(() => expect(h.loadedStageItems).toHaveLength(1));
      const previewItem = h.loadedStageItems[0]!;
      expect(h.localState.aiAudioLastPreview).toBe(existingVerified);
      expect(previewItem.provenance).toMatchObject({
        actualProvider: "pressmake-procedural",
        actualSource: "built-in",
        state: "fallback_preview",
        badgeLabel: "内置试听 · 原 ElevenLabs 任务未完成",
        originExternalProvider: "elevenlabs",
        originExternalOperationId: firstOpId,
      });

      // Original failed external task is STILL preserved alongside the new preview task
      const tasks = readMediaTaskQueue(window.localStorage, "proj-A");
      expect(tasks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ operationId: firstOpId, status: "failed" }),
          expect.objectContaining({ operationId: secondReq.idempotencyKey, status: "ready" }),
        ]),
      );
    } finally {
      h.cleanup();
    }
  });

  it("isolates A/B project switching and out-of-order async completion", async () => {
    let resolveProjA!: (val: unknown) => void;
    const generateSfx = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveProjA = resolve;
        }),
    );

    const h = makeWorkshopAudioHarness({ generateSfx });
    try {
      const inflight = h.controller.handleAiAudio(false);
      // User switches from proj-A to proj-B before proj-A's request settles
      h.switchProject("proj-B", "22222222-2222-4222-8222-222222222222");
      resolveProjA({
        outcome: "completed",
        provider: "elevenlabs",
        model: "eleven_text_to_sound_v3",
        mediaType: "audio/mpeg",
        bytesBase64: "SUQzAw==",
        durationSec: 2.0,
      });
      await inflight;

      // Late proj-A result must NOT load into proj-B's stage or write into proj-B's task list
      expect(h.loadedStageItems).toHaveLength(0);
      expect(readMediaTaskQueue(window.localStorage, "proj-B")).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });

  it("keeps a late task failure off the active task banner and ignores stale action buttons after switching", async () => {
    const generateSfx = vi.fn(async () => ({
      outcome: "unknown_outcome",
      provider: "elevenlabs",
      model: "eleven_text_to_sound_v3",
      canOfferBuiltinPreview: true,
    }));
    const h = makeWorkshopAudioHarness({ generateSfx });
    try {
      await h.controller.handleAiAudio(false);
      const active = h.dom.aiAudioOperationId.value;
      const session = { projectId: "proj-A", projectSessionId: "11111111-1111-4111-8111-111111111111" };
      h.controller.handleMediaJobReadyNotice({
        ...session,
        kind: "sfx", jobId: "older-job", operationId: "older-operation", outcome: "failed",
        provider: "elevenlabs", model: "eleven_text_to_sound_v3",
        settledAt: new Date().toISOString(), version: 1,
      });
      const banner = h.container.findById("ai-audio-intent-notice");
      expect(banner?.dataset.audioOperationId).toBe(active);
      expect(banner?.allText()).toContain("ElevenLabs 任务状态暂无法确认。请先查看原任务结果。");
      expect(readMediaTaskQueue(window.localStorage, "proj-A")).toEqual(expect.arrayContaining([
        expect.objectContaining({ operationId: "older-operation", status: "failed" }),
      ]));
      const button = banner?.findButtons().find((item) => item.textContent === "试用内置音效");
      expect(button).toBeDefined();
      h.switchProject("proj-B", "22222222-2222-4222-8222-222222222222");
      button!.click();
      expect(generateSfx).toHaveBeenCalledTimes(1);
    } finally {
      h.cleanup();
    }
  });

  it("projects deduplicated Workbench turn audio notices and formats provenance badges while redacting all canary secrets", () => {
    const poisoned =
      "err sk_canary_secret_999 xi-api-key: canary_key_123 Bearer canary_token_456 https://cdn.test/a.mp3?token=canary_url_789";

    const cleanText = sanitizeWorkshopAudioText(poisoned);
    for (const canary of CANARIES) {
      expect(cleanText).not.toContain(canary);
    }

    expect(
      formatWorkshopAudioNoticeCopy({
        kind: "sfx",
        outcome: "pending",
        providerId: "elevenlabs",
        providerName: "ElevenLabs",
      }),
    ).toBe("ElevenLabs 已收到请求。可在音频任务中查看进度。");

    expect(
      formatWorkshopAudioNoticeCopy({
        kind: "music",
        outcome: "unknown_outcome",
        providerId: "elevenlabs",
        providerName: "ElevenLabs",
      }),
    ).toBe("ElevenLabs 任务状态暂无法确认。请先查看原任务结果。");

    // Stage provenance badges
    const baseItem: AudioStageItem = {
      key: "mem:ai-audio",
      title: "重击",
      dataUrl: "data:audio/wav;base64,UklGRg==",
      meta: "meta",
      sourceKind: "ai-audio",
    };
    expect(
      formatAudioStageProvenanceBadge({
        ...baseItem,
        provenance: {
          capability: "sfx",
          requestedProvider: "elevenlabs",
          actualProvider: "elevenlabs",
          actualProviderName: "ElevenLabs",
          actualSource: "external",
          state: "verified",
        },
      }),
    ).toBe("ElevenLabs · 已生成");

    expect(
      formatAudioStageProvenanceBadge({
        ...baseItem,
        provenance: {
          capability: "sfx",
          requestedProvider: "pressmake-procedural",
          actualProvider: "pressmake-procedural",
          actualSource: "built-in",
          state: "verified",
        },
      }),
    ).toBe("内置音频");

    expect(
      formatAudioStageProvenanceBadge({
        ...baseItem,
        provenance: {
          capability: "sfx",
          requestedProvider: "pressmake-procedural",
          actualProvider: "pressmake-procedural",
          actualSource: "built-in",
          state: "fallback_preview",
          originExternalProvider: "elevenlabs",
          originExternalProviderName: "ElevenLabs",
        },
      }),
    ).toBe("内置试听 · 原 ElevenLabs 任务未完成");

    // Turn live timeline notice projection + secret redaction
    const failedTurnNotice = projectWorkbenchTurnAudioNotice({
      projectSessionId: "sess-1",
      kind: "sfx",
      operationId: "op-hit-1",
      outcome: "failed",
      provider: "elevenlabs",
      errorMessage: poisoned,
    });
    expect(failedTurnNotice.message).toBe("ElevenLabs 音效暂不可用。请检查服务商连接，或选择「试用内置音效」。");
    expect(failedTurnNotice.showProviderAction).toBe(true);
    expect(failedTurnNotice.showWorkshopAction).toBe(true);
    for (const canary of CANARIES) {
      expect(JSON.stringify(failedTurnNotice)).not.toContain(canary);
    }

    const pendingTurnNotice = projectWorkbenchTurnAudioNotice({
      projectSessionId: "sess-1",
      kind: "music",
      operationId: "op-bgm-1",
      outcome: "pending",
      provider: "elevenlabs",
    });
    expect(pendingTurnNotice.message).toBe("ElevenLabs 已收到请求。可在音频任务中查看进度。");

    const unknownTurnNotice = projectWorkbenchTurnAudioNotice({
      projectSessionId: "sess-1",
      kind: "sfx",
      operationId: "op-hit-2",
      outcome: "unknown_outcome",
      provider: "elevenlabs",
    });
    expect(unknownTurnNotice.message).toBe("ElevenLabs 任务状态暂无法确认。请先查看原任务结果。");
  });

  it("renders playback fallback warning linked to original task on the audio waveform stage", () => {
    const h = makeWorkshopAudioHarness();
    try {
      const stageHeader = new FakeElement("div", "audio-stage-header");
      const audioStageMeta = new FakeElement("div", "audio-stage-meta");
      stageHeader.appendChild(audioStageMeta);
      const stageDom = new Proxy(
        {
          audioStageMeta,
          audioStageTitle: new FakeElement("div", "audio-stage-title"),
          audioStageTime: new FakeElement("div", "audio-stage-time"),
          audioStagePlayBtn: new FakeElement("button", "audio-stage-play-btn"),
          audioStageLoopBtn: new FakeElement("button", "audio-stage-loop-btn"),
          audioStageRegenBtn: new FakeElement("button", "audio-stage-regen-btn"),
          audioStageToChatBtn: new FakeElement("button", "audio-stage-to-chat-btn"),
          audioStageAdoptBtn: new FakeElement("button", "audio-stage-adopt-btn"),
          aiAudioOperationId: h.dom.aiAudioOperationId,
          aiAudioKindSelect: h.dom.aiAudioKindSelect,
        } as Record<string, FakeElement>,
        {
          get(target, prop: string) {
            if (!(prop in target)) target[prop] = new FakeElement("div", prop);
            return target[prop];
          },
        },
      );
      const handleAiAudio = vi.fn(async () => {});
      const stageController = createAudioWaveformStageController(
        {
          dom: stageDom,
          desktop: {},
          stage: {},
          shell: { showToast: vi.fn(), updateStatusChrome: vi.fn() },
          state: {
            settings: {},
            project: { snapshot: { project: { projectId: "proj-A" }, projectSessionId: "11111111-1111-4111-8111-111111111111" } },
            turn: {},
          },
        } as unknown as AssetsWorkshopContext,
        h.localState,
        {
          isDeveloperMode: () => false,
          collectExistingWorkspacePaths: () => new Set(),
          insertInstructionIntoComposer: vi.fn(),
          readProjectMediaTasks: () => [],
          handleAiAudio,
          renderMediaCapabilitiesUi: vi.fn(),
          resetWorkspaceMedia: vi.fn(),
          renderAssetsPanel: vi.fn(),
          refreshWorkspaceMediaSection: vi.fn(async () => {}),
        },
      );

      stageController.showPlaybackFallbackWarning({
        cueLabel: "重击",
        operationId: "op-ext-heavy-hit",
        kind: "sfx",
      });

      const warningBanner = h.container.findById("audio-stage-playback-warning");
      expect(warningBanner).not.toBeNull();
      expect(warningBanner?.allText()).toContain("本局的「重击」音效读取失败，暂用内置音效。");
      const taskBtn = warningBanner?.findButtons().find((b) => b.textContent.includes("查看原音频任务"));
      expect(taskBtn).toBeDefined();
      taskBtn!.click();
      expect(h.dom.aiAudioOperationId.value).toBe("op-ext-heavy-hit");
      expect(handleAiAudio).toHaveBeenCalledWith(true, "重击");

      stageController.clearPlaybackFallbackWarning();
      expect(warningBanner?.classList.contains("hidden")).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  it("distinguishes ElevenLabs HTTP 402 subscription_required from connection failures in zh-CN and en-US with 0 CJK leaks", async () => {
    const CJK_RE = /[\u4e00-\u9fff]/;
    try {
      // 1. zh-CN: subscription_required + HTTP 402 -> clear plan message, NO Check Provider action
      setActiveWorkbenchLocale("zh-CN");
      expect(
        classifyWorkshopAudioFailure({
          httpStatus: 402,
          providerErrorCode: "subscription_required",
          providerErrorCategory: "auth_or_plan",
        }),
      ).toBe("plan_required");
      expect(
        classifyWorkshopAudioFailure({
          httpStatus: 401,
          providerErrorCategory: "auth_or_plan",
        }),
      ).toBe("connection_or_unavailable");

      const zhPlanTurn = projectWorkbenchTurnAudioNotice({
        projectSessionId: "sess-402",
        kind: "music",
        operationId: "op-bgm-402",
        outcome: "failed",
        provider: "elevenlabs",
        model: "music_v2_5",
        httpStatus: 402,
        providerErrorCode: "subscription_required",
        providerErrorCategory: "auth_or_plan",
        errorMessage: "ElevenLabs music failed sk_canary_secret_999",
      });
      expect(zhPlanTurn.message).toBe("当前 ElevenLabs 套餐不支持音乐生成，可升级订阅套餐，或选择「试用内置音乐」。");
      expect(zhPlanTurn.message).not.toContain("请检查服务商连接");
      expect(zhPlanTurn.showProviderAction).toBe(false);
      expect(zhPlanTurn.showWorkshopAction).toBe(true);
      expect(zhPlanTurn.failureKind).toBe("plan_required");
      expect(JSON.stringify(zhPlanTurn)).not.toContain("sk_canary_secret_999");

      const zhUnknown402Turn = projectWorkbenchTurnAudioNotice({
        projectSessionId: "sess-402",
        kind: "music",
        operationId: "op-bgm-402-unk",
        outcome: "failed",
        provider: "elevenlabs",
        httpStatus: 402,
        providerErrorCategory: "payment_unknown",
      });
      expect(zhUnknown402Turn.message).toContain("HTTP 402");
      expect(zhUnknown402Turn.message).not.toContain("请检查服务商连接");
      expect(zhUnknown402Turn.showProviderAction).toBe(false);
      expect(zhUnknown402Turn.showWorkshopAction).toBe(true);

      // True 401 auth/connection failure keeps Check Provider guidance & button
      const zhAuth401Turn = projectWorkbenchTurnAudioNotice({
        projectSessionId: "sess-402",
        kind: "music",
        operationId: "op-bgm-401",
        outcome: "failed",
        provider: "elevenlabs",
        httpStatus: 401,
        providerErrorCategory: "auth_or_plan",
      });
      expect(zhAuth401Turn.message).toBe("ElevenLabs 音乐暂不可用。请检查服务商连接，或选择「试用内置音乐」。");
      expect(zhAuth401Turn.showProviderAction).toBe(true);
      expect(zhAuth401Turn.showWorkshopAction).toBe(true);

      // Live tool_finished audio-notice event in zh-CN
      const zhRuntimePlan = projectAudioRuntimeEventNotice({
        projectSessionId: "sess-402",
        kind: "music",
        state: "failed",
        operationId: "op-bgm-rt-402",
        summary: "当前 ElevenLabs 套餐不支持音乐生成，可升级订阅套餐，或选择「试用内置音乐」。",
      });
      expect(zhRuntimePlan.message).toBe("当前 ElevenLabs 套餐不支持音乐生成，可升级订阅套餐，或选择「试用内置音乐」。");
      expect(zhRuntimePlan.showProviderAction).toBe(false);
      expect(zhRuntimePlan.showWorkshopAction).toBe(true);

      // 2. en-US: natural English copy with 0 CJK leaks across all notice projections
      setActiveWorkbenchLocale("en-US");
      const enPlanTurn = projectWorkbenchTurnAudioNotice({
        projectSessionId: "sess-402",
        kind: "music",
        operationId: "op-bgm-402-en",
        outcome: "failed",
        provider: "elevenlabs",
        model: "music_v2_5",
        httpStatus: 402,
        providerErrorCode: "subscription_required",
        providerErrorCategory: "auth_or_plan",
        errorMessage: "当前 ElevenLabs 套餐不支持音乐生成，可升级订阅套餐，或选择「试用内置音乐」。",
      });
      expect(enPlanTurn.message).toBe(
        "Your current ElevenLabs plan does not include music generation. Upgrade your plan or try built-in music.",
      );
      expect(CJK_RE.test(enPlanTurn.message)).toBe(false);
      expect(enPlanTurn.message).not.toMatch(/check provider connection/i);
      expect(enPlanTurn.showProviderAction).toBe(false);
      expect(enPlanTurn.showWorkshopAction).toBe(true);

      const enUnknown402Turn = projectWorkbenchTurnAudioNotice({
        projectSessionId: "sess-402",
        kind: "music",
        operationId: "op-bgm-402-unk-en",
        outcome: "failed",
        provider: "elevenlabs",
        httpStatus: 402,
        providerErrorCategory: "payment_unknown",
      });
      expect(enUnknown402Turn.message).toContain("HTTP 402");
      expect(CJK_RE.test(enUnknown402Turn.message)).toBe(false);
      expect(enUnknown402Turn.showProviderAction).toBe(false);

      const enAuth401Turn = projectWorkbenchTurnAudioNotice({
        projectSessionId: "sess-402",
        kind: "music",
        operationId: "op-bgm-401-en",
        outcome: "failed",
        provider: "elevenlabs",
        httpStatus: 401,
        providerErrorCategory: "auth_or_plan",
      });
      expect(enAuth401Turn.message).toContain("Check provider connection");
      expect(CJK_RE.test(enAuth401Turn.message)).toBe(false);
      expect(enAuth401Turn.showProviderAction).toBe(true);

      const enRuntimePlan = projectAudioRuntimeEventNotice({
        projectSessionId: "sess-402",
        kind: "music",
        state: "failed",
        operationId: "op-bgm-rt-402-en",
        summary: "当前 ElevenLabs 套餐不支持音乐生成，可升级订阅套餐，或选择「试用内置音乐」。",
      });
      expect(enRuntimePlan.message).toBe(
        "Your current ElevenLabs plan does not include music generation. Upgrade your plan or try built-in music.",
      );
      expect(CJK_RE.test(enRuntimePlan.message)).toBe(false);
      expect(enRuntimePlan.showProviderAction).toBe(false);

      // 3. Workshop inline banner suppresses "Check Provider" and highlights "Try Built-in Music" on 402 subscription_required
      const generateMusic = vi.fn().mockResolvedValueOnce({
        outcome: "failed",
        provider: "elevenlabs",
        model: "music_v2_5",
        retryable: true,
        errorMessage: "ElevenLabs subscription_required",
        userNotice: "当前 ElevenLabs 套餐不支持音乐生成，可升级订阅套餐，或选择「试用内置音乐」。",
        canOfferBuiltinPreview: true,
        provenance: {
          httpStatus: 402,
          providerErrorCode: "subscription_required",
          providerErrorCategory: "auth_or_plan",
        },
      });
      const h = makeWorkshopAudioHarness({ generateMusic });
      try {
        h.dom.aiAudioKindSelect.value = "music";
        h.dom.aiAudioPromptInput.value = "stadium synth rock";
        h.dom.aiAudioDurationInput.value = "12";
        await h.controller.handleAiAudio(false);

        const banner = h.container.findById("ai-audio-intent-notice");
        expect(banner).not.toBeNull();
        expect(banner?.allText()).toContain(
          "Your current ElevenLabs plan does not include music generation. Upgrade your plan or try built-in music.",
        );
        expect(CJK_RE.test(banner?.allText() ?? "")).toBe(false);
        const buttons = banner?.findButtons() ?? [];
        expect(buttons.some((b) => b.dataset.audioNoticeAction === "check-provider")).toBe(false);
        expect(buttons.some((b) => b.dataset.audioNoticeAction === "try-builtin-preview" && b.textContent === "Try Built-in Music")).toBe(true);
      } finally {
        h.cleanup();
      }
    } finally {
      setActiveWorkbenchLocale("zh-CN");
    }
  });
});

import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import {
  AdaptiveGlbViewer, GLB_WEBGL_GLOBAL_KEY, inspectGlbViewerMetadata,
  type GlbViewerSceneInfo, type GlbWebGlViewerCallbacks,
} from "../glb-viewer.js";
import { setActiveWorkbenchLocale, tt } from "../i18n/runtime-locale.js";
import { createStudio3dStageController } from "./studio3d-stage.js";
import type { AssetsWorkshopContext, AssetsWorkshopLocalState } from "./types.js";

// Keep real preflight, load sequencing, context-loss fallback and animation state.
// Only the GPU backend is a stand-in. Canvas2D can parse the triangle and see its clip.
function triangle(animated: boolean) {
  const bin = Buffer.from(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1]).buffer);
  const json = JSON.stringify({
    asset: { version: "2.0" }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
    buffers: [{ byteLength: bin.length }], bufferViews: [{ buffer: 0, byteLength: bin.length }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: "VEC3", min: [0, 0, 0], max: [1, 1, 0] },
      { bufferView: 0, byteOffset: 36, componentType: 5126, count: 2, type: "SCALAR", min: [0], max: [1] },
      { bufferView: 0, componentType: 5126, count: 2, type: "VEC3" },
    ],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    animations: animated ? [{
      samplers: [{ input: 1, output: 2 }], channels: [{ sampler: 0, target: { node: 0, path: "translation" } }],
    }] : undefined,
  });
  const chunk = Buffer.from(json.padEnd(Math.ceil(json.length / 4) * 4));
  const words = (...values: number[]) => Buffer.from(new Uint32Array(values).buffer);
  return Buffer.concat([
    words(0x46546c67, 2, 28 + chunk.length + bin.length, chunk.length, 0x4e4f534a), chunk,
    words(bin.length, 0x004e4942), bin,
  ]);
}

function element() {
  const classes = new Set<string>();
  return Object.assign(new EventTarget(), {
    classList: {
      add: (name: string) => classes.add(name), remove: (name: string) => classes.delete(name),
      toggle: (name: string, enabled: boolean) => enabled ? classes.add(name) : classes.delete(name),
      contains: (name: string) => classes.has(name),
    },
    remove: vi.fn(),
  });
}

function workshop(webgl = true) {
  const pause = element();
  const play = element();
  const attrs = new Map<string, string>();
  const button = Object.assign(element(), {
    title: "", dataset: {} as Record<string, string>, disabled: true,
    querySelector: (selector: string) => selector === "[data-play]" ? play : pause,
    setAttribute: (name: string, value: string) => attrs.set(name, value),
  });
  const binding = vi.spyOn(button, "addEventListener");
  const canvas = Object.assign(element(), { parentElement: { insertBefore: vi.fn() }, getContext: () => null });
  vi.stubGlobal("document", {
    getElementById: (id: string) => id === "btn-studio3d-animation" ? button : id === "studio3d-inline-canvas" ? canvas : null,
    createElement: element, querySelector: () => null,
  });
  let events: GlbWebGlViewerCallbacks = {};
  const gpu = {
    loadGlbBytes: vi.fn(async (bytes: Uint8Array) => ({
      renderer: "webgl", totalTriangles: 1, materialCount: 1, textureCount: 0,
      animations: inspectGlbViewerMetadata(bytes).animations,
    } as GlbViewerSceneInfo)),
    setAutoSpin: vi.fn(), setWireframe: vi.fn(), setLightingPreset: vi.fn(), setAnimationPlaying: vi.fn(),
    setAnimationClip: vi.fn(), seekAnimation: vi.fn(), resetView: vi.fn(), resize: vi.fn(), clear: vi.fn(), dispose: vi.fn(),
  };
  vi.stubGlobal("window", {
    [GLB_WEBGL_GLOBAL_KEY]: {
      version: 1, isWebGlAvailable: () => webgl,
      createWebGlGlbViewer: (_: unknown, callbacks: GlbWebGlViewerCallbacks) => { events = callbacks; return gpu; },
    },
  });
  const loaded = vi.fn();
  const failed = vi.fn();
  const controller = createStudio3dStageController({
    dom: { btnAi3dGenerate: element() }, state: { project: { snapshot: null } },
  } as unknown as AssetsWorkshopContext, { studio3dLoadSeq: 0 } as AssetsWorkshopLocalState, {
    readProjectMediaTasks: () => [], insertInstructionIntoComposer: vi.fn(), handleAi3d: vi.fn(),
    onModelSceneLoaded: loaded, onModelSceneError: failed,
  });
  const load = (key: string, animated = true) => controller.loadModelIntoInlineViewport({
    key, title: key, glbDataUrl: "blob:preview", glbBytes: triangle(animated),
  });
  const click = () => button.dispatchEvent(new Event("click"));
  const check = (state: "hidden" | "playing" | "paused") => {
    const paused = state === "paused";
    const key = paused ? "studio3d.resumeAnimation" : "studio3d.pauseAnimation";
    expect(button.classList.contains("hidden")).toBe(state === "hidden");
    expect(button.disabled).toBe(state === "hidden");
    expect(attrs.get("aria-pressed")).toBe(String(paused));
    expect(button.title).toBe(tt(key));
    expect(attrs.get("aria-label")).toBe(tt(key));
    expect(button.dataset).toMatchObject({ i18nTitle: key, i18nAriaLabel: key });
    expect(pause.classList.contains("hidden")).toBe(paused);
    expect(play.classList.contains("hidden")).toBe(!paused);
  };
  return { controller, gpu, binding, loaded, failed, load, click, check, loseContext: () => events.onContextLost?.() };
}

const settle = () => new Promise<void>(resolve => setTimeout(resolve, 0));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setActiveWorkbenchLocale(null);
});

it("uses a single initially hidden native toolbar button next to Reset", () => {
  const html = readFileSync(new URL("../partials/stage-pane.html", import.meta.url), "utf8");
  expect(html.match(/id="btn-studio3d-animation"/g)).toHaveLength(1);
  const afterReset = html.match(/id="btn-studio3d-reset".*?<\/button>\s*(<button [^>]+>)/s)?.[1];
  expect(afterReset).toContain('id="btn-studio3d-animation"');
  expect(afterReset).toContain('type="button"');
  expect(afterReset).toContain('class="icon-btn studio3d-tool-icon hidden"');
  expect(afterReset).toContain('aria-pressed="false"');
  expect(afterReset).toContain("disabled");
});

it.each(["en-US", "zh-CN"] as const)("pauses in place with independent view controls in %s", async locale => {
  setActiveWorkbenchLocale(locale);
  const { controller, gpu, load, click, check } = workshop();
  load("actor");
  check("hidden");
  await settle();
  check("playing");
  gpu.setAnimationPlaying.mockClear();
  click();
  check("paused");
  expect(gpu.setAnimationPlaying).toHaveBeenCalledExactlyOnceWith(false);
  controller.setInlineWireframe(true);
  controller.toggleInlineAutoSpin();
  controller.resetInlineView();
  check("paused");
  expect(gpu.setWireframe).toHaveBeenLastCalledWith(true);
  expect(gpu.setAutoSpin).toHaveBeenLastCalledWith(true);
  expect(gpu.resetView).toHaveBeenCalledOnce();
  click();
  check("playing");
  expect(gpu.setAnimationPlaying.mock.calls).toEqual([[false], [true]]);
  expect(gpu.setAutoSpin).toHaveBeenLastCalledWith(true);
  expect(gpu.loadGlbBytes).toHaveBeenCalledOnce();
  for (const operation of [gpu.clear, gpu.dispose, gpu.setAnimationClip, gpu.seekAnimation]) {
    expect(operation).not.toHaveBeenCalled();
  }
});

it("resets playback on replacement and binds once across ten switches", async () => {
  const { gpu, binding, controller, load, check, click } = workshop();
  for (let i = 0; i <= 10; i++) {
    load(`model-${i}`);
    check("hidden");
    await settle();
    check("playing");
    gpu.setAnimationPlaying.mockClear();
    click();
    check("paused");
    expect(gpu.setAnimationPlaying).toHaveBeenCalledExactlyOnceWith(false);
  }
  expect(binding).toHaveBeenCalledOnce();
  controller.clearInlineStudio3dViewport();
  check("hidden");
  click();
  expect(gpu.setAnimationPlaying).toHaveBeenCalledOnce();
});

it("hides for static, invalid and guarded previews even after a paused animation", async () => {
  const { controller, gpu, failed, load, check, click } = workshop();
  load("actor");
  await settle();
  click();
  check("paused");
  load("prop", false);
  await settle();
  check("hidden");
  controller.loadModelIntoInlineViewport({ key: "bad", title: "Bad", glbDataUrl: "invalid" });
  await settle();
  expect(failed).toHaveBeenCalledOnce();
  check("hidden");
  controller.loadModelIntoInlineViewport({ key: "big", title: "Big", bytes: 30 * 1024 ** 2, glbDataUrl: "blob:big" });
  check("hidden");
  expect(gpu.loadGlbBytes).toHaveBeenCalledTimes(2);
});

it.each([true, false])("hides even with Canvas2D clip metadata (initial WebGL = %s)", async webgl => {
  const { load, check, loaded, loseContext, gpu, click } = workshop(webgl);
  load("actor");
  await settle();
  if (webgl) {
    check("playing");
    click();
    loseContext();
  }
  expect(loaded).toHaveBeenCalledTimes(webgl ? 2 : 1);
  check("hidden");
  gpu.setAnimationPlaying.mockClear();
  click();
  expect(gpu.setAnimationPlaying).not.toHaveBeenCalled();
});

it.each(["replace", "reopen", "clear"])("ignores a late animated scene after %s", async action => {
  const { gpu, controller, load, loaded, check, click } = workshop();
  let finish!: () => void;
  const hold = new Promise<void>(resolve => { finish = resolve; });
  const decode = gpu.loadGlbBytes.getMockImplementation()!;
  gpu.loadGlbBytes.mockImplementationOnce(async bytes => { await hold; return decode(bytes); });
  load("old");
  await settle();
  expect(gpu.loadGlbBytes).toHaveBeenCalledOnce();
  if (action === "reopen") {
    controller.setInlineViewerPaused(true);
    check("hidden");
    controller.setInlineViewerPaused(false);
    await settle();
    check("playing");
    click();
  } else if (action === "clear") {
    controller.clearInlineStudio3dViewport();
  } else {
    load("new", false);
  }
  await settle();
  const resizeCount = gpu.resize.mock.calls.length;
  finish();
  await settle();
  check(action === "reopen" ? "paused" : "hidden");
  expect(gpu.resize).toHaveBeenCalledTimes(resizeCount);
  expect(loaded).toHaveBeenCalledTimes(action === "clear" ? 0 : 1);
});

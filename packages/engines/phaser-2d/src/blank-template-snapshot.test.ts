import { afterEach, describe, expect, it, vi } from "vitest";
import { GameSnapshotSchema, StableObjectRefSchema } from "@pressmake/protocol";

const phaserState = vi.hoisted(() => ({
  gameInstance: null as { scene?: unknown } | null,
  renderListeners: [] as Array<() => void>,
  heroRect: null as Record<string, unknown> | null,
}));

vi.mock("phaser", () => {
  class MockScene {
    scale = { width: 1280, height: 720 };
    cameras = {
      main: {
        visible: true,
        alpha: 1,
        x: 0,
        y: 0,
        width: 1280,
        height: 720,
        scrollX: 0,
        scrollY: 0,
        renderList: [] as unknown[],
        setBackgroundColor: vi.fn(),
        setZoom: vi.fn(),
        setScroll: vi.fn((x: number, y: number) => {
          this.cameras.main.scrollX = x;
          this.cameras.main.scrollY = y;
        }),
      },
    };
    add = {
      text: vi.fn(() => {
        const txt = {
          scaleX: 1,
          scaleY: 1,
          setOrigin: vi.fn().mockReturnThis(),
          setDepth: vi.fn().mockReturnThis(),
          setScale: vi.fn((sx: number, sy?: number) => {
            txt.scaleX = sx;
            txt.scaleY = sy ?? sx;
            return txt;
          }),
        };
        return txt;
      }),
      rectangle: vi.fn((x: number, y: number, width: number, height: number) => {
        const rect = {
          x,
          y,
          width,
          height,
          displayOriginX: width / 2,
          displayOriginY: height / 2,
          visible: true,
          scaleX: 1,
          scaleY: 1,
          parentContainer: null,
          setStrokeStyle: vi.fn().mockReturnThis(),
          setScale: vi.fn((sx: number, sy?: number) => {
            rect.scaleX = sx;
            rect.scaleY = sy ?? sx;
            return rect;
          }),
          setDepth: vi.fn().mockReturnThis(),
          setFillStyle: vi.fn().mockReturnThis(),
          setPosition: vi.fn((nx: number, ny: number) => {
            rect.x = nx;
            rect.y = ny;
            return rect;
          }),
        };
        phaserState.heroRect = rect;
        this.cameras.main.renderList.push(rect);
        return rect;
      }),
    };
    game = {
      canvas: Object.assign(new EventTarget(), { style: {}, parentElement: { append: vi.fn() } }),
    };
    events = {
      once: vi.fn(),
      on: vi.fn((event: string, fn: () => void) => {
        if (event === "render") phaserState.renderListeners.push(fn);
      }),
    };
    constructor(_key?: string) {}
  }

  class MockGame {
    constructor(config: { scene?: Array<{ create?: () => void }> }) {
      phaserState.gameInstance = config;
      for (const scene of config.scene ?? []) {
        scene.create?.();
      }
    }
  }

  return {
    default: {
      AUTO: 0,
      Scale: { FIT: 3, CENTER_BOTH: 1 },
      Scenes: { Events: { RENDER: "render", SHUTDOWN: "shutdown" } },
      GameObjects: {
        GetCalcMatrix: (target: { x: number; y: number }) => ({
          calc: {
            setQuad: (left: number, top: number, right: number, bottom: number) => [
              target.x + left,
              target.y + top,
              target.x + right,
              target.y + top,
              target.x + right,
              target.y + bottom,
              target.x + left,
              target.y + bottom,
            ],
          },
        }),
      },
      Scene: MockScene,
      Game: MockGame,
    },
  };
});

function createFakeAudioContext() {
  const makeParam = (value = 1) => ({
    value,
    setValueAtTime(v: number) {
      this.value = v;
    },
    linearRampToValueAtTime() {},
    exponentialRampToValueAtTime() {},
    cancelScheduledValues() {},
  });
  const makeNode = () => ({ connect: vi.fn(), disconnect: vi.fn() });
  return class FakeAudioContext {
    currentTime = 0;
    sampleRate = 48000;
    state = "suspended";
    destination = makeNode();
    createGain = () => ({ ...makeNode(), gain: makeParam(1) });
    createDynamicsCompressor = () => ({
      ...makeNode(),
      threshold: makeParam(-3),
      knee: makeParam(0),
      ratio: makeParam(20),
      attack: makeParam(0.003),
      release: makeParam(0.25),
      reduction: 0,
    });
    createOscillator = () => ({
      ...makeNode(),
      type: "sine",
      frequency: makeParam(440),
      start: vi.fn(),
      stop: vi.fn(),
      onended: null as (() => void) | null,
    });
    createBufferSource = () => ({
      ...makeNode(),
      buffer: null,
      loop: false,
      playbackRate: makeParam(1),
      start: vi.fn(),
      stop: vi.fn(),
      onended: null as (() => void) | null,
    });
    createBiquadFilter = () => ({
      ...makeNode(),
      type: "lowpass",
      frequency: makeParam(1000),
      Q: makeParam(1),
    });
    createBuffer = (_ch: number, length: number, sampleRate: number) => ({
      duration: length / sampleRate,
      length,
      sampleRate,
      numberOfChannels: 1,
      getChannelData: () => new Float32Array(length),
    });
    decodeAudioData = vi.fn();
    async resume() {
      this.state = "running";
    }
    async close() {
      this.state = "closed";
    }
  };
}

afterEach(() => {
  phaserState.gameInstance = null;
  phaserState.renderListeners.length = 0;
  phaserState.heroRect = null;
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("Phaser 2D blank template __PRESSMAKE__ snapshot & restart audio contract", () => {
  it("emits strictly valid GameSnapshotSchema & StableObjectRefSchema snapshots and resets audioCueCount on reset()", async () => {
    const fakeWindow = Object.assign(new EventTarget(), {
      parent: null,
      location: new URL("http://127.0.0.1:4173/?seed=123"),
      innerWidth: 1280,
      innerHeight: 720,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
    }) as unknown as Window & {
      __PRESSMAKE__?: {
        schemaVersion: number;
        getSnapshot(): Record<string, unknown>;
        reset(seed?: number): void;
      };
    };
    fakeWindow.parent = fakeWindow;
    vi.stubGlobal("window", fakeWindow);
    vi.stubGlobal("document", {
      createElement: () => Object.assign(new EventTarget(), { style: {}, blur: vi.fn(), remove: vi.fn() }),
    });
    vi.stubGlobal("AudioContext", createFakeAudioContext());

    await import("../templates/blank/src/main.js");

    expect(fakeWindow.__PRESSMAKE__).toBeDefined();

    // Snapshot before RENDER (screenBounds omitted) must already satisfy strict GameSnapshotSchema.
    const bootSnap = fakeWindow.__PRESSMAKE__!.getSnapshot();
    const bootParsed = GameSnapshotSchema.safeParse(bootSnap);
    expect(bootParsed.success, JSON.stringify(bootParsed)).toBe(true);
    expect(bootSnap).toMatchObject({ phase: "menu", seed: 123, tick: 0, metrics: { score: 0, audioCueCount: 0 } });
    expect(bootParsed.success && bootParsed.data.recentEvents).toEqual([]);

    // Trigger RENDER so screenBounds is projected for hero-actor, then re-validate every object strictly.
    for (const listener of phaserState.renderListeners) listener();
    const renderedSnap = fakeWindow.__PRESSMAKE__!.getSnapshot();
    const renderedParsed = GameSnapshotSchema.safeParse(renderedSnap);
    expect(renderedParsed.success, JSON.stringify(renderedParsed)).toBe(true);
    expect(Array.isArray(renderedSnap.objects)).toBe(true);
    const objects = renderedSnap.objects as Array<Record<string, unknown>>;
    expect(objects.length).toBeGreaterThanOrEqual(3);
    for (const obj of objects) {
      const objParsed = StableObjectRefSchema.safeParse(obj);
      expect(objParsed.success, JSON.stringify({ obj, objParsed })).toBe(true);
      expect("worldPos" in obj).toBe(false);
      expect("props" in obj).toBe(false);
    }
    expect(objects.find((o) => o.objectId === "hero-actor")?.screenBounds).toBeDefined();

    const press = (code: string, repeat = false) =>
      fakeWindow.dispatchEvent(Object.assign(new Event("keydown"), { code, repeat }));
    press("Space");
    press("Space", true);
    expect(fakeWindow.__PRESSMAKE__!.getSnapshot()).toMatchObject({
      phase: "playing", seed: 123, tick: 0, metrics: { score: 0, audioCueCount: 0 }, recentEvents: [],
    });
    press("Space");
    press("Space", true);
    const afterAction = GameSnapshotSchema.parse(fakeWindow.__PRESSMAKE__!.getSnapshot());
    expect(afterAction.metrics.score).toBe(1);
    expect(afterAction.metrics.audioCueCount).toBe(1);
    expect(afterAction.recentEvents).toContain("confirm");

    // Authored properties persist across a round reset, unlike transient effects and bounds.
    const [scene] = phaserState.gameInstance!.scene as Array<{
      applyEditablePatch(id: string, props: Record<string, string | number>, policy: "live"): { ok: boolean };
    }>;
    expect(scene!.applyEditablePatch("hero-actor", { color: "#ef4444", scale: 1.5, moveSpeed: 320 }, "live").ok).toBe(true);
    expect(scene!.applyEditablePatch("main-camera", { zoom: 1.2 }, "live").ok).toBe(true);
    fakeWindow.__PRESSMAKE__!.reset(42);
    const afterReset = GameSnapshotSchema.safeParse(fakeWindow.__PRESSMAKE__!.getSnapshot());
    expect(afterReset.success, JSON.stringify(afterReset)).toBe(true);
    expect(afterReset.success && afterReset.data).toMatchObject({
      phase: "playing", seed: 42, tick: 0, recentEvents: [],
      metrics: {
        score: 0, elapsedSeconds: 0, effectsSettled: true, audioCueCount: 0,
        heroColor: "#ef4444", heroScale: 1.5, moveSpeed: 320, cameraZoom: 1.2,
      },
    });
    const hero = () => GameSnapshotSchema.parse(fakeWindow.__PRESSMAKE__!.getSnapshot())
      .objects?.find(obj => obj.objectId === "hero-actor");
    expect(hero()?.screenBounds).toBeUndefined();
    for (const listener of phaserState.renderListeners) listener();
    expect(hero()?.screenBounds).toBeDefined();
    expect(phaserState.heroRect).toMatchObject({ x: 640, y: 360, scaleX: 1.5, scaleY: 1.5 });
  });
});

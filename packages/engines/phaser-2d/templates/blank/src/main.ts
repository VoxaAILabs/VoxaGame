import Phaser from "phaser";
import { createVoxaPlayRuntime, disposePhaserGame, type PlayDeclarations } from "@pressmake/game-sdk/voxa-play";
import declarations from "./voxa-play.json";
import {
  createAudioDirector,
  createJuice2D,
  createStageDirectEditBridge,
  type LiveObjectPatchCallbackResult,
  type StageDirectEditObject,
  type StageEditablePropSpec,
  type StageEditablePropValue,
  type StageNormalizedRect,
  type StageTuningParamSpec,
} from "@pressmake/game-sdk";
import configData from "./config.json";
import { bindRoundInput } from "./round-input.js";

const audio = createAudioDirector();
const juice = createJuice2D({ audio });
const seedParam = new URLSearchParams(window.location.search).get("seed") ?? "";
const initialSeed = /^-?\d+$/.test(seedParam) && Number.isSafeInteger(Number(seedParam)) ? Number(seedParam) : 42;

const HERO_EDITABLE_PROPS: readonly StageEditablePropSpec[] = [
  {
    key: "color",
    label: "颜色",
    group: "material",
    type: "color",
    defaultValue: "#38bdf8",
    applyPolicy: "live",
    aliases: ["tint", "颜色", "涂装"],
  },
  {
    key: "scale",
    label: "视觉缩放",
    group: "transform",
    type: "number",
    min: 0.5,
    max: 2.5,
    step: 0.1,
    unit: "x",
    defaultValue: 1,
    applyPolicy: "live",
    aliases: ["size", "尺寸", "大小", "缩放"],
  },
  {
    key: "moveSpeed",
    label: "移动速度",
    group: "prop",
    type: "number",
    min: 80,
    max: 520,
    step: 20,
    unit: "px/s",
    defaultValue: 240,
    applyPolicy: "live",
    aliases: ["speed", "速度", "移速", "跑速"],
  },
];

const CAMERA_EDITABLE_PROPS: readonly StageEditablePropSpec[] = [
  {
    key: "zoom",
    label: "镜头缩放",
    group: "camera",
    type: "number",
    min: 0.5,
    max: 2,
    step: 0.1,
    defaultValue: 1,
    applyPolicy: "live",
    aliases: ["cameraZoom", "缩放"],
  },
];

function parseHexColorInt(hex: string): number | null {
  const raw = hex.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(raw)) {
    return Number.parseInt(raw.slice(1), 16);
  }
  if (/^#[0-9a-fA-F]{3}$/.test(raw)) {
    const [r, g, b] = raw.slice(1).split("");
    return Number.parseInt(`${r}${r}${g}${g}${b}${b}`, 16);
  }
  return null;
}

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

/**
 * Projects the rectangle's rendered quad in canvas coordinates after Phaser's RENDER event.
 * The bridge maps these normalized bounds through the canvas CSS rect, including letterboxing and DPR.
 */
function projectPhaserObjectBounds(
  scene: Phaser.Scene,
  target: Phaser.GameObjects.Rectangle | null,
): StageNormalizedRect | undefined {
  const cam = scene.cameras?.main;
  const scaleW = scene.scale?.width ?? 0;
  const scaleH = scene.scale?.height ?? 0;
  if (!target || !cam?.visible || cam.alpha <= 0 || !cam.renderList.includes(target) ||
      cam.width <= 0 || cam.height <= 0 || scaleW <= 0 || scaleH <= 0) {
    return undefined;
  }
  // Both Rectangle renderers use this transform, including the camera's actual scroll and zoom.
  const { calc } = Phaser.GameObjects.GetCalcMatrix(target, cam, target.parentContainer?.getWorldTransformMatrix());
  const left = -target.displayOriginX;
  const top = -target.displayOriginY;
  const quad = calc.setQuad(left, top, left + target.width, top + target.height);
  const minX = Math.min(quad[0]!, quad[2]!, quad[4]!, quad[6]!);
  const minY = Math.min(quad[1]!, quad[3]!, quad[5]!, quad[7]!);
  const maxX = Math.max(quad[0]!, quad[2]!, quad[4]!, quad[6]!);
  const maxY = Math.max(quad[1]!, quad[3]!, quad[5]!, quad[7]!);

  const clipLeft = clamp(minX, cam.x, cam.x + cam.width);
  const clipTop = clamp(minY, cam.y, cam.y + cam.height);
  const clipRight = clamp(maxX, cam.x, cam.x + cam.width);
  const clipBottom = clamp(maxY, cam.y, cam.y + cam.height);
  const x = round4(clamp(clipLeft / scaleW, 0, 1));
  const y = round4(clamp(clipTop / scaleH, 0, 1));
  const x2 = round4(clamp(clipRight / scaleW, 0, 1));
  const y2 = round4(clamp(clipBottom / scaleH, 0, 1));
  const w = round4(x2 - x);
  const h = round4(y2 - y);
  return w > 0.002 && h > 0.002 ? { x, y, w, h } : undefined;
}

class BlankScene extends Phaser.Scene {
  private titleText: Phaser.GameObjects.Text | null = null;
  private heroBody: Phaser.GameObjects.Rectangle | null = null;
  private renderedHeroBounds: StageNormalizedRect | undefined;
  private controls?: ReturnType<typeof bindRoundInput>;
  phase: "menu" | "playing" = "menu";
  private ready = false;
  private tick = 0;
  private elapsedSeconds = 0;
  private effectsSettled = true;
  private score = 0;
  private seed = initialSeed;
  private heroColor = "#38bdf8";
  private heroScale = 1;
  private heroMoveSpeed = 240;
  private cameraZoom = 1;
  private recentEvents: string[] = [];
  onCreated: (() => void) | null = null;

  constructor() {
    super("main");
  }

  create(): void {
    this.renderedHeroBounds = undefined;
    const { width, height } = this.scale;
    this.cameras.main.setBackgroundColor("#0d1117");
    this.cameras.main.setZoom(this.cameraZoom);

    this.titleText = this.add
      .text(width / 2, height * 0.22, "Blank Phaser 2D Project", {
        fontSize: "20px",
        color: "#9ca3af",
      })
      .setOrigin(0.5)
      .setDepth(5);

    const fillInt = parseHexColorInt(this.heroColor) ?? 0x38bdf8;
    this.heroBody = this.add
      .rectangle(width / 2, height / 2, 128, 128, fillInt)
      .setStrokeStyle(3, 0xe6edf3, 0.85)
      .setScale(this.heroScale)
      .setDepth(10);

    this.controls = bindRoundInput(this.game.canvas, {
      enabled: () => !play || play.inputOwner,
      playing: () => this.phase === "playing",
      start: () => {
        this.restartRun();
        play?.notifyStarted();
      },
      move: (dx, dy, source) => {
        const hero = this.heroBody;
        if (!hero) return;
        // A single soft pickup sound when crossing the drag threshold, independent of confirm.
        if (source === "grab" && !audio.isMuted()) {
          void audio.unlock();
          audio.playSynthCue("footstep", 0.25);
        }
        const zoom = source === "keyboard" ? 1 : this.cameraZoom;
        hero.x = clamp(hero.x + dx / zoom, hero.width / 2, width - hero.width / 2);
        hero.y = clamp(hero.y + dy / zoom, hero.height / 2, height - hero.height / 2);
      },
      confirm: () => this.confirm(),
      restart: () => this.restartRun(),
    });
    this.controls.render(this.score);
    this.events.once(Phaser.Scenes.Events.SHUTDOWN, () => this.disposeControls());
    this.events.on(Phaser.Scenes.Events.RENDER, () => {
      this.renderedHeroBounds = projectPhaserObjectBounds(this, this.heroBody);
    });
    this.ready = true;
    this.onCreated?.();
  }

  private confirm(): void {
    if (!this.heroBody) return;
    this.score += 1;
    this.controls?.render(this.score);
    this.effectsSettled = false;
    this.recentEvents.push("confirm");
    if (this.recentEvents.length > 24) this.recentEvents.shift();
    if (!audio.isMuted()) {
      void audio.unlock();
      audio.playSynthCue("confirm", 0.4);
    }
    juice.triggerImpact("light", {
      x: this.heroBody.x,
      y: this.heroBody.y,
      particles: false,
    });
  }

  clearInputs(): void {
    this.controls?.clear();
  }

  disposeControls(): void {
    this.controls?.dispose();
    this.ready = false;
  }

  override update(_time: number, delta: number): void {
    if (this.phase !== "playing") return;
    this.tick += 1;
    const dtSec = Math.min(delta, 50) / 1000;
    this.elapsedSeconds += dtSec;
    const snap = juice.step(dtSec);
    const cam = this.cameras.main;
    const targetScrollX = Math.abs(snap.camera.offsetX) > 1e-4 ? snap.camera.offsetX : 0;
    const targetScrollY = Math.abs(snap.camera.offsetY) > 1e-4 ? snap.camera.offsetY : 0;
    if (cam.scrollX !== targetScrollX || cam.scrollY !== targetScrollY) {
      cam.setScroll(targetScrollX, targetScrollY);
    }

    const squashScaleX = snap.squash.settled || Math.abs(snap.squash.scaleX - 1) < 0.004 ? 1 : snap.squash.scaleX;
    const squashScaleY = snap.squash.settled || Math.abs(snap.squash.scaleY - 1) < 0.004 ? 1 : snap.squash.scaleY;
    this.effectsSettled = targetScrollX === 0 && targetScrollY === 0 && squashScaleX === 1 && squashScaleY === 1;
    if (this.heroBody) {
      this.controls?.step(this.heroMoveSpeed * dtSec);
      const nextScaleX = this.heroScale * squashScaleX;
      const nextScaleY = this.heroScale * squashScaleY;
      if (this.heroBody.scaleX !== nextScaleX || this.heroBody.scaleY !== nextScaleY) {
        this.heroBody.setScale(nextScaleX, nextScaleY);
      }
    }
    if (this.titleText) {
      if (this.titleText.scaleX !== squashScaleX || this.titleText.scaleY !== squashScaleY) {
        this.titleText.setScale(squashScaleX, squashScaleY);
      }
    }
  }

  applyEditablePatch(
    objectId: string,
    patch: Record<string, StageEditablePropValue>,
    applyPolicy: "live" | "next_restart",
  ): LiveObjectPatchCallbackResult {
    if (objectId === "hero-actor" && this.heroBody) {
      let applied = false;
      if (typeof patch.color === "string") {
        const parsed = parseHexColorInt(patch.color);
        if (parsed === null) {
          return { ok: false, error: `Invalid hex color: ${patch.color}` };
        }
        this.heroColor = patch.color.trim().toLowerCase();
        this.heroBody.setFillStyle(parsed);
        applied = true;
      }
      if (typeof patch.scale === "number" && Number.isFinite(patch.scale)) {
        this.heroScale = clamp(patch.scale, 0.5, 2.5);
        this.heroBody.setScale(this.heroScale);
        applied = true;
      }
      if (typeof patch.moveSpeed === "number" && Number.isFinite(patch.moveSpeed)) {
        this.heroMoveSpeed = clamp(patch.moveSpeed, 80, 520);
        applied = true;
      }
      if (!applied) {
        return { ok: false, error: "No supported hero-actor properties in patch" };
      }
      return {
        ok: true,
        props: { color: this.heroColor, scale: this.heroScale, moveSpeed: this.heroMoveSpeed },
        applyPolicy,
      };
    }

    if (objectId === "main-camera" && this.cameras?.main) {
      if (typeof patch.zoom === "number" && Number.isFinite(patch.zoom)) {
        this.cameraZoom = clamp(patch.zoom, 0.5, 2);
        this.cameras.main.setZoom(this.cameraZoom);
        return { ok: true, props: { zoom: this.cameraZoom }, applyPolicy };
      }
      return { ok: false, error: "No supported main-camera properties in patch" };
    }

    return { ok: false, error: `Unknown editable object: ${objectId}` };
  }

  restartRun(nextSeed?: number): void {
    this.clearInputs();
    this.phase = "playing";
    if (typeof nextSeed === "number" && Number.isSafeInteger(nextSeed)) {
      this.seed = nextSeed;
    }
    this.tick = 0;
    this.elapsedSeconds = 0;
    this.score = 0;
    this.controls?.render(this.score);
    this.recentEvents = [];
    this.renderedHeroBounds = undefined;
    juice.reset();
    audio.stopAll({ resetMetrics: true });
    this.effectsSettled = true;
    this.titleText?.setScale(1);
    if (this.heroBody) {
      this.heroBody.setPosition(this.scale.width / 2, this.scale.height / 2);
      this.heroBody.setScale(this.heroScale);
    }
    if (this.cameras?.main) {
      this.cameras.main.setScroll(0, 0);
      this.cameras.main.setZoom(this.cameraZoom);
    }
  }

  getBridgeObjects(): StageDirectEditObject[] {
    const heroBounds = this.renderedHeroBounds;
    return [
      {
        sceneId: "main",
        objectId: "scene-root",
        label: "Blank Scene",
        kind: "scene",
        zIndex: 0,
        visible: true,
        pickable: false,
        worldPos: { x: 0, y: 0 },
      },
      {
        sceneId: "main",
        objectId: "hero-actor",
        parentId: "scene-root",
        label: "主角",
        kind: "player",
        aliases: ["hero", "player", "主角", "角色"],
        zIndex: 10,
        visible: Boolean(this.ready && this.heroBody?.visible !== false && heroBounds),
        pickable: true,
        ...(heroBounds ? { screenBounds: heroBounds } : {}),
        ...(this.heroBody ? { worldPos: { x: round4(this.heroBody.x), y: round4(this.heroBody.y) } } : {}),
        editableProps: HERO_EDITABLE_PROPS,
        props: {
          color: this.heroColor,
          scale: this.heroScale,
          moveSpeed: this.heroMoveSpeed,
        },
      },
      {
        sceneId: "main",
        objectId: "main-camera",
        parentId: "scene-root",
        label: "主镜头",
        kind: "camera",
        aliases: ["camera", "main camera", "镜头", "相机", "主镜头"],
        zIndex: 0,
        visible: true,
        pickable: false,
        editableProps: CAMERA_EDITABLE_PROPS,
        props: {
          zoom: this.cameraZoom,
        },
      },
    ];
  }

  isSceneReady(): boolean {
    return this.ready;
  }

  getTick(): number {
    return this.tick;
  }

  getScore(): number {
    return this.score;
  }

  getSeed(): number {
    return this.seed;
  }

  getRecentEvents(): string[] {
    return [...this.recentEvents];
  }

  getRuntimeMetrics(): {
    readonly score: number;
    readonly playerX: number;
    readonly playerY: number;
    readonly heroColor: string;
    readonly heroScale: number;
    readonly moveSpeed: number;
    readonly cameraZoom: number;
    readonly elapsedSeconds: number;
    readonly effectsSettled: boolean;
    readonly audioCueCount: number;
  } {
    const scaleW = this.scale?.width ?? 1280;
    const scaleH = this.scale?.height ?? 720;
    return {
      score: this.score,
      playerX: round4(this.heroBody?.x ?? scaleW / 2),
      playerY: round4(this.heroBody?.y ?? scaleH / 2),
      heroColor: this.heroColor,
      heroScale: this.heroScale,
      moveSpeed: this.heroMoveSpeed,
      cameraZoom: this.cameraZoom,
      elapsedSeconds: this.elapsedSeconds,
      effectsSettled: this.effectsSettled,
      audioCueCount: audio.getAudioMetrics().playedCount,
    };
  }
}

export const initialConfig = configData;

const mainScene = new BlankScene();
const configRecord = configData as {
  specs?: readonly StageTuningParamSpec[];
  values?: Record<string, number | boolean>;
};
const tuningValues: Record<string, number | boolean> = {
  ...(configRecord.values ?? {}),
};

const stageBridge = createStageDirectEditBridge({
  recordingAudio: audio,
  getObjects: () => mainScene.getBridgeObjects(),
  ...(Array.isArray(configRecord.specs) && configRecord.specs.length > 0
    ? { tuningSpecs: configRecord.specs }
    : {}),
  getTuning: () => ({ ...tuningValues }),
  onLiveTuningPatch: (patch) => {
    Object.assign(tuningValues, patch);
    if (typeof patch.moveSpeed === "number") {
      mainScene.applyEditablePatch("hero-actor", { moveSpeed: patch.moveSpeed }, "live");
    }
    return { ...tuningValues };
  },
  onLiveObjectPatch: (objectId, patch, meta) =>
    mainScene.applyEditablePatch(objectId, patch, meta.applyPolicy),
  onRestart: (seed) => {
    mainScene.restartRun(seed);
  },
  getStateSummary: () => ({
    sceneId: "main",
    seed: mainScene.getSeed(),
    phase: mainScene.phase,
    tick: mainScene.getTick(),
    score: mainScene.getScore(),
  }),
  isReady: () => mainScene.isSceneReady(),
  suspendAudio: () => audio.stopAll(),
});

mainScene.onCreated = () => {
  stageBridge.hydrateInitialDocument();
};

const disposeBridge = stageBridge.mountPreviewBridge();
(window as unknown as { __PRESSMAKE__?: Record<string, unknown> }).__PRESSMAKE__ = {
  schemaVersion: 1,
  isReady: () => mainScene.isSceneReady(),
  getSnapshot: () => ({
    schemaVersion: 1,
    sceneId: "main",
    seed: mainScene.getSeed(),
    phase: mainScene.phase,
    tick: mainScene.getTick(),
    metrics: mainScene.getRuntimeMetrics(),
    recentEvents: mainScene.getRecentEvents(),
    objects: mainScene.getBridgeObjects().map((o) => ({
      sceneId: o.sceneId ?? "main",
      objectId: o.objectId,
      kind: o.kind,
      label: o.label,
      ...(o.screenBounds ? { screenBounds: o.screenBounds } : {}),
    })),
  }),
  reset: (nextSeed?: number) => {
    mainScene.restartRun(nextSeed);
  },
};
const game = new Phaser.Game({
  type: Phaser.AUTO,
  parent: "phaser-root",
  width: 1280,
  height: 720,
  backgroundColor: "#0d1117",
  // Pointer capture and touch-action handle drags, including non-cancelable touchcancel events.
  input: { touch: { capture: false } },
  scale: {
    mode: Phaser.Scale.FIT,
    autoCenter: Phaser.Scale.CENTER_BOTH,
  },
  scene: [mainScene],
});

function teardown() {
  mainScene.disposeControls();
  disposeBridge();
  void audio.dispose();
  disposePhaserGame(game, { forceLoseContext: true, removeCanvas: true });
}

const play = globalThis.location?.hash?.startsWith("#voxaPlay=") ? createVoxaPlayRuntime({
  declarations: declarations as PlayDeclarations,
  canvas: () => game.canvas,
  audio: {
    hasAudio: true,
    initialMuted: true,
    onMuteChange: muted => audio.setMuted(muted),
    onUnlockInGesture: () => audio.unlock(),
    onSuspend: () => audio.stopAll(),
  },
  hooks: {
    onStart: mode => {
      game.resume();
      if (mode === "instant" && mainScene.phase === "menu") mainScene.restartRun();
      return { started: mainScene.phase === "playing" };
    },
    onClearInputs: () => mainScene.clearInputs(),
    onPause: () => game.pause(),
    onResume: () => game.resume(),
    onReplay: () => {
      mainScene.restartRun();
      game.resume();
    },
    onTeardown: teardown,
  },
}) : null;
if (play) {
  audio.setMuted(true);
  game.events.on(Phaser.Core.Events.POST_RENDER, () => {
    if (!mainScene.isSceneReady() || play.disposed) return;
    play.notifyFirstFrame(window.innerWidth, window.innerHeight, game.canvas);
    play.notifyInputReady();
  });
}
window.addEventListener("beforeunload", () => {
  if (play) play.dispose();
  else teardown();
}, { once: true });

import {createVoxaPlayRuntime,type PlayDeclarations,type VoxaPlayClientRuntime} from "@pressmake/game-sdk/voxa-play";
import {createStageDirectEditBridge,type StageTuningParamSpec} from "@pressmake/game-sdk";
import {isSoftwareWebGlContext,mountOriginalThreeGame} from "@pressmake/three-runtime";
import type * as T from "three";
import config from "./config.json";
import declarations from "./voxa-play.json";
import {machine} from "./drive";
import {hud} from "./hud";
import {getStrings,resolveInitialLocale,subscribeLocaleChange,type Locale} from "./locale";
import {titleScreen} from "./title";
import {loadCars,world} from "./view";

export const initialConfig = config;
const root = document.getElementById("three-root");
if (root) void boot(root);

async function boot(root: HTMLElement) {
  let locale: Locale = resolveInitialLocale();
  let copy = getStrings(locale);
  const embedded = Boolean(globalThis.location?.hash?.startsWith("#voxaPlay="));
  document.documentElement.lang = locale;
  document.documentElement.setAttribute("data-pressmake-viewport-mode", declarations.viewportMode);
  if (embedded) document.documentElement.dataset.voxaPlay = "1";
  document.title = copy.docTitle;
  root.setAttribute("aria-label", copy.canvasAria);

  let play: VoxaPlayClientRuntime | undefined;
  let game: Awaited<ReturnType<typeof mountOriginalThreeGame>> | undefined;
  let disposeBridge: (() => void) | undefined;
  let replaying = false;
  let loopStopped = false;
  let pendingStartInstant = false;
  let pendingPause = false;
  let readyFrame = 0;
  let disposed = false;
  let canvas: HTMLCanvasElement | null = null;
  let view: ReturnType<typeof world> | undefined;
  const isHostPaused = () => Boolean(play?.paused);

  const ride = machine(locale);
  ride.reset(42);
  let restart = () => ride.reset(ride.state.seed);
  const ui = hud(ride, () => restart(), locale, embedded, isHostPaused);
  ui.node.hidden = true;
  const title = titleScreen(ride, ui.node, ui.startAudio, locale, isHostPaused);

  function bindCanvas(element: HTMLCanvasElement) {
    canvas = element;
    canvas.dataset.voxaAction = "surface";
    play?.attachCanvas(canvas);
  }

  function applyLocale(next: Locale) {
    if (next === locale) return;
    locale = next;
    copy = getStrings(locale);
    document.documentElement.lang = locale;
    document.title = copy.docTitle;
    root.setAttribute("aria-label", copy.canvasAria);
    ride.setLocale(locale);
    title.setLocale(locale);
    ui.setLocale(locale);
  }
  const unsubLocale = subscribeLocaleChange(applyLocale);

  const stopLoop = () => {
    ui.clearInputs();
    ride.state.paused = true;
    if (!game) {
      pendingPause = true;
      return;
    }
    game.pause();
    if (!loopStopped) {
      loopStopped = true;
      game.shell.stop();
    }
  };

  const resumeLoop = () => {
    pendingPause = false;
    ride.state.paused = ui.isMenuOpen();
    if (!game) return;
    game.resume();
    if (loopStopped) {
      loopStopped = false;
      const activeGame = game;
      activeGame.shell.start((dt) => {
        if (play?.disposed || play?.paused || activeGame.getFrameError()) return false;
        activeGame.advanceRenderFrame(dt);
        return false;
      });
    }
  };

  const teardown = () => {
    if (disposed) return;
    disposed = true;
    cancelAnimationFrame(readyFrame);
    window.removeEventListener("pagehide", onPageHide);
    unsubLocale();
    ui.clearInputs();
    title.dispose();
    ui.dispose();
    view?.dispose();
    disposeBridge?.();
    game?.dispose();
  };

  const onPageHide = (event: PageTransitionEvent) => {
    if (event.persisted) return;
    if (play) play.dispose();
    else teardown();
  };
  window.addEventListener("pagehide", onPageHide);

  // Initialize VoxaPlay runtime immediately so HELLO fires without waiting on GLB decoding/shader compile.
  if (embedded) {
    play = createVoxaPlayRuntime({
      declarations: declarations as PlayDeclarations,
      canvas: () => canvas ?? game?.renderer.domElement ?? null,
      audio: {
        hasAudio: true,
        initialMuted: true,
        getAudioContexts: () => [game?.context.audioContext, ui.audioContext()],
        onMuteChange(muted) {
          if (muted) void game?.context.audioContext?.suspend();
          game?.setMuted(muted);
          ui.setMuted(muted);
        },
        onUnlockInGesture() {
          ui.startAudio();
          return ui.audioContext()?.state === "running";
        },
      },
      hooks: {
        onStart(mode) {
          if (mode === "instant") {
            if (game) game.start();
            else pendingStartInstant = true;
          }
        },
        onClearInputs: () => ui.clearInputs(),
        onPause: stopLoop,
        onResume: resumeLoop,
        onContextLost: stopLoop,
        onReplay: () => {
          if (loopStopped) resumeLoop();
          restart();
        },
        onTeardown: teardown,
      },
    });
  }

  const cars = await loadCars();
  if (disposed) return;

  const mounted = await mountOriginalThreeGame({
    container: root,
    title: copy.docTitle,
    defaultSeed: 42,
    requestedBackend: embedded ? "webgl2" : "auto",
    selfManagedWorld: true,
    onBackendLost() {
      play?.attachCanvas(null);
      play?.notifyContextLost(true);
    },
    onBackendRecovered(backend) {
      root.setAttribute("data-backend", backend.activeBackend);
      if (backend.canvas) bindCanvas(backend.canvas);
    },
    onStart(ctx) {
      if (play?.audio.muted) void ctx.audioContext?.suspend();
      title.play();
      if (!replaying) play?.notifyStarted();
    },
    onAudioUnlock(context) {
      if (play?.audio.muted) void context?.suspend();
    },
    config,
    cleanCoverHudElements: [ui.node],
    onInit(ctx) {
      bindCanvas(ctx.renderer.domElement);
      const renderer = ctx.renderer as T.WebGLRenderer & { isWebGLRenderer?: boolean };
      const gl = renderer.isWebGLRenderer ? renderer.getContext?.() : null;
      const software = Boolean(gl && isSoftwareWebGlContext(gl));
      if (software) {
        const w = root.clientWidth || window.innerWidth || 1280;
        const h = root.clientHeight || window.innerHeight || 720;
        renderer.setPixelRatio(0.55);
        renderer.setSize(w, h, false);
        if (renderer.debug) renderer.debug.checkShaderErrors = false;
      }
      ctx.scene.onAfterRender = (r: T.WebGLRenderer, _scene: T.Scene, cam: T.Camera) => {
        const hasTarget = typeof r.getRenderTarget === "function" && r.getRenderTarget();
        if (cam === ctx.camera && !hasTarget) play?.afterRenderFrame(r.domElement);
      };
      view = world(ctx, cars, ride, software);
    },
    onReset(_ctx, seed) {
      ride.reset(seed);
      ui.reset();
    },
    onFixedStep(_ctx, dt) {
      if (play?.paused) return;
      title.play();
      ride.step(dt);
    },
    onFrame(ctx, dt) {
      if (play?.paused) return;
      if (ctx.phase === "menu") title.menu();
      view?.draw();
      if (!title.active) ui.draw(dt);
    },
    getState() {
      const a = ride.state;
      const p = a.p;
      return {
        metrics: {
          title: title.active,
          driving: p.travel > 0.25,
          speed: Math.round(Math.abs(p.s) * 3.6),
          x: p.x,
          z: p.z,
          heading: p.h,
          distance: p.travel,
          race: a.racing,
          checkpoint: a.gate,
          place: a.place,
          drift: a.drift,
          hits: a.crashes,
          car: a.car,
          rain: a.rain,
          gpu: view?.gpu ?? false,
        },
      };
    },
  });

  if (disposed) {
    view?.dispose();
    mounted.dispose();
    return;
  }
  game = mounted;
  if (play?.audio.muted) {
    void game.context.audioContext?.suspend();
    game.setMuted(true);
  }

  restart = () => {
    replaying = true;
    try {
      game?.restart(ride.state.seed, true);
    } finally {
      replaying = false;
    }
  };
  title.ready(root.querySelector<HTMLButtonElement>("#btn-start")!);
  root.setAttribute("data-backend", game.activeBackend);

  const tuningSpecs = game
    .getTuningSpecs()
    .filter(
      (spec): spec is StageTuningParamSpec =>
        spec.type === "number" || spec.type === "boolean",
    );
  const stageBridge = createStageDirectEditBridge({
    recordingAudio: ui.recordingAudio,
    getObjects: () => game!.getProjectionObjects(),
    tuningSpecs,
    getTuning: () => game!.getTuning(),
    onLiveTuningPatch: (patch) => game!.setTuning(patch),
    onLiveObjectPatch: (objectId, patch, meta) =>
      game!.applyObjectPatch(objectId, patch, {
        ...(meta.documentRevision !== undefined ? { documentRevision: meta.documentRevision } : {}),
        ...(meta.operationId ? { operationId: meta.operationId } : {}),
        applyPolicy: meta.applyPolicy,
      }),
    onRestart: (seed, autoPlay) => {
      game!.restart(seed, autoPlay ?? true);
    },
    getStateSummary: () => game!.getStateSummary(),
    isReady: () => game!.isReady(),
    depthOrder: "lower-first",
  });
  disposeBridge = stageBridge.mountPreviewBridge();

  if (pendingPause) {
    stopLoop();
  } else if (pendingStartInstant) {
    pendingStartInstant = false;
    game.start();
  }

  if (play) {
    bindCanvas(game.renderer.domElement);
    const ready = () => {
      if (!play || play.disposed || !game || game.getFrameError()) return;
      if (!game.isReady()) {
        readyFrame = requestAnimationFrame(ready);
        return;
      }
      const el = canvas ?? game.renderer.domElement;
      play.notifyFirstFrame(el.clientWidth, el.clientHeight, el);
      play.notifyInputReady();
    };
    ready();
  }
}

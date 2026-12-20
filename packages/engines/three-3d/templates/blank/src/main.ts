import { mountOriginalThreeGame } from "@pressmake/three-runtime";
import { createVoxaPlayRuntime, type PlayDeclarations, type VoxaPlayClientRuntime } from "@pressmake/game-sdk/voxa-play";
import declarations from "./voxa-play.json";
import { createStageDirectEditBridge, type StageTuningParamSpec } from "@pressmake/game-sdk";
import config from "./config.json";

export const initialConfig = config;

const root = document.getElementById("three-root");
if (root) void boot(root);

async function boot(root: HTMLElement) {
  let actionCount = 0;
  let play: VoxaPlayClientRuntime | undefined;
  const game = await mountOriginalThreeGame({
    container: root,
    title: document.title,
    requestedBackend: "auto",
    selfManagedWorld: true,
    onBackendRecovered(backend) { root.setAttribute("data-backend", backend.activeBackend); },
    config,
    onStart() { play?.notifyStarted(); },
    onInit(_ctx) {
      // Add your own scene and camera here. Nothing is lit or styled for you.
    },
    // Replace this input example with the game's actions and observable state.
    touchActions: [{ id: "action", label: "Action", kind: "button", side: "right" }],
    onTouchAction(id, active) {
      if (active && id === "action") act();
    },
    onReset() { actionCount = 0; },
    getState() { return { metrics: { actionCount } }; },
  }).catch((error: unknown) => {
    root.setAttribute("role", "alert");
    root.textContent = error instanceof Error && error.message.startsWith("No supported 3D backend")
      ? "当前浏览器无法开启 WebGPU 或 WebGL 2。"
      : "3D 游戏启动失败。";
    throw error;
  });

  function act() {
    if (game.phase === "playing") game.context.setStatusText(String(++actionCount));
  }
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.code !== "Space" || event.repeat || event.defaultPrevented || game.phase !== "playing") return;
    if (event.target instanceof Element && event.target.closest("button, input, textarea, select, [contenteditable]")) return;
    event.preventDefault();
    act();
  };
  window.addEventListener("keydown", onKeyDown);

  // The mounted handle exposes the actual backend, including fallback.
  root.setAttribute("data-backend", game.activeBackend);
  const tuningSpecs = game
    .getTuningSpecs()
    .filter(
      (spec): spec is StageTuningParamSpec =>
        spec.type === "number" || spec.type === "boolean",
    );
  const stageBridge = createStageDirectEditBridge({
    getObjects: () => game.getProjectionObjects(),
    tuningSpecs,
    getTuning: () => game.getTuning(),
    onLiveTuningPatch: (patch) => game.setTuning(patch),
    onLiveObjectPatch: (objectId, patch, meta) =>
      game.applyObjectPatch(objectId, patch, {
        ...(meta.documentRevision !== undefined ? { documentRevision: meta.documentRevision } : {}),
        ...(meta.operationId ? { operationId: meta.operationId } : {}),
        applyPolicy: meta.applyPolicy,
      }),
    onRestart: (seed, autoPlay) => {
      game.restart(seed, autoPlay ?? true);
    },
    getStateSummary: () => game.getStateSummary(),
    isReady: () => game.isReady(),
    depthOrder: "lower-first",
  });
  const disposeBridge = stageBridge.mountPreviewBridge();
  const teardown = () => {
    window.removeEventListener("pagehide", onPageHide);
    window.removeEventListener("keydown", onKeyDown);
    disposeBridge();
    game.dispose();
  };
  const onPageHide = (event: PageTransitionEvent) => {
    if (event.persisted) return;
    if (play) play.dispose();
    else teardown();
  };
  window.addEventListener("pagehide", onPageHide);
  if (globalThis.location?.hash?.startsWith("#voxaPlay=")) {
    game.setMuted(true);
    play = createVoxaPlayRuntime({
      declarations: declarations as PlayDeclarations,
      canvas: () => game.renderer.domElement,
      audio: { hasAudio: true, initialMuted: true, onMuteChange: muted => game.setMuted(muted) },
      hooks: {
        onStart: mode => { if (mode === "instant") game.start(); },
        onPause: () => game.pause(),
        onResume: () => game.resume(),
        onReplay: () => { game.restart(); },
        onTeardown: teardown,
      },
    });
    const ready = () => {
      if (!play || play.disposed || game.getFrameError()) return;
      if (!game.isReady()) {
        requestAnimationFrame(ready);
        return;
      }
      const canvas = game.renderer.domElement;
      play.notifyFirstFrame(canvas.clientWidth, canvas.clientHeight, canvas);
      play.notifyInputReady();
    };
    requestAnimationFrame(ready);
  }
}

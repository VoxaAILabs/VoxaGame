import * as THREE from "three";
import { RoundedBoxGeometry } from "three/addons/geometries/RoundedBoxGeometry.js";
import { bindRoundInput } from "./round-input.js";
import { mountOriginalThreeGame } from "@pressmake/three-runtime";
import { createVoxaPlayRuntime, type PlayDeclarations, type VoxaPlayClientRuntime } from "@pressmake/game-sdk/voxa-play";
import declarations from "./voxa-play.json";
import { createStageDirectEditBridge, type StageTuningParamSpec } from "@pressmake/game-sdk";
import config from "./config.json";

export const initialConfig = config;

const root = document.getElementById("three-root");
if (root) void boot(root);

async function boot(root: HTMLElement) {
  // Replace this small stage and the four actions below with your own game.
  const token = new THREE.Mesh(
    new RoundedBoxGeometry(1.35, 1.35, 1.35, 3, 0.17),
    new THREE.MeshStandardMaterial({ color: 0x2861df, roughness: 0.35, emissive: 0x68deff }),
  );
  token.rotation.y = 0.58;
  const ground = new THREE.Mesh(
    new THREE.PlaneGeometry(120, 120),
    new THREE.MeshStandardMaterial({ color: 0xbccfe2 }),
  );
  const grid = new THREE.GridHelper(60, 40, 0x96afc6, 0x96afc6);
  const shadow = new THREE.Mesh(
    new THREE.CircleGeometry(0.94, 64),
    new THREE.MeshBasicMaterial({ color: 0x1e3e64, transparent: true, opacity: 0.2 }),
  );
  const ring = new THREE.Mesh(new THREE.RingGeometry(1.06, 1.12, 64), new THREE.MeshBasicMaterial({ color: 0x346be6 }));
  ground.rotation.x = shadow.rotation.x = ring.rotation.x = -Math.PI / 2;
  ground.position.y = -0.01;
  const disposeStage = () => {
    grid.dispose();
    for (const mesh of [ground, shadow, ring, token]) {
      mesh.geometry.dispose();
      mesh.material.dispose();
    }
  };

  let score = 0;
  let pulse = 0;
  let xLimit = 0;
  let controls: ReturnType<typeof bindRoundInput> | undefined;
  let play: VoxaPlayClientRuntime | undefined;
  let awaitingStart = false;
  const game = await mountOriginalThreeGame({
    container: root,
    title: document.title,
    requestedBackend: "auto",
    selfManagedWorld: true,
    starterAudio: true,
    startButtonLabel: "Start",
    restartButtonLabel: "Restart",
    controlsHintDesktop: "Move with arrows or WASD. Press Space to confirm.",
    controlsHintMobile: "Drag to move. Tap to confirm.",
    onBackendRecovered(backend) {
      controls?.clear();
      play?.attachCanvas(backend.canvas);
      root.setAttribute("data-backend", backend.activeBackend);
    },
    config,
    onInit(ctx) {
      const light = new THREE.PointLight(0xfff7ed, 120);
      light.position.set(-2.5, 6, 2);
      ctx.scene.background = new THREE.Color(0xc5d8e8);
      ctx.scene.fog = new THREE.Fog(0xc5d8e8, 13, 26);
      ctx.scene.add(new THREE.HemisphereLight(0xf6faff, 0x99aacc, 1.65), light, ground, grid, shadow, ring, token);
      ctx.setFocalObject(token);
    },
    onReset(ctx) {
      controls?.clear();
      score = pulse = 0;
      token.position.set(0, 0.72, 0);
      ctx.camera.position.set(0, 10.6, 10);
      ctx.camera.lookAt(0, 0.6, 0);
      ctx.camera.fov = 36;
      ctx.camera.updateProjectionMatrix();
      ctx.setStatusText("Score 0");
    },
    onStart() {
      if (awaitingStart) play?.notifyStarted();
      awaitingStart = false;
    },
    onFixedStep(_ctx, dt) {
      controls?.step(5 * dt);
      pulse = Math.max(0, pulse - dt * 3);
    },
    onFrame({ camera, reducedMotion }) {
      const zoom = Math.min(1, camera.aspect / 0.8);
      if (camera.zoom !== zoom) {
        camera.zoom = zoom;
        camera.updateProjectionMatrix();
      }
      // Keep the whole token in view at the near edge, including after rotation to portrait.
      const limit = Math.min(6, 3.8 * camera.aspect / zoom - 1);
      if (limit !== xLimit) {
        xLimit = limit;
        token.position.x = THREE.MathUtils.clamp(token.position.x, -limit, limit);
      }
      const { x, z } = token.position;
      shadow.position.set(x + 0.12, 0.01, z);
      ring.position.set(x, 0.02, z);
      ring.scale.setScalar(reducedMotion ? 1 : 1 + 0.55 * pulse);
      token.material.emissiveIntensity = pulse;
    },
    getState() {
      return {
        metrics: { score, playerX: token.position.x, playerZ: token.position.z, pulse },
        objects: [{ objectId: "player", kind: "player", label: "Token", object3d: token }],
      };
    },
  }).catch((error: unknown) => {
    disposeStage();
    root.setAttribute("role", "alert");
    root.textContent = error instanceof Error && error.message.startsWith("No supported 3D backend")
      ? "This browser cannot start WebGPU or WebGL 2."
      : "Unable to start the 3D game.";
    throw error;
  });

  const ctx = game.context;
  const menu = root.querySelector<HTMLElement>(".pm-orig-menu");
  menu?.style.setProperty("--pm-hud-cta-bg", "#0369a1");
  menu?.style.setProperty("--pm-hud-cta-bg-end", "#1d4ed8");
  menu?.style.setProperty("--pm-hud-ink-muted", "#e2e8f0");
  root.querySelector("#btn-mute")?.setAttribute("aria-label", "Mute");
  controls = bindRoundInput(root, {
    enabled: () => !play || play.inputOwner,
    playing: () => game.phase === "playing",
    start: () => game.start(),
    move(dx, dz, source) {
      if (source === "grab") ctx.triggerAudioEvent("pickup", { intensity: 0.35 });
      const unit = source === "keyboard" ? 1 : 9 / (ctx.camera.zoom * Math.max(1, root.clientHeight));
      token.position.x = THREE.MathUtils.clamp(token.position.x + dx * unit, -xLimit, xLimit);
      token.position.z = THREE.MathUtils.clamp(token.position.z + dz * unit, -3, 3);
    },
    confirm() {
      pulse = 1;
      ctx.setStatusText("Score " + ++score);
      ctx.pushEvent("score");
    },
    restart: () => game.restart(),
    syncMute(event) { void play?.audio.setMuted(game.isMuted(), event); },
  });

  // The mounted handle exposes the actual backend, including fallback.
  root.setAttribute("data-backend", game.activeBackend);
  const tuningSpecs = game
    .getTuningSpecs()
    .filter(
      (spec): spec is StageTuningParamSpec =>
        spec.type === "number" || spec.type === "boolean",
    );
  const stageBridge = createStageDirectEditBridge({
    ...(game.recordingAudio ? { recordingAudio: game.recordingAudio } : {}),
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
    controls?.dispose();
    disposeStage();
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
      audio: {
        hasAudio: true,
        initialMuted: true,
        onMuteChange: muted => game.setMuted(muted),
        async onUnlockInGesture() {
          const canPlay = () => !!play && !play.disposed && !play.paused
            && game.phase !== "paused" && !game.isMuted();
          if (!canPlay()) return false;
          let timeout: number | undefined;
          try {
            // Start on the gesture stack. The starter returns the context while
            // its resume is still pending, and browsers can defer it indefinitely.
            const audio = ctx.unlockAudio();
            if (!audio || audio.state === "closed") return false;
            if (audio.state !== "running") {
              const resumed = await Promise.race([
                audio.resume().then(() => true),
                new Promise<boolean>(resolve => { timeout = window.setTimeout(() => resolve(false), 1000); }),
              ]);
              if (!resumed) return false;
            }
            return canPlay() && audio.state === "running";
          } catch {
            return false;
          } finally {
            if (timeout !== undefined) window.clearTimeout(timeout);
          }
        },
      },
      hooks: {
        onStart: mode => {
          awaitingStart = mode === "title" && game.phase === "menu";
          if (mode === "instant") game.start();
          return { started: game.phase === "playing" };
        },
        onClearInputs: () => controls?.clear(),
        onPause: () => game.pause(),
        onResume: () => game.resume(),
        onReplay: () => { awaitingStart = false; game.restart(); },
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

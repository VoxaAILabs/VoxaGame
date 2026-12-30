import { solveTrack, Stabilizer, CameraMotion, type Director } from "./camera-motion";

import { clearDeck } from "./weather";
import { lacquer } from "./lacquer";
import { inlandWater } from "./spring";
import { Presentation } from "./presentation";
import { Run, route, course } from "./trail";

import { registerSceneProbe, unregisterSceneProbe, renderSceneFrame } from "@pressmake/three-runtime";
import * as T from "three/webgpu";
import { Spindrift, Sound } from "./effects";
import { compactCoast, softwareRasterizer } from "./compact";
import { lab } from "./coast";
import { CoastResources } from "./resources";
import { canUpgrade, precompile } from "./upgrade";
import { bindFacies, Drive, clamp, dt } from "./physics";
import { Ocean, clock } from "./sea";
import { createVoxaPlayRuntime, type PlayDeclarations } from "@pressmake/game-sdk/voxa-play";
import declarations from "./voxa-play.json";
import { createStageDirectEditBridge, type StageTuningParamSpec } from "@pressmake/game-sdk";
import config from "./config.json";
import { getCoveCopy, resolveInitialLocale, subscribeLocaleChange, type Locale } from "./locale";
export const initialConfig = config;
const root = document.querySelector("#three-root") as HTMLElement;
const params = new URLSearchParams(location.search);
const embedded = location.hash.startsWith("#voxaPlay=");
const V = T.Vector3;
async function boot() {
  const events = new AbortController();
  let locale = resolveInitialLocale();
  let copy = getCoveCopy(locale);
  const splash = document.createElement("div");
  splash.className = "splash";
  root.replaceChildren(splash);
  const localize = (next: Locale) => {
    locale = next;
    copy = getCoveCopy(locale);
    document.title = copy.docTitle;
    document.documentElement.lang = locale;
    root.setAttribute("aria-label", copy.docTitle);
    if (splash.isConnected) splash.textContent = copy.docTitle.toUpperCase() + "  /  " + copy.loading;
    else updateControls();
  };
  localize(locale);
  subscribeLocaleChange(localize, events.signal);
  let ready = false;
  const tuning = { ...config.values };
  const audio = new Sound();
  const bridge = createStageDirectEditBridge({
    recordingAudio: audio,
    getObjects: () => ready ? [{
      objectId: "truck", kind: "vehicle", label: "Cairn-76",
      worldPos: { x: d.car.p.x, y: d.car.p.y, z: d.car.p.z },
      tuningKeys: ["steeringResponse"],
    }] : [],
    tuningSpecs: config.specs as StageTuningParamSpec[],
    getTuning: () => ({ ...tuning }),
    onLiveTuningPatch(patch) {
      Object.assign(tuning, patch);
      telemetry = undefined;
      return { ...tuning };
    },
    onRestart: (s, auto) => reset(s, auto),
    getStateSummary: () => getSnapshot(),
    isReady: () => ready,
    clearInputs: () => keys.clear(),
    suspendAudio: () => { void audio.context?.suspend(); },
  });
  bridge.mountPreviewBridge();
  const applyConfigPatch = (patch: Record<string, unknown>) => bridge.applyTuningPatch(patch).tuning;
  const fallback = params.get("backend") === "webgl2";
  const device = fallback
    ? null
    : await (navigator as any).gpu?.requestAdapter({ powerPreference: "high-performance" }).catch(() => null);
  const capacity = device?.limits?.maxSampledTexturesPerShaderStage ?? 0;
  const renderer = new T.WebGPURenderer({
    requiredLimits: capacity >= 24 ? { maxSampledTexturesPerShaderStage: 24 } : {},
    powerPreference: "high-performance",
    antialias: true,
    forceWebGL: fallback || capacity < 24 || device?.info?.isFallbackAdapter === true,
  });
  await renderer.init();
  const backend = renderer.backend as typeof renderer.backend & {
    isWebGPUBackend?: boolean; device: GPUDevice; context: GPUCanvasContext;
  };
  const gpu = !!backend.isWebGPUBackend;
  renderer.shadowMap.type = T.PCFShadowMap;
  renderer.toneMapping = T.AgXToneMapping;
  renderer.toneMappingExposure = 1.06;
  const sources = await fetch("./assets/PROVENANCE.json").then(r => r.json());
  const assets = new Set<string>(sources.files.map((file: { path: string }) => file.path));
  const http = /^https?:$/.test(location.protocol);
  const loopback = /^(?:localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(location.hostname);
  const shared = embedded || (http && !loopback);
  const software = !gpu && softwareRasterizer(renderer);
  const override = params.get("compact");
  const hasCompact = assets.has("assets/drive-delta.u8z");
  // Decide once for Workbench so a pane resize cannot strand it on the compact coast.
  // Unbridged loopback (including visual review) still waits for the full scene.
  const desktopUpgrade = http && loopback && !embedded && params.get("pm_bridge") === "1" &&
    override === null && hasCompact && gpu && canUpgrade(renderer, backend.device);
  const compact = desktopUpgrade || (hasCompact &&
    (software || override === "1" || (override !== "0" && shared)));
  renderer.shadowMap.enabled = !compact;
  async function buildCoast(resources: CoastResources, lowDetail: boolean, profile?: Drive["profile"]) {
    const detail = lowDetail ? undefined : await lab(renderer, gpu, assets, resources, profile);
    const coast = detail ?? await compactCoast(resources);
    const { world, maps, terrainY, anchors } = coast;
    const trail = course(world, terrainY, maps, anchors);
    let ocean: Ocean | undefined, sprayFX: Spindrift | undefined;
    if (detail) {
      await resources.checkpoint();
      ocean = await Ocean.create(detail.pool, detail.sky, resources);
      resources.track(ocean.scene);
      resources.own(ocean.bottom);
      resources.own(ocean.mirror);
      if (ocean.cinema) resources.own(ocean.cinema);
      await resources.checkpoint();
      inlandWater(ocean, detail.bed, detail.sky, maps);
      lacquer(ocean, world, detail.sky);
      sprayFX = new Spindrift(ocean, detail.pool, detail.sky, maps);
    }
    return { ...coast, resources, trail, detail, pool: detail?.pool, ocean, sprayFX };
  }
  let active = await buildCoast(new CoastResources(false), compact);
  bindFacies(active.facies);
  let pending: CoastResources | undefined;
  let race = new Run();

  const camera = new T.PerspectiveCamera(48, 1, 0.16, 5400);
  camera.layers.enable(1);
  const canvas = renderer.domElement as HTMLCanvasElement;
  function registerProbe() {
    const { world, key, detail } = active;
    return registerSceneProbe({
      renderer,
      scene: world,
      camera,
      sunLight: key,
      look: "standard-pbr",
      getHeroObject: () => world.getObjectByName("Chassis"),
      getLighting: () => ({
        backend: gpu ? "webgpu" : "webgl2",
        iblSource: world.environment?.name || "none",
        bloomEnabled: false,
        shadowMapSize: detail ? key.shadow.mapSize.x : 0,
      }),
    });
  }
  let probe = registerProbe();
  root.replaceChildren(canvas);
  root.dataset.backend = gpu ? "webgpu" : "webgl2";
  const hud = document.createElement("section");
  root.append(hud);
  hud.innerHTML = [
    '<button id="badge"><strong id="title"></strong> <span id="trail-name"></span> ⓘ</button>',
    '<div id="dial"></div>',
    '<div id="actions">',
    '<button id="go" data-voxa-start data-pressmake-start></button>',
    '<button id="demo"></button><button id="stone"></button><button id="view"></button>',
    '<button id="restart"></button><button id="sound"></button><button id="range"></button>',
    '<button id="winch" data-key="KeyQ"></button><button id="trial"></button>',
    '</div><div id="hint"></div>',
    '<div id="mobile">',
    '<button id="left" data-key="KeyA">◀</button><button id="right" data-key="KeyD">▶</button><i></i>',
    '<button id="reverse" data-key="KeyS"></button><button id="brake" data-key="Space"></button>',
    '<button id="drive" data-pm-action="drive" data-pm-control="drive" data-voxa-action="drive" data-key="KeyW"></button>',
    '</div>',
  ].join("");
  hud.insertAdjacentHTML(
    "beforeend",
    `<div id="run"></div><svg id="map" viewBox="-95 -95 190 190"><polyline fill="none" stroke="#f5f3dc" stroke-width="3.6" stroke-linejoin="round" points="${route.map((p) => p.join(",")).join(" ")}"/><circle id="gate" r="10" fill="#ff8335"/><path id="dot" fill="#fff" stroke="#142120" stroke-width="2" d="M0 -17L10 10L0 6L-10 10Z"/></svg>`,
  );
  const id = (s: string) => document.getElementById(s)!;
  const credits = document.createElement("dialog");
  credits.innerHTML = '<h2 id="credits-title"></h2><p></p><form method="dialog"><button id="close-credits"></button></form>';
  const dem = sources.Westfjords;
  credits.querySelector("p")!.textContent = [
    "Poly Haven · CC0 1.0 · " + sources.terms, dem.notice, dem.disclaimer, dem.redistribution, dem.terms,
  ].filter(Boolean).join("\n\n");
  root.append(credits);
  id("badge").onclick = () => {
    keys.clear();
    credits.showModal();
  };
  function updateControls() {
    setLabel("title", copy.docTitle.toUpperCase());
    setLabel("trail-name", copy.trail);
    setLabel("go", copy.start);
    setLabel("stone", copy.drop);
    setLabel("view", copy.camera);
    setLabel("restart", copy.reset);
    setLabel("sound", muted ? copy.soundOff : copy.soundOn);
    setLabel("winch", copy.winch);
    setLabel("hint", copy.hint);
    setLabel("reverse", copy.reverse);
    setLabel("brake", copy.stop);
    setLabel("drive", copy.drive);
    setLabel("more", hud.classList.contains("open") ? copy.close : copy.controls);
    setLabel("credits-title", copy.docTitle + " · " + copy.credits);
    setLabel("close-credits", copy.close);
    id("badge").setAttribute("aria-label", copy.credits);
    id("left").setAttribute("aria-label", copy.left);
    id("right").setAttribute("aria-label", copy.right);
  }
  function setLabel(name: string, value: string) {
    const el = id(name);
    if (el.textContent !== value) el.textContent = value;
  }
  const keys = new Set<string>(),
    spray: T.Vector3[] = [];
  let playing = false,
    tick = 0,
    seed = Number(params.get("seed") ?? 42),
    d = new Drive(active.terrainY, active.hull, active.profile),
    demo = false,
    time = 0,
    mode = 0,
    angle = 0.43,
    tilt = 0.27,
    zoom = root.clientWidth < root.clientHeight ? 9.84 : 7.86,
    paused = false,
    disposed = false,
    manual = false,
    muted = embedded;
  let pan = new V(),
    accum = 0,
    last = performance.now(),
    aim = new V(),
    snap = true;
  const motion = new CameraMotion();
  let drag: number | undefined,
    released = Infinity,
    orbitInput = false,
    rigChanged = false,
    safety = false;
  const orbitEye = new V(),
    orbitAim = new V();
  const visuals = new Presentation(d);
  const boomSpeed = new V(),
    goal = new V(),
    previousBoom = new V();
  const boom = new V(),
    gaze = new V(),
    check = new V();
  function rebase() {
    telemetry = undefined;
    visuals.reset(d);
    motion.reset();
    drag = undefined;
    released = Infinity;
    orbitInput = rigChanged = safety = false;
    accum = 0;
    snap = true;
  }
  let play: ReturnType<typeof createVoxaPlayRuntime> | undefined;
  const gyro = new Stabilizer();
  let density = compact && software ? 0.5 : params.get("dpr") === "2" ? 2 : 1;
  function resize() {
    const w = root.clientWidth,
      h = root.clientHeight;
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setPixelRatio(density);
    renderer.setSize(w, h);
    active.ocean?.resize(w * density, h * density);
  }
  resize();
  const on = (target: EventTarget, type: string, fn: (e: any) => void) =>
    target.addEventListener(type, fn, { signal: events.signal });
  on(window, "resize", resize);
  function start() {
    if (!playing) {
      last = performance.now();
      playing = true;
      if (!muted) audio.mute(false);
      id("go").hidden = true;
      hud.classList.add("drive");
      play?.notifyStarted();
    }
  }
  function reset(next = seed, auto = true) {
    active.ocean?.cinema?.dof();
    seed = next;
    tick = time = accum = 0;
    last = performance.now();
    demo = false;
    keys.clear();
    playing = false;
    id("go").hidden = false;
    hud.classList.remove("drive");
    d = new Drive(active.terrainY, active.hull, active.profile);
    rebase();
    race = new Run();
    active.trail.reset();
    active.pool?.reset();
    snap = true;
    pan.setScalar(0);
    angle = 0.43;
    tilt = 0.27;
    zoom = camera.aspect < 1 ? 9.84 : 7.86;

    mode = 0;
    spray.length = 0;
    active.sprayFX?.reset();

    audio.reset();
    if (auto) start();
  }
  function run() {
    if (demo) {
      demo = false;
      race.active = false;
      return;
    }
    reset();
    demo = true;
    race = new Run(true);
    d = new Drive(active.terrainY, active.hull, active.profile, 52, -59, Math.PI);
    rebase();
  }
  function drop() {
    start();
    const side = new V(2.56, 0, -0.1).applyQuaternion(d.car.q).add(d.car.p);
    d.drop(side.x, side.z);
  }
  function changeRig(next: number) {
    if (next === mode) return;
    const home = mode === 3 && next === 0;
    const roof = mode === 2 || next === 2;
    motion.start(home ? 1.98 : roof ? 1.54 : next === 3 ? 0.78 : 0.86, home || (next === 3 && !roof), roof);
    mode = next;
    telemetry = undefined;
    rigChanged = true;
    if (next !== 3) {
      drag = undefined;
      orbitInput = false;
      released = Infinity;
    }
  }
  function toggle() {
    changeRig(mode === 3 ? 0 : (mode + 1) % 3);
  }
  function enterOrbit() {
    if (mode !== 3) {
      const off = motion.offset;
      // Begin beside the current bearing, irrespective of road heading.
      angle = Math.atan2(off.x, off.z);
      tilt = 0.245;
      zoom = camera.aspect < 1 ? 9.84 : 7.86;
      pan.setScalar(0);
      changeRig(3);
    }
    orbitInput = true;
    released = drag === undefined ? time : Infinity;
  }
  function releaseOrbit(e: PointerEvent) {
    if (e.pointerId !== drag) return;
    drag = undefined;
    released = time;
  }
  function mute(m: boolean) {
    muted = m;
    audio.mute(m);
    id("sound").textContent = m ? copy.soundOff : copy.soundOn;
  }
  const menu = document.createElement("button");
  menu.id = "more";
  hud.append(menu);
  menu.onclick = () => {
    hud.classList.toggle("open");
    menu.textContent = hud.classList.contains("open") ? copy.close : copy.controls;
  };
  for (const b of document.querySelectorAll("#actions button"))
    on(b, "click", () => {
      hud.classList.remove("open");
      menu.textContent = copy.controls;
    });
  function takeOver() {
    if (demo) {
      demo = false;
      race.active = false;
    }
  }
  function trial() {
    if (race.finish || !race.active || race.demo) reset();
    else race.active = false;
  }
  id("trial").onclick = trial;
  id("range").onclick = () => {
    start();
    takeOver();
    d.low = !d.low;
  };
  id("go").onclick = start;
  id("demo").onclick = run;
  id("stone").onclick = drop;
  id("view").onclick = toggle;
  id("restart").onclick = () => reset();
  updateControls();
  id("sound").onclick = () => mute(!muted);
  on(window, "keydown", (e) => {
    if (credits.open) return;
    if (e.code === "Space" || e.code.startsWith("Arrow")) e.preventDefault();
    if (e.repeat) return;
    keys.add(e.code);
    if (e.code === "KeyF") {
      start();
      takeOver();
      d.recover();
    }
    if (e.code === "KeyM") mute(!muted);
    if (e.code === "KeyL") {
      start();
      takeOver();
      d.low = !d.low;
    }
    if (e.code === "KeyT") trial();
    if (e.code === "KeyQ") {
      start();
      takeOver();
    }
    if (e.code === "KeyP") run();
    if (e.code === "KeyG") drop();
    if (e.code === "KeyC") toggle();
    if (e.code === "KeyR") reset();
    if (e.code === "KeyH") hud.hidden = !hud.hidden;
    if (["Space", "KeyW", "KeyS", "KeyD", "KeyA"].includes(e.code) || e.code.startsWith("Arrow")) {
      start();
      takeOver();
    }
  });
  on(window, "keyup", (e) => keys.delete(e.code));
  on(window, "blur", () => keys.clear());
  for (const b of document.querySelectorAll<HTMLElement>("[data-key]")) {
    on(b, "pointerdown", (e) => {
      start();
      takeOver();
      b.setPointerCapture(e.pointerId);
      keys.add(b.dataset.key!);
    });
    on(b, "lostpointercapture", () => keys.delete(b.dataset.key!));
    on(b, "pointerup", () => keys.delete(b.dataset.key!));
  }
  on(canvas, "pointerdown", (e) => {
    start();
    drag = e.pointerId;
    canvas.setPointerCapture(e.pointerId);
  });
  for (const name of ["pointerup", "pointercancel", "lostpointercapture"]) on(canvas, name, releaseOrbit);
  on(window, "blur", () => {
    drag = undefined;
    released = time;
  });
  on(canvas, "pointermove", (e) => {
    if (drag !== e.pointerId || !canvas.hasPointerCapture(e.pointerId)) return;
    enterOrbit();
    if (e.shiftKey || e.buttons === 2) {
      pan.addScaledVector(new V(1, 0, 0).applyAxisAngle(new V(0, 1, 0), angle), -e.movementX * zoom * 0.0017);
      pan.addScaledVector(new V(0, 0, 1).applyAxisAngle(new V(0, 1, 0), angle), -e.movementY * zoom * 0.0017);
      return;
    }
    angle -= e.movementX * 0.006;
    tilt = clamp(tilt + e.movementY * 0.005, -0.05, 1.38);
  });
  on(canvas, "contextmenu", (e) => e.preventDefault());
  on(canvas, "wheel", (e) => {
    enterOrbit();
    zoom = clamp(zoom * Math.exp(0.001 * e.deltaY), 1, 16);
  });
  function step() {
    const down = (a: string, b: string) => Number(keys.has(a) || keys.has(b));
    let t = down("KeyW", "ArrowUp") - down("KeyS", "ArrowDown"),
      s = down("KeyA", "ArrowLeft") - down("KeyD", "ArrowRight"),
      b = keys.has("Space");
    if (demo) {
      const heading = new V(0, 0, -1).applyQuaternion(d.car.q);
      t = tick < 1480 ? 1 : 0;
      b = !t;
      d.low = d.car.p.z > -38;
      s = clamp((52 - d.car.p.x) * 0.095 - heading.x * 1.7, -1, 1);
      if (tick > 1600) takeOver();
    }
    active.trail.step(d, keys.has("KeyQ") || (demo && tick > 592 && tick < 747));
    visuals.before(d);
    d.step(t, s, b, demo ? 1 : tuning.steeringResponse);
    visuals.after(d);
    if (race.update(d)) audio.split();

    tick++;
    // Publish on solver boundaries, even when a render catches up by
    // several substeps. Never relabel an interpolated frame as a fixed tick.
    if (tick % 8 === 0) telemetry = captureSnapshot();
    if (Math.abs(d.car.p.x) > 70 || Math.abs(d.car.p.z) > 90 || d.car.p.y < -2.15 || d.car.p.y > 60) reset();
  }
  function frame(delta: number) {
    if (disposed) return;
    const { world, terrainY, pose, waymarks, trail, sprayFX, pool, ocean, detail } = active;
    time += delta;
    if (playing) {
      accum += delta;
      while (accum + 1e-10 >= dt) {
        accum = Math.max(0, accum - dt);
        step();
      }
    }
    const view = visuals.render(accum);
    clock.value = time;
    // The particle integrator uses the same render-space source as the bow wave.
    sprayFX?.tick(view, spray, playing ? delta : 0);
    pool?.update(delta, view, spray);
    pose(view, time);
    trail.pose(view, time);
    waymarks.visible = race.active && !race.finish;
    audio.update(view, time);
    const car = view.car,
      pos = car.p;
    if (
      mode === 3 &&
      orbitInput &&
      drag === undefined &&
      time - released >= 0.24 &&
      (Math.abs(view.speed) > 0.65 ||
        keys.has("KeyW") ||
        keys.has("KeyS") ||
        keys.has("ArrowUp") ||
        keys.has("ArrowDown"))
    ) {
      changeRig(0);
    }
    const local = (x: number, y: number, z: number) => new V(x, y, z).applyQuaternion(car.q).add(pos);
    let eye = local(1.21, 2.95, 7.63),
      target = local(0, 0.22, -1.95),
      fov = 46;
    if (mode === 1) {
      eye = local(-1.41, 0.87, 5.85);
      target = local(0.136, 0.192, -3.31);
      fov = 49;
    }
    if (mode === 2) {
      eye = local(0.105, 1.088, -1.081);
      target = local(-0.034, -0.482, -11.9);
      fov = 64;
    }
    if (mode === 3) {
      eye = pos
        .clone()
        .add(
          new V(
            Math.sin(angle) * Math.cos(tilt),
            Math.sin(tilt),
            Math.cos(angle) * Math.cos(tilt),
          ).multiplyScalar(zoom),
        );
      eye.add(pan);
      target = pos.clone().add(pan);
      fov = 52;
    }
    const portrait = camera.aspect < 1;
    if (portrait) {
      fov = 82;
      if (mode === 0) {
        eye = local(0.54, 3.21, 8.6);
        target = local(0, 0.27, -0.37);
      }
    }
    const renderDt = Math.min(delta, 1 / 30);
    if (!mode && !tuning.reducedMotion) fov += clamp(Math.abs(view.speed) / 18) * 3;
    if (!mode && view.tilt < 1.02) {
      // Roll is a suspension cue, not an instruction to swing the whole boom.
      const forward = goal.set(0, 0, -1).applyQuaternion(view.car.q);
      const climb = forward.y;
      forward.setY(0).normalize();
      const setback = portrait ? 8.6 : 7.63,
        side = portrait ? 0.54 : 1.21;
      eye
        .set(
          -setback * forward.x - forward.z * side,
          (portrait ? 3.36 : 3.08) - 2.95 * climb,
          -setback * forward.z + forward.x * side,
        )
        .add(pos);
      target
        .set(0, portrait ? 0.27 : 0.22, portrait ? -0.37 : -1.95)
        .applyQuaternion(view.car.q)
        .add(pos);
      // Keep the spare and rear contact patches in view over steep crests.
      const ascent = 0.5 * (climb + Math.hypot(climb, 0.035));
      target.y -= (portrait ? 0.8 : 3.94) * ascent + (portrait ? 0 : 0.135);
    }
    const recovering = view.tilt > 1.02 || !!view.recovery;
    if (recovering !== safety) {
      safety = recovering;
      motion.start(1.12, mode !== 2, mode === 2);
      rigChanged = true;
    }
    if (recovering) {
      eye = pos.clone().add(new V(5, 3.8, 4));
      target = pos.clone();
    }
    // Transport with the interpolated centre exactly. Dampen only the angular
    // response, in relative coordinates, never delay a second copy of translation.
    const hard = tuning.reducedMotion || snap || rigChanged || mode === 2;
    if (mode === 0 || mode === 1) {
      const length = mode === 1 ? 6.09 : portrait ? 9.196 : 8.31;
      eye.sub(pos).normalize();
      target.sub(pos);
      goal.copy(eye).multiplyScalar(length);
      if (hard) {
        boom.copy(goal);
        boomSpeed.setScalar(0);
      } else if (renderDt > 0) {
        // Bound changes in tangential velocity as well as radial separation.
        // Smooth a world-space offset, never a delayed world-space eye.
        const angular = Math.abs(view.car.w.y);
        const budget = 2.21 + clamp((angular - 0.148) * 4.2) * 4.16;
        previousBoom.copy(boom);
        goal.sub(boom);
        const speedLimit = Math.sqrt(1.6 * budget * goal.length());
        goal.multiplyScalar(6.2).clampLength(0, speedLimit).sub(boomSpeed);
        goal.multiplyScalar(1 - Math.exp(-17.8 * renderDt));
        goal.clampLength(0, budget * renderDt);
        boomSpeed.add(goal);
        boom.addScaledVector(boomSpeed, renderDt).setLength(length);
        boomSpeed.subVectors(boom, previousBoom).divideScalar(renderDt);
      }
      gaze.lerp(target, hard ? 1 : 1 - Math.exp(-12.5 * renderDt));
      aim.copy(pos).add(gaze);
      eye.copy(pos).add(boom);
      // Lift the boom on a sphere instead of shortening it in discrete 1/24 steps.
      let rise = 0;
      for (let i = 5; i <= 24; i++) {
        const t = i / 24;
        check.lerpVectors(pos, eye, t);
        rise = Math.max(rise, (Math.max(0.16, terrainY(check.x, check.z) + 0.24) - check.y) / t);
      }
      if (rise > 0) {
        const y = Math.min(length * 0.98, eye.y - pos.y + rise);
        eye
          .sub(pos)
          .setY(0)
          .setLength(Math.sqrt(length * length - y * y))
          .setY(y)
          .add(pos);
      }
      camera.position.copy(eye);
    } else {
      eye.y = Math.max(mode === 3 ? 0.24 : 0.155, terrainY(eye.x, eye.z) + 0.17, eye.y);
      orbitEye.lerp(eye.sub(pos), hard ? 1 : 1 - Math.exp(-10 * renderDt));
      orbitAim.lerp(target.sub(pos), hard ? 1 : 1 - Math.exp(-12.5 * renderDt));
      camera.position.copy(pos).add(orbitEye);
      aim.copy(pos).add(orbitAim);
    }
    camera.fov = fov;
    camera.lookAt(aim);
    if (snap) motion.reset();
    motion.apply(camera, pos, delta);
    if (ocean?.cinema) ocean.cinema.filmVisible = hud.hidden;
    gyro.apply(camera, delta, snap, pos, car.q.toArray(), car.v, view.speed, time, mode === 2);
    rigChanged = false;
    camera.updateProjectionMatrix();
    detail?.focus(camera);
    sprayFX?.pose(camera);
    snap = false;
    // Initialize both transparent pipelines on their actual render targets.
    // The empty buffers still have zero area on this first frame.
    if (!ready && sprayFX) {
      for (const part of [sprayFX.drops, sprayFX.clouds]) {
        part.visible = true;
        part.count = 0;
      }
    }
    // Upload every tile and material once before handing over control. Newly visible
    // terrain no longer triggers first-use uploads on the first camera cut.
    if (!ocean) {
      void renderSceneFrame(probe, () => renderer.render(world, camera));
    } else if (!ready) {
      const warm: T.Object3D[] = [];
      // First use of the winch otherwise compiles wire, steel and shadow
      // variants in the middle of the approach. Submit hidden objects outside
      // the clip volume, on both real targets, then restore the authored pose.
      const latent: [T.Mesh, T.Vector3][] = [];
      world.traverse((o) => {
        if (o instanceof T.Mesh && !o.visible) {
          latent.push([o, o.position.clone()]);
          o.visible = true;
          o.position.set(0, -9000, 0);
        }
        if (o instanceof T.Mesh && o.frustumCulled) {
          warm.push(o);
          o.frustumCulled = false;
        }
      });
      void renderSceneFrame(probe, () => ocean.draw(renderer, world, camera));
      for (const o of warm) o.frustumCulled = true;
      for (const [o, where] of latent) {
        o.visible = false;
        o.position.copy(where);
      }
    } else void renderSceneFrame(probe, () => ocean.draw(renderer, world, camera));
    setLabel(
      "dial",
      (d.low ? "4L" : "4H") +
        "  " +
        (d.speed < -0.4 ? "R" : d.gear) +
        "    " +
        Math.abs(d.speed * 3.6)
          .toFixed(0)
          .padStart(2, "0") +
        " km/h    " +
        Math.round(d.depth * 100) +
        " cm\n" + copy.pitch + " " +
        Math.round(d.pitch * 57.296) +
        "°    " + copy.roll + " " +
        Math.round(d.roll * 57.296) +
        "°",
    );
    setLabel("run", race.label(view, copy));
    id("gate").setAttribute("cx", String(race.next[0]));
    id("gate").setAttribute("cy", String(race.next[1]));
    const f = new V(0, 0, -1).applyQuaternion(car.q);
    id("dot").setAttribute(
      "transform",
      `translate(${pos.x} ${pos.z}) rotate(${Math.atan2(f.x, -f.z) * 57.296})`,
    );
    id("map").style.display = race.active && !demo ? "" : "none";
    setLabel("trial", race.finish ? copy.retry : race.active ? copy.free : copy.trial);
    setLabel("range", d.low ? "4H" : "4L");
    setLabel("demo", demo ? copy.stopDemo : copy.demo);
  }
  const captureSnapshot = () => ({
    schemaVersion: 1,
    phase: playing ? "playing" : "menu",
    tick: Math.floor(tick / 2),
    elapsedSec: tick / 120,
    sceneId: params.get("scene") || "main",
    seed,
    objects: [],
    recentEvents: [],
    metrics: {
      rendererBackend: root.dataset.backend,
      steering: d.steering,
      ...tuning,
      low: d.low,
      gear: d.gear,
      depth: d.depth,
      gates: race.splits.length,
      winch: d.tension,
      playerX: d.car.p.x,
      playerZ: d.car.p.z,
      speed: d.speed,
      driving: d.speed > 1.4,
      braking: d.brake,
      rock: !!d.stone,
      camera: mode,
      audioMuted: muted,
      audioUnlocked: audio.context?.state === "running",
      audioContextState: audio.context?.state ?? "suspended",
      audioCueCount: audio.cues,
      audioOutputPeak: audio.peak,
      audioPeakDelta: audio.delta,
    },
  });
  // Host telemetry is a 15 Hz stream of complete 120 Hz solver states.
  // Preserve the original timebase (ticks at 60 Hz). Immediate consumers,
  // including offline shooting and interactive camera controls, can read
  // the live state without waiting for the next telemetry interval.
  let telemetry: ReturnType<typeof captureSnapshot> | undefined;
  function getSnapshot() {
    if (!playing || !telemetry) return captureSnapshot();
    return { ...telemetry, metrics: { ...telemetry.metrics }, objects: [], recentEvents: [] };
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    events.abort();
    bridge.dispose();
    unregisterSceneProbe(probe);
    pending?.dispose();
    active.resources.dispose();
    clearDeck();
    bindFacies(undefined);
    audio.close();
    renderer.dispose();
    if (desktopUpgrade) {
      // Three r180 clears its caches but leaves the device it created alive.
      const lost = renderer.onDeviceLost;
      renderer.onDeviceLost = info => {
        if (info.reason !== "destroyed") lost.call(renderer, info);
      };
      backend.context.unconfigure();
      backend.device.destroy();
    }
    root.replaceChildren();
    Reflect.deleteProperty(window, "cove");
    Reflect.deleteProperty(window, "__PRESSMAKE__");
  }
  on(window, "pagehide", (e) => {
    if (!e.persisted) {
      if (play) play.dispose();
      else dispose();
    }
  });
  if (embedded)
    play = createVoxaPlayRuntime({
      declarations: declarations as PlayDeclarations,
      canvas: () => canvas,
      audio: { hasAudio: true, initialMuted: true, onMuteChange: mute },
      hooks: {
        onStart: (m) => {
          if (m === "instant") start();
        },
        onPause: () => {
          paused = true;
        },
        onResume: () => {
          last = performance.now();
          paused = false;
        },
        onReplay: () => reset(),
        onTeardown: dispose,
      },
    });
  if (!muted) audio.prepare();
  frame(0);
  // The first submission warms the materials and shadow resources. Do not
  // advance player time by the amount spent compiling the initial frame.
  if (gpu) await backend.device.queue.onSubmittedWorkDone();
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  if (disposed) return;
  last = performance.now();
  Object.assign(window, {
    __PRESSMAKE__: {
      schemaVersion: 1,
      getSnapshot,
      getLiveSnapshot: captureSnapshot,
      applyConfigPatch,
      getTuning: () => ({ ...tuning }),
      setConfig: (next: Record<string, unknown>) =>
        applyConfigPatch(next.values && typeof next.values === "object" ? next.values as Record<string, unknown> : next),
      start,
      reset: (s: number) => reset(s, false),
      restart: (s: number, a = true) => {
        reset(s, a);
        return getSnapshot();
      },
      isReady: () => ready,
      getGpuCapabilityProbe: () => ({
        requestedBackend: params.get("backend") === "webgl2" ? "webgl2" : "auto",
        activeBackend: gpu ? "webgpu" : "webgl2",
      }),
    },
    cove: {
      film: Object.freeze({
        solveTrack,
        dof: (focusM = 1, aperture = 0) => {
          if (!active.ocean?.cinema && aperture) throw Error("Film optics require WebGPU");
          active.ocean?.cinema?.dof(focusM, aperture);
        },
        read: () => gyro.sample(camera),
        // Smooth swept clearance query for authoring a path before shooting.
        // Probe the neighbourhood of the optical centre, including near plane.
        clearance: (x: number, z: number, margin = 0.4) => {
          let sum = 0;
          for (const dx of [-0.38, 0, 0.38])
            for (const dz of [-0.38, 0, 0.38]) sum += Math.exp(7 * Math.max(0, active.terrainY(x + dx, z + dz)));
          return margin + Math.log(sum) / 7;
        },
        direct: (fn?: Director, omega?: number, snap?: boolean) => {
          if (!fn) active.ocean?.cinema?.dof();
          gyro.set(fn, omega, snap);
        },
        scale: (factor: 1 | 2) => {
          if (factor !== 1 && factor !== 2) throw Error("Expected 1x or 2x");
          density = factor;
          resize();
        },
      }),
      get visual() {
        return visuals.view;
      },
      get alpha() {
        return visuals.alpha;
      },
      get drive() {
        return d;
      },
      get race() {
        return race;
      },
      get trail() { return active.trail; },
      position: (x: number, z: number, yaw: number) => {
        reset();
        d = new Drive(active.terrainY, active.hull, active.profile, x, z, yaw);
        rebase();
      },
      renderer,
      get pool() { return active.pool; },
      get world() { return active.world; },
      get sprayFX() { return active.sprayFX; },
      audio,
      get ocean() { return active.ocean; },
      camera,
      get terrainY() { return active.terrainY; },
      frame,
      step,
      run,
      reset,
      dispose,
      setManual: (m: boolean) => (manual = m),
      // Same orbit transform as the pointer controls for inspecting materials up close.
      orbit: (azimuth: number, elevation: number, radius: number, x = 0, y = 0, z = 0) => {
        mode = 3;
        orbitInput = false;
        angle = azimuth;
        tilt = elevation;
        zoom = radius;
        pan.set(x, y, z);
        snap = true;
      },
    },
  });
  ready = true;
  play?.notifyFirstFrame(canvas.clientWidth, canvas.clientHeight, canvas);
  play?.notifyInputReady();
  async function upgrade() {
    if (disposed || (!desktopUpgrade && !canUpgrade(renderer))) return;
    const resources = new CoastResources(true);
    pending = resources;
    try {
      const next = await buildCoast(resources, false, active.profile);
      resources.signal.throwIfAborted();
      const { detail, ocean } = next;
      if (!detail || !ocean) throw Error("Incomplete coast");
      ocean.resize(root.clientWidth * density, root.clientHeight * density);
      detail.pose(visuals.view);
      detail.focus(camera);
      await precompile(renderer, camera, detail, ocean, resources, visuals.view);
      resources.signal.throwIfAborted();

      // Commit between frames. The solver, interpolator, inputs and camera stay live.
      ocean.resize(root.clientWidth * density, root.clientHeight * density);
      const previous = active;
      next.trail.inheritTracks(previous.trail);
      next.waymarks.visible = race.active && !race.finish;
      next.pose(visuals.view, time);
      next.trail.pose(visuals.view, time);
      detail.focus(camera);
      active = next;
      bindFacies(active.facies);
      // The baked contact profile and its cage already match the full chassis.
      for (const body of [d, visuals.previous, visuals.current, visuals.view]) {
        body.terrainY = active.terrainY;
        body.hull = active.hull;
      }
      renderer.shadowMap.enabled = true;
      unregisterSceneProbe(probe);
      probe = registerProbe();
      previous.resources.dispose();
    } catch {
      // Detail is optional. Cancel sibling loads and keep the compact coast playable.
      if (!disposed && active.resources !== resources) {
        resources.dispose();
        clearDeck();
      }
    } finally {
      pending = undefined;
    }
  }
  if (desktopUpgrade || (shared && compact && override !== "1" && gpu)) {
    const timer = window.setTimeout(() => void upgrade(), 1500);
    events.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
  }
  function loop(now: number) {
    if (disposed) return;
    if (!paused && !manual && !credits.open) frame(clamp((now - last) / 1000, 0, 0.1));
    last = now;
    requestAnimationFrame(loop);
  }
  requestAnimationFrame(loop);
}
boot().catch((err) => {
  root.textContent = String(err);
  console.error(err);
  throw err;
});

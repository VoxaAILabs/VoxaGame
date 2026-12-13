/**
 * Runespire Vale (圣符峡谷) — Main 3D Renderer Host (`IRendererHost`)
 *
 * Orchestrates the complete Dark-Epic Chiaroscuro 3D presentation layer:
 * - WebGL2 renderer with automatic SwiftShader / software-renderer safe degradation
 * - Fixed-step render interpolation (`createFixedStepPresentation` + `alpha`) for 120Hz smoothness
 * - 45°-52° oblique tactical MOBA camera with spring follow, movement/aim look-ahead,
 *   zoom, and minimap pan preview + smooth return
 * - Synchronized 15 Western procedural SkinnedMesh heroes, minions, neutrals, Elder Wyrm Boss,
 *   wards, river runes, arena world, 3D ground skill indicators, 160-cap VFX pool,
 *   world-space HP/CC/damage overlay, and zero-file epic WebAudio synth
 */

import * as THREE from "three";
import {
  createFixedStepPresentation,
  lerpPresentationAngle,
  lerpPresentationValue,
  type FixedStepPresentation,
} from "@pressmake/game-sdk";
import { HEROES } from "../data/heroes.ts";
import { createRunespireAudioSynth, type RunespireAudioSynth, type RunespireAudioTelemetry } from "../audio/synth.ts";
import type {
  ActiveAimPreview,
  HeroEntity,
  IRendererHost,
  MapTopology,
  MinionEntity,
  NeutralEntity,
  RenderSnapshot,
  RunespireTheme,
  ScreenPoint,
  TeamId,
  UnitEntity,
  Vec2,
} from "../types.ts";
import { createArenaWorld, type ArenaWorldHandle } from "./arena-world.ts";
import { createHeroModelLibrary, type HeroModelLibrary } from "./hero-models.ts";
import { createIndicatorsVfx, type IndicatorsVfxHandle } from "./indicators-vfx.ts";
import type { InstantiatedRig } from "./procedural-rig.ts";
import {
  updateBeastRigAnimation,
  updateHumanoidRigAnimation,
  type RigAnimContext,
} from "./rig-animator.ts";
import { createRunespireTextures, type RunespireTextureBundle } from "./textures.ts";
import { createWorldOverlay, type WorldOverlayHandle } from "./world-overlay.ts";

export interface RunespireRendererOptions {
  readonly audioSynth?: RunespireAudioSynth;
  readonly cameraDistance?: number;
  readonly cameraPitchDeg?: number;
}

interface PoseState {
  x: number;
  y: number;
  z: number;
  yaw: number;
}

interface UnitActorRecord {
  readonly id: number;
  readonly kind: UnitEntity["kind"];
  readonly isBoss: boolean;
  readonly rig: InstantiatedRig;
  readonly animCtx: RigAnimContext;
  readonly presentation: FixedStepPresentation<PoseState>;
  lastSeenFrame: number;
}

const FIXED_SIM_DT = 1 / 30;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function detectSoftwareWebGL(gl: WebGLRenderingContext | WebGL2RenderingContext): boolean {
  try {
    const ext = gl.getExtension("WEBGL_debug_renderer_info");
    const rendererStr = ext
      ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) ?? "")
      : String(gl.getParameter(gl.RENDERER) ?? "");
    return /swiftshader|llvmpipe|software|mesa offscreen|subzero/i.test(rendererStr);
  } catch {
    return false;
  }
}

function createPosePresentation(initial: PoseState): FixedStepPresentation<PoseState> {
  return createFixedStepPresentation<PoseState>(
    initial,
    (src) => ({ x: src.x, y: src.y, z: src.z, yaw: src.yaw }),
    (prev, latest, alpha) => ({
      x: lerpPresentationValue(prev.x, latest.x, alpha),
      y: lerpPresentationValue(prev.y, latest.y, alpha),
      z: lerpPresentationValue(prev.z, latest.z, alpha),
      yaw: lerpPresentationAngle(prev.yaw, latest.yaw, alpha),
    }),
  );
}

export class RunespireRenderer implements IRendererHost {
  private container: HTMLElement | null = null;
  private theme: RunespireTheme | null = null;
  private topology: MapTopology | null = null;

  private renderer: THREE.WebGLRenderer | null = null;
  private scene: THREE.Scene | null = null;
  private camera: THREE.PerspectiveCamera | null = null;
  private softwareRenderer = false;

  private textures: RunespireTextureBundle | null = null;
  private arenaWorld: ArenaWorldHandle | null = null;
  private modelLib: HeroModelLibrary | null = null;
  private indicatorsVfx: IndicatorsVfxHandle | null = null;
  private worldOverlay: WorldOverlayHandle | null = null;
  private audioSynth: RunespireAudioSynth;
  private readonly ownsAudioSynth: boolean;

  private readonly unitActors = new Map<number, UnitActorRecord>();
  private readonly wardNodes = new Map<number, { group: THREE.Group; lastSeenFrame: number }>();
  private readonly runeNodes = new Map<number, { group: THREE.Group; kind: string; lastSeenFrame: number }>();
  private readonly entityPosLookup = new Map<number, THREE.Vector3>();
  private lastSnapshot: RenderSnapshot | null = null;

  // Camera state (45-52 deg oblique tactical MOBA follow camera)
  private camFollow = true;
  private camDistance: number;
  private camPitchDeg: number;
  private camFocusX = -32;
  private camFocusZ = 32;
  private camTargetX = -32;
  private camTargetZ = 32;
  private camLookAheadX = 0;
  private camLookAheadZ = 0;
  private readonly camPresentation: FixedStepPresentation<{ x: number; z: number }>;

  // Timing & fixed-step interpolation state
  private elapsedSec = 0;
  private frameCounter = 0;
  private lastSimTimeSec = -1;
  private interpAccumSec = 0;
  private disposed = false;

  private readonly raycaster = new THREE.Raycaster();
  private readonly ndcPointer = new THREE.Vector2();
  private readonly tmpProjVec = new THREE.Vector3();
  private readonly tmpShadowBuf: Array<{ x: number; y: number; z: number; radius: number }> = [];
  private ownsCanvas = true;
  private worldOverlayVisible = true;

  private contextLostHandler: ((ev: Event) => void) | null = null;

  constructor(options?: RunespireRendererOptions) {
    this.camDistance = clamp(options?.cameraDistance ?? 24.5, 18, 34);
    this.camPitchDeg = clamp(options?.cameraPitchDeg ?? 48.5, 45, 52);
    if (options?.audioSynth) {
      this.audioSynth = options.audioSynth;
      this.ownsAudioSynth = false;
    } else {
      this.audioSynth = createRunespireAudioSynth();
      this.ownsAudioSynth = true;
    }
    this.camPresentation = createFixedStepPresentation(
      { x: this.camFocusX, z: this.camFocusZ },
      (s) => ({ x: s.x, z: s.z }),
      (a, b, alpha) => ({
        x: lerpPresentationValue(a.x, b.x, alpha),
        z: lerpPresentationValue(a.z, b.z, alpha),
      }),
    );
  }

  public async mount(
    container: HTMLElement,
    theme: RunespireTheme,
    topology: MapTopology,
  ): Promise<void> {
    if (this.disposed) {
      throw new Error("Cannot mount a disposed RunespireRenderer");
    }
    this.container = container;
    this.theme = theme;
    this.topology = topology;

    if (getComputedStyle(container).position === "static") {
      container.style.position = "relative";
    }

    const width = Math.max(1, container.clientWidth || 1280);
    const height = Math.max(1, container.clientHeight || 720);

    const existingCanvas = container.querySelector<HTMLCanvasElement>("#game-canvas");
    this.ownsCanvas = !existingCanvas;
    const renderer = new THREE.WebGLRenderer({
      ...(existingCanvas ? { canvas: existingCanvas } : {}),
      antialias: true,
      powerPreference: "high-performance",
      alpha: false,
    });
    if (!renderer.domElement.id) {
      renderer.domElement.id = "game-canvas";
    }
    const gl = renderer.getContext();
    this.softwareRenderer = detectSoftwareWebGL(gl);

    const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
    renderer.setPixelRatio(this.softwareRenderer ? 1 : Math.min(dpr, 2));
    renderer.setSize(width, height, false);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = theme.lighting.exposure;
    renderer.shadowMap.enabled = !this.softwareRenderer;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;

    renderer.domElement.style.display = "block";
    renderer.domElement.style.width = "100%";
    renderer.domElement.style.height = "100%";
    if (this.ownsCanvas && !renderer.domElement.parentElement) {
      container.appendChild(renderer.domElement);
    }

    this.contextLostHandler = (ev: Event) => {
      ev.preventDefault();
    };
    renderer.domElement.addEventListener("webglcontextlost", this.contextLostHandler, false);

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(42, width / height, 0.8, 220);

    this.renderer = renderer;
    this.scene = scene;
    this.camera = camera;

    this.textures = createRunespireTextures();
    this.arenaWorld = createArenaWorld(scene, theme, topology, this.textures, {
      isSoftwareRenderer: this.softwareRenderer,
    });
    this.modelLib = createHeroModelLibrary();
    this.indicatorsVfx = createIndicatorsVfx(scene, theme, topology, this.textures);
    const existingOverlay = container.querySelector<HTMLCanvasElement>("#world-overlay");
    this.worldOverlay = createWorldOverlay(container, theme, existingOverlay);

    this.updateCameraTransform(this.camFocusX, this.camFocusZ);
    renderer.render(scene, camera);
  }

  public resize(width: number, height: number): void {
    const w = Math.max(1, Math.floor(width));
    const h = Math.max(1, Math.floor(height));
    if (this.camera) {
      this.camera.aspect = w / h;
      this.camera.updateProjectionMatrix();
    }
    if (this.renderer) {
      const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
      this.renderer.setPixelRatio(this.softwareRenderer ? 1 : Math.min(dpr, 2));
      this.renderer.setSize(w, h, false);
    }
    this.worldOverlay?.resize(w, h);
  }

  public setCameraFocus(x: number, z: number): void {
    const limit = this.topology?.playableHalfExtent ?? 46;
    this.camTargetX = clamp(x, -limit, limit);
    this.camTargetZ = clamp(z, -limit, limit);
    this.camFollow = false;
  }

  public setCameraFollow(enabled: boolean): void {
    this.camFollow = Boolean(enabled);
  }

  public adjustCameraZoom(delta: number): void {
    if (!Number.isFinite(delta)) return;
    this.camDistance = clamp(this.camDistance + delta * 1.4, 18.5, 34);
    const zoomFrac = (this.camDistance - 18.5) / (34 - 18.5);
    this.camPitchDeg = 45.5 + zoomFrac * 6.5; // stays strictly inside 45°–52°
  }

  public panCamera(dxWorld: number, dzWorld: number): void {
    if (!Number.isFinite(dxWorld) || !Number.isFinite(dzWorld)) return;
    const limit = this.topology?.playableHalfExtent ?? 46;
    this.camFollow = false;
    this.camTargetX = clamp(this.camTargetX + dxWorld, -limit, limit);
    this.camTargetZ = clamp(this.camTargetZ + dzWorld, -limit, limit);
  }

  public setCameraDistance(distance: number): void {
    if (!Number.isFinite(distance)) return;
    this.camDistance = clamp(distance, 18.5, 34);
  }

  public setCameraPitchDeg(pitchDeg: number): void {
    if (!Number.isFinite(pitchDeg)) return;
    this.camPitchDeg = clamp(pitchDeg, 45, 52);
  }

  public setShadowsEnabled(enabled: boolean): void {
    if (!this.renderer || this.softwareRenderer) return;
    this.renderer.shadowMap.enabled = Boolean(enabled);
    this.renderer.shadowMap.needsUpdate = true;
  }

  public setWorldOverlayVisible(visible: boolean): void {
    this.worldOverlayVisible = Boolean(visible);
    if (this.worldOverlay) {
      this.worldOverlay.canvas.style.visibility = this.worldOverlayVisible ? "visible" : "hidden";
    }
  }

  public snapCameraTo(x: number, z: number): void {
    const limit = this.topology?.playableHalfExtent ?? 46;
    const cx = clamp(x, -limit, limit);
    const cz = clamp(z, -limit, limit);
    this.camTargetX = cx;
    this.camTargetZ = cz;
    this.camFocusX = cx;
    this.camFocusZ = cz;
    this.camLookAheadX = 0;
    this.camLookAheadZ = 0;
    this.camPresentation.reset({ x: cx, z: cz });
    this.updateCameraTransform(cx, cz);
  }

  public resetInterpolation(): void {
    this.lastSimTimeSec = -1;
    this.interpAccumSec = 0;
    for (const rec of this.unitActors.values()) {
      const p = rec.rig.root.position;
      rec.presentation.reset({ x: p.x, y: p.y, z: p.z, yaw: rec.rig.root.rotation.y });
    }
  }

  public getCanvas(): HTMLCanvasElement | null {
    return this.renderer?.domElement ?? null;
  }

  public getWorldOverlayCanvas(): HTMLCanvasElement | null {
    return this.worldOverlay?.canvas ?? null;
  }

  public spawnClickRipple(x: number, z: number, colorHex?: string): void {
    this.indicatorsVfx?.spawnClickRipple(x, z, colorHex);
  }

  public getAudioSynth(): RunespireAudioSynth {
    return this.audioSynth;
  }

  public getAudioTelemetry(): RunespireAudioTelemetry {
    return this.audioSynth.getAudioTelemetry();
  }

  public isSoftwareRenderer(): boolean {
    return this.softwareRenderer;
  }

  public screenToWorld(clientX: number, clientY: number): Vec2 | null {
    if (!this.renderer || !this.camera || !this.topology) return null;
    const rect = this.renderer.domElement.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;

    this.ndcPointer.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    this.ndcPointer.y = -((clientY - rect.top) / rect.height) * 2 + 1;
    this.raycaster.setFromCamera(this.ndcPointer, this.camera);

    const origin = this.raycaster.ray.origin;
    const dir = this.raycaster.ray.direction;
    if (Math.abs(dir.y) < 1e-4) return null;

    // Iterative ray-heightfield intersection (4 steps converges to millimeter accuracy)
    let groundY = 0.55;
    let hx = 0;
    let hz = 0;
    for (let iter = 0; iter < 4; iter++) {
      const t = (groundY - origin.y) / dir.y;
      if (t <= 0 || !Number.isFinite(t)) return null;
      hx = origin.x + dir.x * t;
      hz = origin.z + dir.z * t;
      groundY = this.topology.sampleGroundHeight(hx, hz);
    }

    const lim = this.topology.worldHalfExtent;
    return { x: clamp(hx, -lim, lim), z: clamp(hz, -lim, lim) };
  }

  /**
   * Convenience alias matching terrain-picking terminology.
   */
  public screenToGround(clientX: number, clientY: number): Vec2 | null {
    return this.screenToWorld(clientX, clientY);
  }

  public worldToScreen(x: number, y: number, z: number): ScreenPoint {
    if (!this.renderer || !this.camera) {
      return { x: 0, y: 0, visible: false };
    }
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.tmpProjVec.set(x, y, z).project(this.camera);
    const visible = this.tmpProjVec.z >= -1 && this.tmpProjVec.z <= 1;
    return {
      x: (this.tmpProjVec.x * 0.5 + 0.5) * rect.width,
      y: (-this.tmpProjVec.y * 0.5 + 0.5) * rect.height,
      visible,
    };
  }

  public pickEntityAtScreen(
    clientX: number,
    clientY: number,
    filter?: (u: UnitEntity) => boolean,
  ): UnitEntity | null {
    if (!this.lastSnapshot || !this.renderer || !this.camera) return null;
    const rect = this.renderer.domElement.getBoundingClientRect();
    const px = clientX - rect.left;
    const py = clientY - rect.top;

    let best: UnitEntity | null = null;
    let bestScore = Infinity;

    const testGroup = (units: readonly UnitEntity[], heightOffset: number, pxRadius: number, priorityBias: number): void => {
      for (let i = 0; i < units.length; i++) {
        const u = units[i]!;
        if (u.dead || !u.visibleToPlayer) continue;
        if (filter && !filter(u)) continue;
        const pos = this.entityPosLookup.get(u.id);
        const wx = pos ? pos.x : u.x;
        const wy = (pos ? pos.y : u.y) + heightOffset;
        const wz = pos ? pos.z : u.z;
        const sp = this.worldToScreen(wx, wy, wz);
        if (!sp.visible) continue;
        const dist = Math.hypot(sp.x - px, sp.y - py);
        if (dist <= pxRadius) {
          const score = dist + priorityBias;
          if (score < bestScore) {
            bestScore = score;
            best = u;
          }
        }
      }
    };

    testGroup(this.lastSnapshot.heroes, 1.15, 36, 0);
    testGroup(this.lastSnapshot.neutrals, 1.2, 34, 4);
    testGroup(this.lastSnapshot.towers, 2.4, 42, 8);
    testGroup(this.lastSnapshot.cores, 2.6, 52, 10);
    testGroup(this.lastSnapshot.minions, 0.85, 26, 12);
    testGroup(this.lastSnapshot.wards, 0.7, 22, 14);
    return best;
  }

  public render(
    snapshot: RenderSnapshot,
    dt: number,
    aimPreview: ActiveAimPreview | null,
  ): void {
    this.renderWithInterpolation(snapshot, dt, aimPreview);
  }

  public renderWithInterpolation(
    snapshot: RenderSnapshot,
    dt: number,
    aimPreview: ActiveAimPreview | null,
    externalAlpha?: number,
  ): void {
    if (this.disposed || !this.renderer || !this.scene || !this.camera || !this.topology) return;

    const safeDt = clamp(Number.isFinite(dt) ? dt : 0.016, 0, 0.1);
    this.elapsedSec += safeDt;
    this.frameCounter += 1;
    this.lastSnapshot = snapshot;

    // Detect fixed-step simulation advances for smooth 120Hz render interpolation
    const simStepped = this.lastSimTimeSec < 0 || Math.abs(snapshot.timeSec - this.lastSimTimeSec) > 1e-5;
    if (simStepped) {
      this.lastSimTimeSec = snapshot.timeSec;
      this.interpAccumSec = 0;
    } else {
      this.interpAccumSec = Math.min(FIXED_SIM_DT, this.interpAccumSec + safeDt);
    }

    const alpha =
      typeof externalAlpha === "number" && Number.isFinite(externalAlpha)
        ? clamp(externalAlpha, 0, 1)
        : clamp(this.interpAccumSec / FIXED_SIM_DT, 0, 1);

    this.entityPosLookup.clear();
    this.tmpShadowBuf.length = 0;

    // 1. Sync & animate all living/dying characters (heroes, minions, neutrals, boss)
    this.syncHeroes(snapshot.heroes, simStepped, alpha, safeDt);
    this.syncMinions(snapshot.minions, simStepped, alpha, safeDt);
    this.syncNeutrals(snapshot.neutrals, simStepped, alpha, safeDt);
    this.syncStructuresLookup(snapshot);
    this.syncWards(snapshot);
    this.syncRunes(snapshot);
    this.pruneStaleActors();

    // 2. Update spring-damped tactical MOBA camera with movement & aim look-ahead
    const playerHero = snapshot.heroes.find((h) => h.id === snapshot.playerId) ?? snapshot.heroes[0] ?? null;
    const playerInterp = playerHero ? this.entityPosLookup.get(playerHero.id) ?? null : null;
    const playerVec2: Vec2 | null = playerInterp
      ? { x: playerInterp.x, z: playerInterp.z }
      : playerHero
        ? { x: playerHero.x, z: playerHero.z }
        : null;

    if (this.camFollow && playerHero && playerVec2) {
      const speedRatio = clamp(playerHero.currentSpeed / Math.max(2, playerHero.moveSpeed), 0, 1);
      let desiredLookX = Math.sin(playerHero.yaw) * 1.45 * speedRatio;
      let desiredLookZ = Math.cos(playerHero.yaw) * 1.45 * speedRatio;
      if (aimPreview?.active) {
        desiredLookX += aimPreview.dirX * 2.1;
        desiredLookZ += aimPreview.dirZ * 2.1;
      }
      const lookBlend = Math.min(1, safeDt * 6.5);
      this.camLookAheadX += (desiredLookX - this.camLookAheadX) * lookBlend;
      this.camLookAheadZ += (desiredLookZ - this.camLookAheadZ) * lookBlend;

      const limit = this.topology.playableHalfExtent;
      this.camTargetX = clamp(playerVec2.x + this.camLookAheadX, -limit, limit);
      this.camTargetZ = clamp(playerVec2.z + this.camLookAheadZ, -limit, limit);
    }

    const springK = this.camFollow ? 8.8 : 13.5;
    const blend = 1 - Math.exp(-springK * safeDt);
    this.camFocusX += (this.camTargetX - this.camFocusX) * blend;
    this.camFocusZ += (this.camTargetZ - this.camFocusZ) * blend;

    if (simStepped) {
      this.camPresentation.capture({ x: this.camFocusX, z: this.camFocusZ });
    }
    const camPose = this.camPresentation.sample(alpha * FIXED_SIM_DT, FIXED_SIM_DT);
    this.updateCameraTransform(camPose.x, camPose.z);

    // 3. Update canyon world, shadows, beams, fog of war, indicators, VFX & audio
    this.arenaWorld?.update(snapshot, safeDt, this.elapsedSec, playerVec2, this.entityPosLookup);
    this.arenaWorld?.updateShadows(this.tmpShadowBuf);

    this.indicatorsVfx?.updateAimPreview(aimPreview, this.entityPosLookup, this.elapsedSec);
    this.indicatorsVfx?.consumeVfxEvents(snapshot.vfxEvents);
    this.indicatorsVfx?.syncProjectilesAndZones(snapshot.projectiles, snapshot.zones, this.elapsedSec);
    this.indicatorsVfx?.update(safeDt, this.elapsedSec);

    this.audioSynth.setListenerPosition(camPose.x, camPose.z);
    this.audioSynth.consumeEvents(snapshot.audioEvents);

    // 4. Render WebGL2 scene & world-space 2D HUD overlay
    this.renderer.render(this.scene, this.camera);

    this.worldOverlay?.consumePopups(snapshot.damagePopups, this.elapsedSec);
    this.worldOverlay?.render(
      snapshot,
      (x, y, z) => this.worldToScreen(x, y, z),
      this.entityPosLookup,
      safeDt,
      this.elapsedSec,
    );
  }

  private updateCameraTransform(focusX: number, focusZ: number): void {
    if (!this.camera || !this.topology) return;
    const groundY = this.topology.sampleGroundHeight(focusX, focusZ);
    const pitchRad = THREE.MathUtils.degToRad(this.camPitchDeg);
    const horizDist = Math.cos(pitchRad) * this.camDistance;
    const heightY = Math.sin(pitchRad) * this.camDistance;
    // Slight southwest isometric angle matching classic MOBA diagonal lanes
    const offsetAngle = THREE.MathUtils.degToRad(26);
    const camX = focusX - Math.sin(offsetAngle) * horizDist;
    const camZ = focusZ + Math.cos(offsetAngle) * horizDist;

    this.camera.position.set(camX, groundY + heightY, camZ);
    this.camera.lookAt(focusX, groundY + 0.65, focusZ);
  }

  private syncHeroes(
    heroes: readonly HeroEntity[],
    simStepped: boolean,
    alpha: number,
    dt: number,
  ): void {
    if (!this.scene || !this.modelLib || !this.topology) return;
    for (let i = 0; i < heroes.length; i++) {
      const h = heroes[i]!;
      let rec = this.unitActors.get(h.id);
      const gy = this.topology.sampleGroundHeight(h.x, h.z);
      if (!rec) {
        const team: TeamId = h.team === "vermilion" ? "vermilion" : "azure";
        const rig = this.modelLib.createHeroInstance(h.heroIndex, team, !this.softwareRenderer);
        this.scene.add(rig.root);
        const heroDef = HEROES[((h.heroIndex % HEROES.length) + HEROES.length) % HEROES.length]!;
        rec = {
          id: h.id,
          kind: "hero",
          isBoss: false,
          rig,
          animCtx: {
            strideCycle: (h.id * 0.17) % 1,
            strideWeight: 0,
            hoverHeightOffset: heroDef.visual.rig.hoverHeightOffset,
            weapon: heroDef.visual.rig.weapon,
          },
          presentation: createPosePresentation({ x: h.x, y: gy, z: h.z, yaw: h.yaw }),
          lastSeenFrame: this.frameCounter,
        };
        this.unitActors.set(h.id, rec);
      }

      rec.lastSeenFrame = this.frameCounter;
      const visible = h.visibleToPlayer && (!h.dead || h.deathProgress < 0.99);
      rec.rig.root.visible = visible;

      if (simStepped) {
        const cur = rec.presentation.sample(FIXED_SIM_DT, FIXED_SIM_DT);
        // Reset interpolation on teleports / blinks / respawn (>4.5m snap)
        if (Math.hypot(h.x - cur.x, h.z - cur.z) > 4.5) {
          rec.presentation.reset({ x: h.x, y: gy, z: h.z, yaw: h.yaw });
        } else {
          rec.presentation.capture({ x: h.x, y: gy, z: h.z, yaw: h.yaw });
        }
      }

      const pose = rec.presentation.sample(alpha * FIXED_SIM_DT, FIXED_SIM_DT);
      rec.rig.root.position.set(pose.x, pose.y, pose.z);
      rec.rig.root.rotation.y = pose.yaw;
      this.entityPosLookup.set(h.id, new THREE.Vector3(pose.x, pose.y, pose.z));

      if (visible) {
        updateHumanoidRigAnimation(rec.rig, rec.animCtx, h, dt, this.elapsedSec);
        if (!h.dead) {
          this.tmpShadowBuf.push({ x: pose.x, y: pose.y, z: pose.z, radius: h.bodyRadius * 1.1 });
        }
      }
    }
  }

  private syncMinions(
    minions: readonly MinionEntity[],
    simStepped: boolean,
    alpha: number,
    dt: number,
  ): void {
    if (!this.scene || !this.modelLib || !this.topology) return;
    for (let i = 0; i < minions.length; i++) {
      const m = minions[i]!;
      const gy = this.topology.sampleGroundHeight(m.x, m.z);
      let rec = this.unitActors.get(m.id);
      if (!rec) {
        const team: TeamId = m.team === "vermilion" ? "vermilion" : "azure";
        const rig = this.modelLib.createMinionInstance(m.kind, team, !this.softwareRenderer);
        this.scene.add(rig.root);
        rec = {
          id: m.id,
          kind: m.kind,
          isBoss: false,
          rig,
          animCtx: {
            strideCycle: (m.id * 0.23) % 1,
            strideWeight: 0,
            hoverHeightOffset: 0,
            weapon: m.kind === "ranged" ? "minion_bow" : "minion_sword",
          },
          presentation: createPosePresentation({ x: m.x, y: gy, z: m.z, yaw: m.yaw }),
          lastSeenFrame: this.frameCounter,
        };
        this.unitActors.set(m.id, rec);
      }

      rec.lastSeenFrame = this.frameCounter;
      const visible = m.visibleToPlayer && !m.dead;
      rec.rig.root.visible = visible;

      if (simStepped) {
        rec.presentation.capture({ x: m.x, y: gy, z: m.z, yaw: m.yaw });
      }
      const pose = rec.presentation.sample(alpha * FIXED_SIM_DT, FIXED_SIM_DT);
      rec.rig.root.position.set(pose.x, pose.y, pose.z);
      rec.rig.root.rotation.y = pose.yaw;
      this.entityPosLookup.set(m.id, new THREE.Vector3(pose.x, pose.y, pose.z));

      if (visible) {
        if (m.kind === "turret") {
          rec.rig.material.heroUniforms.uHitFlash.value = clamp(m.hitFlash, 0, 1);
        } else {
          updateHumanoidRigAnimation(rec.rig, rec.animCtx, m, dt, this.elapsedSec);
        }
        this.tmpShadowBuf.push({ x: pose.x, y: pose.y, z: pose.z, radius: m.bodyRadius });
      }
    }
  }

  private syncNeutrals(
    neutrals: readonly NeutralEntity[],
    simStepped: boolean,
    alpha: number,
    _dt: number,
  ): void {
    if (!this.scene || !this.modelLib || !this.topology) return;
    for (let i = 0; i < neutrals.length; i++) {
      const n = neutrals[i]!;
      const gy = this.topology.sampleGroundHeight(n.x, n.z);
      let rec = this.unitActors.get(n.id);
      if (!rec) {
        const rig = this.modelLib.createNeutralInstance(n.neutralKind, !this.softwareRenderer);
        this.scene.add(rig.root);
        rec = {
          id: n.id,
          kind: "beast",
          isBoss: n.isBoss,
          rig,
          animCtx: {
            strideCycle: 0,
            strideWeight: 0,
            hoverHeightOffset: 0,
            weapon: n.isBoss ? "wyrm" : "beast",
          },
          presentation: createPosePresentation({ x: n.x, y: gy, z: n.z, yaw: n.yaw }),
          lastSeenFrame: this.frameCounter,
        };
        this.unitActors.set(n.id, rec);
      }

      rec.lastSeenFrame = this.frameCounter;
      const visible = n.visibleToPlayer && !n.dead;
      rec.rig.root.visible = visible;

      if (simStepped) {
        rec.presentation.capture({ x: n.x, y: gy, z: n.z, yaw: n.yaw });
      }
      const pose = rec.presentation.sample(alpha * FIXED_SIM_DT, FIXED_SIM_DT);
      rec.rig.root.position.set(pose.x, pose.y, pose.z);
      rec.rig.root.rotation.y = pose.yaw;
      this.entityPosLookup.set(n.id, new THREE.Vector3(pose.x, pose.y, pose.z));

      if (visible) {
        updateBeastRigAnimation(rec.rig, n, n.isBoss, this.elapsedSec);
        this.tmpShadowBuf.push({
          x: pose.x,
          y: pose.y,
          z: pose.z,
          radius: n.isBoss ? n.bodyRadius * 1.45 : n.bodyRadius * 1.1,
        });
      }
    }
  }

  private syncStructuresLookup(snapshot: RenderSnapshot): void {
    if (!this.topology) return;
    for (let i = 0; i < snapshot.towers.length; i++) {
      const t = snapshot.towers[i]!;
      this.entityPosLookup.set(
        t.id,
        new THREE.Vector3(t.x, this.topology.sampleGroundHeight(t.x, t.z), t.z),
      );
    }
    for (let i = 0; i < snapshot.cores.length; i++) {
      const c = snapshot.cores[i]!;
      this.entityPosLookup.set(
        c.id,
        new THREE.Vector3(c.x, this.topology.sampleGroundHeight(c.x, c.z), c.z),
      );
    }
  }

  private syncWards(snapshot: RenderSnapshot): void {
    if (!this.scene || !this.modelLib || !this.topology) return;
    for (let i = 0; i < snapshot.wards.length; i++) {
      const w = snapshot.wards[i]!;
      let entry = this.wardNodes.get(w.id);
      if (!entry) {
        const team: TeamId = w.team === "vermilion" ? "vermilion" : "azure";
        const group = this.modelLib.createWardMesh(w.wardKind, team);
        this.scene.add(group);
        entry = { group, lastSeenFrame: this.frameCounter };
        this.wardNodes.set(w.id, entry);
      }
      entry.lastSeenFrame = this.frameCounter;
      const visible = w.visibleToPlayer && !w.dead;
      entry.group.visible = visible;
      const gy = this.topology.sampleGroundHeight(w.x, w.z);
      entry.group.position.set(w.x, gy, w.z);
      this.entityPosLookup.set(w.id, new THREE.Vector3(w.x, gy, w.z));
      if (visible) {
        const crystal = entry.group.getObjectByName("crystal");
        if (crystal) {
          crystal.rotation.y = this.elapsedSec * 2.2;
          crystal.position.y = 0.92 + Math.sin(this.elapsedSec * 3.4 + w.id) * 0.08;
        }
        this.tmpShadowBuf.push({ x: w.x, y: gy, z: w.z, radius: 0.45 });
      }
    }
  }

  private syncRunes(snapshot: RenderSnapshot): void {
    if (!this.scene || !this.modelLib || !this.topology) return;
    for (let i = 0; i < snapshot.runes.length; i++) {
      const r = snapshot.runes[i]!;
      let entry = this.runeNodes.get(r.id);
      if (entry && entry.kind !== r.kind) {
        this.scene.remove(entry.group);
        this.runeNodes.delete(r.id);
        entry = undefined;
      }
      if (!entry) {
        const group = this.modelLib.createRuneMesh(r.kind, r.color);
        this.scene.add(group);
        entry = { group, kind: r.kind, lastSeenFrame: this.frameCounter };
        this.runeNodes.set(r.id, entry);
      }
      entry.lastSeenFrame = this.frameCounter;
      entry.group.visible = r.active;
      if (r.active) {
        const gy = this.topology.sampleGroundHeight(r.x, r.z);
        entry.group.position.set(r.x, gy, r.z);
        const crystal = entry.group.getObjectByName("crystal");
        const ring = entry.group.getObjectByName("ring");
        if (crystal) {
          crystal.rotation.y = this.elapsedSec * 2.1;
          crystal.position.y = 0.95 + Math.sin(this.elapsedSec * 3.2 + r.id) * 0.14;
        }
        if (ring) {
          ring.rotation.z = this.elapsedSec * 1.6;
        }
        this.tmpShadowBuf.push({ x: r.x, y: gy, z: r.z, radius: 0.55 });
      }
    }
  }

  private pruneStaleActors(): void {
    if (!this.scene) return;
    for (const [id, rec] of this.unitActors) {
      if (rec.lastSeenFrame !== this.frameCounter) {
        this.scene.remove(rec.rig.root);
        rec.rig.dispose();
        this.unitActors.delete(id);
      }
    }
    for (const [id, entry] of this.wardNodes) {
      if (entry.lastSeenFrame !== this.frameCounter) {
        this.scene.remove(entry.group);
        this.wardNodes.delete(id);
      }
    }
    for (const [id, entry] of this.runeNodes) {
      if (entry.lastSeenFrame !== this.frameCounter) {
        this.scene.remove(entry.group);
        this.runeNodes.delete(id);
      }
    }
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    for (const rec of this.unitActors.values()) {
      this.scene?.remove(rec.rig.root);
      rec.rig.dispose();
    }
    this.unitActors.clear();

    for (const entry of this.wardNodes.values()) {
      this.scene?.remove(entry.group);
    }
    this.wardNodes.clear();

    for (const entry of this.runeNodes.values()) {
      this.scene?.remove(entry.group);
    }
    this.runeNodes.clear();

    this.indicatorsVfx?.dispose();
    this.indicatorsVfx = null;

    this.arenaWorld?.dispose();
    this.arenaWorld = null;

    this.modelLib?.dispose();
    this.modelLib = null;

    this.textures?.dispose();
    this.textures = null;

    this.worldOverlay?.dispose();
    this.worldOverlay = null;

    if (this.ownsAudioSynth) {
      this.audioSynth.dispose();
    }

    if (this.renderer) {
      if (this.contextLostHandler) {
        this.renderer.domElement.removeEventListener("webglcontextlost", this.contextLostHandler, false);
        this.contextLostHandler = null;
      }
      this.renderer.dispose();
      if (this.ownsCanvas) {
        this.renderer.domElement.remove();
      }
      this.renderer = null;
    }

    this.scene = null;
    this.camera = null;
    this.container = null;
    this.theme = null;
    this.topology = null;
    this.lastSnapshot = null;
    this.entityPosLookup.clear();
  }
}

export function createRunespireRenderer(options?: RunespireRendererOptions): RunespireRenderer {
  return new RunespireRenderer(options);
}

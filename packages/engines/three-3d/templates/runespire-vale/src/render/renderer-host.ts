/**
 * Runespire Vale (圣符峡谷) — Main 3D Renderer Host (`IRendererHost`)
 *
 * Orchestrates the 100-point sculptural Dark-Epic Chiaroscuro 3D presentation layer:
 * - Golden MOBA OrthographicCamera (`halfH = 12.3 * zoom`, `rotation.x = -0.91` / tunable pitch & zoom)
 *   for razor-sharp non-distorted champion silhouettes, towers, flagstones & forests
 * - WebGL2 renderer with 2048×2048 PCFSoftShadowMap (automatic SwiftShader software degradation)
 * - Fixed-step render interpolation (`createFixedStepPresentation` + `alpha`) for 120Hz smoothness
 * - Full 15 sculpted Western SkinnedMesh champions + analytical 2-bone IK + minions, neutrals,
 *   Arcane Elder Wyrm Boss, wards, turrets, guardian, river runes, player seal marker, hero auras,
 *   Fresnel arcane shields, 384×384 VFX decals, 3D ground skill wheel indicators & localized overlay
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
  Locale,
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
  createRigAnimatorState,
  updateRigAnimation,
  type RigAnimatorState,
} from "./rig-animator.ts";
import { createRunespireTextures, type RunespireTextureBundle } from "./textures.ts";
import { createWorldOverlay, type WorldOverlayHandle } from "./world-overlay.ts";

export interface RunespireRendererOptions {
  readonly audioSynth?: RunespireAudioSynth;
  readonly cameraDistance?: number;
  readonly cameraPitchDeg?: number;
  readonly locale?: Locale;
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
  readonly variantKey: string;
  readonly isBoss: boolean;
  readonly rig: InstantiatedRig;
  readonly animState: RigAnimatorState;
  readonly presentation: FixedStepPresentation<PoseState>;
  readonly auraMesh: THREE.Mesh | null;
  readonly shieldMesh: THREE.Mesh | null;
  lastSeenFrame: number;
}

const FIXED_SIM_DT = 1 / 30;
const BASE_ORTHO_HALF_H = 12.3;
const DEFAULT_CAM_DIST = 24.5;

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
  private topology: MapTopology | null = null;

  private renderer: THREE.WebGLRenderer | null = null;
  private scene: THREE.Scene | null = null;
  private camera: THREE.OrthographicCamera | null = null;
  private softwareRenderer = false;
  private locale: Locale;

  private textures: RunespireTextureBundle | null = null;
  private arenaWorld: ArenaWorldHandle | null = null;
  private modelLib: HeroModelLibrary | null = null;
  private indicatorsVfx: IndicatorsVfxHandle | null = null;
  private worldOverlay: WorldOverlayHandle | null = null;
  private audioSynth: RunespireAudioSynth;
  private readonly ownsAudioSynth: boolean;

  private playerSealMarker: THREE.Mesh | null = null;
  private playerHighlightGlow: THREE.Mesh | null = null;

  private readonly unitActors = new Map<number, UnitActorRecord>();
  private readonly runeNodes = new Map<number, { group: THREE.Group; kind: string; lastSeenFrame: number }>();
  private readonly entityPosLookup = new Map<number, THREE.Vector3>();
  private lastSnapshot: RenderSnapshot | null = null;

  // Orthographic MOBA Camera state (exact golden framing from reference: halfH=12.3, pitch ~52°)
  private camFollow = true;
  private camZoom = 1.0;
  private camPitchRad = 0.91; // ~52.14 deg — exact sculpted MOBA angle
  private camFocusX = -32;
  private camFocusZ = 32;
  private camTargetX = -32;
  private camTargetZ = 32;
  private viewWidth = 1280;
  private viewHeight = 720;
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
  private afterRenderCallback: ((canvas: HTMLCanvasElement) => void) | null = null;

  private contextLostHandler: ((ev: Event) => void) | null = null;

  constructor(options?: RunespireRendererOptions) {
    this.locale = options?.locale ?? "en";
    const initDist = clamp(options?.cameraDistance ?? DEFAULT_CAM_DIST, 18.5, 34);
    this.camZoom = clamp(initDist / DEFAULT_CAM_DIST, 0.72, 1.38);
    // Keep pitch anchored around the golden 0.91 rad (~52.1°) angle while honoring user tuning
    const initPitch = options?.cameraPitchDeg !== undefined ? clamp(options.cameraPitchDeg, 45, 55) : 52.14;
    this.camPitchRad = THREE.MathUtils.degToRad(initPitch);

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
    this.topology = topology;

    if (getComputedStyle(container).position === "static") {
      container.style.position = "relative";
    }

    this.viewWidth = Math.max(1, container.clientWidth || 1280);
    this.viewHeight = Math.max(1, container.clientHeight || 720);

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
    const cappedDpr = this.softwareRenderer
      ? 1
      : Math.min(dpr, 1.65, Math.max(0.85, Math.sqrt(2550000 / (this.viewWidth * this.viewHeight))));
    renderer.setPixelRatio(cappedDpr);
    renderer.setSize(this.viewWidth, this.viewHeight, false);
    renderer.setClearColor(0x131c26);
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
    const camera = new THREE.OrthographicCamera(-22, 22, 13, -13, 0.1, 190);
    camera.rotation.x = -this.camPitchRad;

    this.renderer = renderer;
    this.scene = scene;
    this.camera = camera;

    this.textures = createRunespireTextures();
    this.arenaWorld = createArenaWorld(scene, theme, topology, this.textures, {
      isSoftwareRenderer: this.softwareRenderer,
    });
    this.modelLib = createHeroModelLibrary();
    this.indicatorsVfx = createIndicatorsVfx(scene, theme, topology, this.textures);
    this.playerSealMarker = this.indicatorsVfx.makeShape("seal", 0x80ffaf);
    this.playerHighlightGlow = this.indicatorsVfx.makeShape("glow", 0x59e6ff);

    const existingOverlay = container.querySelector<HTMLCanvasElement>("#world-overlay");
    this.worldOverlay = createWorldOverlay(container, theme, existingOverlay, this.locale);

    this.updateOrthoFrustum();
    this.updateCameraTransform(this.camFocusX, this.camFocusZ);
    renderer.render(scene, camera);
    this.afterRenderCallback?.(renderer.domElement);
  }

  public setAfterRenderCallback(cb: ((canvas: HTMLCanvasElement) => void) | null): void {
    this.afterRenderCallback = cb;
  }

  public setLocale(locale: Locale): void {
    this.locale = locale;
    this.worldOverlay?.setLocale(locale);
  }

  private updateOrthoFrustum(): void {
    if (!this.camera) return;
    const w = Math.max(1, this.viewWidth);
    const h = Math.max(1, this.viewHeight);
    const halfH = BASE_ORTHO_HALF_H * this.camZoom * Math.max(1, (1.36 * h) / w);
    const halfW = (halfH * w) / h;
    this.camera.left = -halfW;
    this.camera.right = halfW;
    this.camera.top = halfH;
    this.camera.bottom = -halfH;
    this.camera.rotation.x = -this.camPitchRad;
    this.camera.updateProjectionMatrix();
  }

  public resize(width: number, height: number): void {
    const w = Math.max(1, Math.floor(width));
    const h = Math.max(1, Math.floor(height));
    this.viewWidth = w;
    this.viewHeight = h;
    if (this.renderer) {
      const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
      const cappedDpr = this.softwareRenderer
        ? 1
        : Math.min(dpr, 1.65, Math.max(0.85, Math.sqrt(2550000 / (w * h))));
      this.renderer.setPixelRatio(cappedDpr);
      this.renderer.setSize(w, h, false);
    }
    this.updateOrthoFrustum();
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
    this.camZoom = clamp(this.camZoom + delta * 0.08, 0.72, 1.38);
    this.updateOrthoFrustum();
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
    this.camZoom = clamp(distance / DEFAULT_CAM_DIST, 0.72, 1.38);
    this.updateOrthoFrustum();
  }

  public setCameraPitchDeg(pitchDeg: number): void {
    if (!Number.isFinite(pitchDeg)) return;
    this.camPitchRad = THREE.MathUtils.degToRad(clamp(pitchDeg, 45, 56));
    this.updateOrthoFrustum();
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
    this.camPresentation.reset({ x: cx, z: cz });
    this.updateCameraTransform(cx, cz);
  }

  private disposeActorRecord(rec: UnitActorRecord): void {
    rec.rig.dispose();
    if (rec.auraMesh) {
      this.indicatorsVfx?.recycleShape("ring", rec.auraMesh);
    }
    if (rec.shieldMesh) {
      this.indicatorsVfx?.recycleShape("orb", rec.shieldMesh);
    }
  }

  public getRenderedHeroModels(): ReadonlyArray<{
    readonly id: number;
    readonly variantKey: string;
    readonly rigName: string;
  }> {
    const out: Array<{ readonly id: number; readonly variantKey: string; readonly rigName: string }> = [];
    for (const rec of this.unitActors.values()) {
      if (rec.kind !== "hero") continue;
      out.push({
        id: rec.id,
        variantKey: rec.variantKey,
        rigName: rec.rig.root.name,
      });
    }
    return out;
  }

  public getRendererMemoryInfo(): { readonly geometries: number; readonly textures: number } {
    return {
      geometries: this.renderer?.info.memory.geometries ?? 0,
      textures: this.renderer?.info.memory.textures ?? 0,
    };
  }

  public resetInterpolation(): void {
    this.elapsedSec = 0;
    this.frameCounter = 0;
    this.lastSimTimeSec = -1;
    this.interpAccumSec = 0;
    this.indicatorsVfx?.clearActiveEffects();
    this.worldOverlay?.reset();
    for (const rec of this.unitActors.values()) {
      this.disposeActorRecord(rec);
    }
    this.unitActors.clear();
    for (const entry of this.runeNodes.values()) {
      this.modelLib?.disposeRuneInstance(entry.group);
      this.scene?.remove(entry.group);
    }
    this.runeNodes.clear();
    this.arenaWorld?.invalidateFog();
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

    let groundY = 0.48;
    let hx = 0;
    let hz = 0;
    for (let iter = 0; iter < 4; iter++) {
      const t = (groundY - origin.y) / dir.y;
      if (!Number.isFinite(t)) return null;
      hx = origin.x + dir.x * t;
      hz = origin.z + dir.z * t;
      groundY = Math.max(0, this.topology.sampleGroundHeight(hx, hz));
    }

    const lim = this.topology.playableHalfExtent;
    return { x: clamp(hx, -lim, lim), z: clamp(hz, -lim, lim) };
  }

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

    testGroup(this.lastSnapshot.heroes, 1.5, 42, 0);
    testGroup(this.lastSnapshot.neutrals, 1.35, 38, 4);
    testGroup(this.lastSnapshot.towers, 2.5, 48, 8);
    testGroup(this.lastSnapshot.cores, 3.0, 58, 10);
    testGroup(this.lastSnapshot.minions, 0.9, 28, 12);
    testGroup(this.lastSnapshot.wards, 0.8, 24, 14);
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

    // 1. Sync & animate all sculpted characters & props
    this.syncHeroes(snapshot, simStepped, alpha, safeDt);
    this.syncMinions(snapshot.minions, simStepped, alpha, safeDt);
    this.syncNeutrals(snapshot.neutrals, simStepped, alpha, safeDt);
    this.syncStructuresLookup(snapshot);
    this.syncWards(snapshot, simStepped, alpha, safeDt);
    this.syncRunes(snapshot);
    this.pruneStaleActors();

    // 2. Smooth orthographic camera follow
    const playerHero = snapshot.heroes.find((h) => h.id === snapshot.playerId) ?? snapshot.heroes[0] ?? null;
    const playerInterp = playerHero ? this.entityPosLookup.get(playerHero.id) ?? null : null;
    const playerVec2: Vec2 | null = playerInterp
      ? { x: playerInterp.x, z: playerInterp.z }
      : playerHero
        ? { x: playerHero.x, z: playerHero.z }
        : null;

    if (this.camFollow && playerHero && playerVec2) {
      const limit = this.topology.playableHalfExtent;
      this.camTargetX = clamp(playerVec2.x, -limit, limit);
      this.camTargetZ = clamp(playerVec2.z, -limit, limit);
    }

    const jumpDist = Math.hypot(this.camTargetX - this.camFocusX, this.camTargetZ - this.camFocusZ);
    const blend = jumpDist > 14 ? 1 : 1 - Math.exp(-safeDt * (this.camFollow ? 18 : 14));
    this.camFocusX += (this.camTargetX - this.camFocusX) * blend;
    this.camFocusZ += (this.camTargetZ - this.camFocusZ) * blend;

    if (simStepped) {
      this.camPresentation.capture({ x: this.camFocusX, z: this.camFocusZ });
    }
    const camPose = this.camPresentation.sample(alpha * FIXED_SIM_DT, FIXED_SIM_DT);
    this.updateCameraTransform(camPose.x, camPose.z);

    // Update player golden ground seal marker & glow
    if (this.playerSealMarker && this.playerHighlightGlow && this.indicatorsVfx) {
      const showMarker = Boolean(playerHero && !playerHero.dead && playerVec2);
      this.playerSealMarker.visible = showMarker;
      this.playerHighlightGlow.visible = showMarker;
      if (showMarker && playerVec2) {
        const py = Math.max(0, this.topology.sampleGroundHeight(playerVec2.x, playerVec2.z));
        this.indicatorsVfx.placeFlat(this.playerSealMarker, playerVec2.x, py + 0.21, playerVec2.z, 1.33, 0.94, -(snapshot.timeSec || this.elapsedSec) * 0.45);
        this.indicatorsVfx.placeFlat(this.playerHighlightGlow, playerVec2.x, py + 0.17, playerVec2.z, 1.8, 0.31, 0);
      }
    }

    // 3. Update canyon world, contact shadows, tower beams, fog of war, VFX & audio
    this.arenaWorld?.update(snapshot, safeDt, this.elapsedSec, camPose, playerVec2, this.entityPosLookup);
    this.arenaWorld?.updateShadows(this.tmpShadowBuf);

    const playerTeamIsVermilion = playerHero?.team === "vermilion";
    this.indicatorsVfx?.consumeVfxEvents(
      snapshot.vfxEvents,
      playerTeamIsVermilion,
      snapshot.playerId,
      this.entityPosLookup,
    );
    this.indicatorsVfx?.syncProjectilesAndZones(snapshot.projectiles, snapshot.zones, this.elapsedSec);
    this.indicatorsVfx?.update(safeDt, this.elapsedSec);

    this.audioSynth.setListenerPosition(camPose.x, camPose.z);
    this.audioSynth.consumeEvents(snapshot.audioEvents);

    // 4. Render WebGL2 scene & world-space slender 2D overlay (`dm` + `hm` + plates + popups)
    this.renderer.render(this.scene, this.camera);
    this.afterRenderCallback?.(this.renderer.domElement);

    const orthoSpan = Math.max(0.1, this.camera.top - this.camera.bottom);
    const pxPerMeter = this.viewHeight / orthoSpan;
    const tiltSin = Math.sin(this.camPitchRad);

    this.worldOverlay?.consumePopups(snapshot.damagePopups, this.elapsedSec);
    this.worldOverlay?.render(
      snapshot,
      (x, y, z) => this.worldToScreen(x, y, z),
      this.entityPosLookup,
      safeDt,
      this.elapsedSec,
      aimPreview,
      { pxPerMeter, tiltSin },
    );
  }

  private updateCameraTransform(focusX: number, focusZ: number): void {
    if (!this.camera) return;
    const sinP = Math.sin(this.camPitchRad);
    const cosP = Math.cos(this.camPitchRad);
    this.camera.position.set(focusX, 0.48 + sinP * 76, focusZ + cosP * 76);
    this.camera.rotation.set(-this.camPitchRad, 0, 0);
  }

  private syncHeroes(
    snapshot: RenderSnapshot,
    simStepped: boolean,
    alpha: number,
    dt: number,
  ): void {
    if (!this.scene || !this.modelLib || !this.topology || !this.indicatorsVfx) return;
    const tSec = snapshot.timeSec || this.elapsedSec;
    for (let i = 0; i < snapshot.heroes.length; i++) {
      const h = snapshot.heroes[i]!;
      const team: TeamId = h.team === "vermilion" ? "vermilion" : "azure";
      const normalizedHeroIdx = ((h.heroIndex % HEROES.length) + HEROES.length) % HEROES.length;
      const variantKey = `hero:${normalizedHeroIdx}:${team}`;
      let rec = this.unitActors.get(h.id);
      const gy = Math.max(0, this.topology.sampleGroundHeight(h.x, h.z));
      if (rec && (rec.kind !== "hero" || rec.variantKey !== variantKey)) {
        this.disposeActorRecord(rec);
        this.unitActors.delete(h.id);
        rec = undefined;
      }
      if (!rec) {
        const rig = this.modelLib.createHeroInstance(normalizedHeroIdx, team, !this.softwareRenderer);
        this.scene.add(rig.root);
        const heroDef = HEROES[normalizedHeroIdx]!;
        const auraMesh = this.indicatorsVfx.makeShape("ring", team === "vermilion" ? 0xf56950 : 0x73cee2);
        const shieldMesh = this.indicatorsVfx.makeShape("orb", heroDef.visual.glowHex);
        auraMesh.visible = false;
        shieldMesh.visible = false;
        rec = {
          id: h.id,
          kind: "hero",
          variantKey,
          isBoss: false,
          rig,
          animState: createRigAnimatorState("hero", normalizedHeroIdx),
          presentation: createPosePresentation({ x: h.x, y: gy, z: h.z, yaw: h.yaw }),
          auraMesh,
          shieldMesh,
          lastSeenFrame: this.frameCounter,
        };
        this.unitActors.set(h.id, rec);
      }

      rec.lastSeenFrame = this.frameCounter;
      const visible = h.visibleToPlayer && (!h.dead || h.deathProgress < 0.99);
      rec.rig.root.visible = visible;

      if (simStepped) {
        const cur = rec.presentation.sample(FIXED_SIM_DT, FIXED_SIM_DT);
        if (Math.hypot(h.x - cur.x, h.z - cur.z) > 4.5) {
          rec.presentation.reset({ x: h.x, y: gy, z: h.z, yaw: h.yaw });
        } else {
          rec.presentation.capture({ x: h.x, y: gy, z: h.z, yaw: h.yaw });
        }
      }

      const pose = rec.presentation.sample(alpha * FIXED_SIM_DT, FIXED_SIM_DT);
      const sinkY = h.dead && h.deathProgress > 0.65 ? (h.deathProgress - 0.65) * 2.5 : 0;
      rec.rig.root.position.set(pose.x, pose.y - sinkY, pose.z);
      rec.rig.root.rotation.y = pose.yaw;

      if (visible) {
        this.entityPosLookup.set(h.id, new THREE.Vector3(pose.x, pose.y, pose.z));
        updateRigAnimation(rec.rig, rec.animState, tSec, dt, {
          speed: h.dead ? 0 : h.currentSpeed,
          attack: h.attackAnimProgress,
          cast: h.castAnimProgress,
          slot: h.castAnimSlot,
          dead: h.dead ? h.deathProgress : 0,
          hit: h.hitFlash,
          stun: h.stunned,
        });
        if (!h.dead) {
          this.tmpShadowBuf.push({ x: pose.x, y: pose.y, z: pose.z, radius: 1.27 });
        }
      }

      // Hero ground aura & Fresnel arcane shield bubble
      if (rec.auraMesh) {
        const recalling = h.recallRemainingSec > 0.05;
        const showAura = visible && !h.dead && (h.id !== snapshot.playerId || recalling);
        rec.auraMesh.visible = showAura;
        if (showAura) {
          this.indicatorsVfx.placeFlat(rec.auraMesh, pose.x, pose.y + 0.18, pose.z, recalling ? 2.2 : 0.96, recalling ? 0.95 : 0.36, recalling ? tSec * 2 : tSec * 0.2);
        }
      }
      if (rec.shieldMesh) {
        const showShield = visible && !h.dead && h.shield > 0;
        rec.shieldMesh.visible = showShield;
        if (showShield) {
          rec.shieldMesh.scale.set(1.38, 1.62, 1.38);
          rec.shieldMesh.rotation.y = tSec;
          rec.shieldMesh.position.set(pose.x, pose.y + 1.4, pose.z);
          (rec.shieldMesh.material as THREE.MeshBasicMaterial).opacity = 0.56;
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
    const tSec = this.lastSnapshot?.timeSec || this.elapsedSec;
    for (let i = 0; i < minions.length; i++) {
      const m = minions[i]!;
      const gy = Math.max(0, this.topology.sampleGroundHeight(m.x, m.z));
      const team: TeamId = m.team === "vermilion" ? "vermilion" : "azure";
      const variantKey = `minion:${m.kind}:${team}`;
      let rec = this.unitActors.get(m.id);
      if (rec && (rec.kind !== m.kind || rec.variantKey !== variantKey)) {
        this.disposeActorRecord(rec);
        this.unitActors.delete(m.id);
        rec = undefined;
      }
      if (!rec) {
        const rig = this.modelLib.createMinionInstance(m.kind, team, !this.softwareRenderer);
        this.scene.add(rig.root);
        rec = {
          id: m.id,
          kind: m.kind,
          variantKey,
          isBoss: false,
          rig,
          animState: createRigAnimatorState(m.kind, 0),
          presentation: createPosePresentation({ x: m.x, y: gy, z: m.z, yaw: m.yaw }),
          auraMesh: null,
          shieldMesh: null,
          lastSeenFrame: this.frameCounter,
        };
        this.unitActors.set(m.id, rec);
      }

      rec.lastSeenFrame = this.frameCounter;
      const visible = m.visibleToPlayer && (!m.dead || m.deathProgress < 0.99);
      rec.rig.root.visible = visible;

      if (simStepped) {
        rec.presentation.capture({ x: m.x, y: gy, z: m.z, yaw: m.yaw });
      }
      const pose = rec.presentation.sample(alpha * FIXED_SIM_DT, FIXED_SIM_DT);
      const sinkY = m.dead && m.deathProgress > 0.65 ? (m.deathProgress - 0.65) * 2.5 : 0;
      rec.rig.root.position.set(pose.x, pose.y - sinkY, pose.z);
      rec.rig.root.rotation.y = pose.yaw;

      if (visible) {
        this.entityPosLookup.set(m.id, new THREE.Vector3(pose.x, pose.y, pose.z));
        updateRigAnimation(rec.rig, rec.animState, tSec, dt, {
          speed: m.dead ? 0 : m.currentSpeed,
          attack: m.attackAnimProgress,
          cast: m.castAnimProgress,
          slot: m.castAnimSlot,
          dead: m.dead ? m.deathProgress : 0,
          hit: m.hitFlash,
          stun: m.stunned,
        });
        if (!m.dead) {
          this.tmpShadowBuf.push({ x: pose.x, y: pose.y, z: pose.z, radius: m.kind === "guardian" ? 1.0 : 0.73 });
        }
      }
    }
  }

  private syncNeutrals(
    neutrals: readonly NeutralEntity[],
    simStepped: boolean,
    alpha: number,
    dt: number,
  ): void {
    if (!this.scene || !this.modelLib || !this.topology) return;
    const tSec = this.lastSnapshot?.timeSec || this.elapsedSec;
    for (let i = 0; i < neutrals.length; i++) {
      const n = neutrals[i]!;
      const gy = Math.max(0, this.topology.sampleGroundHeight(n.x, n.z));
      const variantKey = `beast:${n.neutralKind}`;
      let rec = this.unitActors.get(n.id);
      if (rec && (rec.kind !== "beast" || rec.variantKey !== variantKey)) {
        this.disposeActorRecord(rec);
        this.unitActors.delete(n.id);
        rec = undefined;
      }
      if (!rec) {
        const rig = this.modelLib.createNeutralInstance(n.neutralKind, !this.softwareRenderer);
        this.scene.add(rig.root);
        rec = {
          id: n.id,
          kind: "beast",
          variantKey,
          isBoss: n.isBoss,
          rig,
          animState: createRigAnimatorState("beast", n.neutralKind),
          presentation: createPosePresentation({ x: n.x, y: gy, z: n.z, yaw: n.yaw }),
          auraMesh: null,
          shieldMesh: null,
          lastSeenFrame: this.frameCounter,
        };
        this.unitActors.set(n.id, rec);
      }

      rec.lastSeenFrame = this.frameCounter;
      const visible = n.visibleToPlayer && (!n.dead || n.deathProgress < 0.99);
      rec.rig.root.visible = visible;

      if (simStepped) {
        rec.presentation.capture({ x: n.x, y: gy, z: n.z, yaw: n.yaw });
      }
      const pose = rec.presentation.sample(alpha * FIXED_SIM_DT, FIXED_SIM_DT);
      const sinkY = n.dead && n.deathProgress > 0.65 ? (n.deathProgress - 0.65) * 2.5 : 0;
      rec.rig.root.position.set(pose.x, pose.y - sinkY, pose.z);
      rec.rig.root.rotation.y = pose.yaw;

      if (visible) {
        this.entityPosLookup.set(n.id, new THREE.Vector3(pose.x, pose.y, pose.z));
        updateRigAnimation(rec.rig, rec.animState, tSec, dt, {
          speed: n.dead ? 0 : n.currentSpeed,
          attack: n.attackAnimProgress,
          cast: n.castAnimProgress,
          slot: n.castAnimSlot,
          dead: n.dead ? n.deathProgress : 0,
          hit: n.hitFlash,
          stun: n.stunned,
        });
        if (!n.dead) {
          this.tmpShadowBuf.push({
            x: pose.x,
            y: pose.y,
            z: pose.z,
            radius: n.isBoss ? 2.37 : 1.33,
          });
        }
      }
    }
  }

  private syncStructuresLookup(snapshot: RenderSnapshot): void {
    if (!this.topology) return;
    for (let i = 0; i < snapshot.towers.length; i++) {
      const t = snapshot.towers[i]!;
      const gy = Math.max(0, this.topology.sampleGroundHeight(t.x, t.z));
      this.entityPosLookup.set(t.id, new THREE.Vector3(t.x, gy, t.z));
      if (!t.dead) {
        this.tmpShadowBuf.push({ x: t.x, y: gy, z: t.z, radius: t.bodyRadius * 1.8 });
      }
    }
    for (let i = 0; i < snapshot.cores.length; i++) {
      const c = snapshot.cores[i]!;
      const gy = Math.max(0, this.topology.sampleGroundHeight(c.x, c.z));
      this.entityPosLookup.set(c.id, new THREE.Vector3(c.x, gy, c.z));
      if (!c.dead) {
        this.tmpShadowBuf.push({ x: c.x, y: gy, z: c.z, radius: c.bodyRadius * 1.8 });
      }
    }
  }

  private syncWards(
    snapshot: RenderSnapshot,
    simStepped: boolean,
    alpha: number,
    dt: number,
  ): void {
    if (!this.scene || !this.modelLib || !this.topology) return;
    const tSec = snapshot.timeSec || this.elapsedSec;
    for (let i = 0; i < snapshot.wards.length; i++) {
      const w = snapshot.wards[i]!;
      const gy = Math.max(0, this.topology.sampleGroundHeight(w.x, w.z));
      const team: TeamId = w.team === "vermilion" ? "vermilion" : "azure";
      const variantKey = `ward:${w.wardKind}:${team}`;
      let rec = this.unitActors.get(w.id);
      if (rec && (rec.kind !== "ward" || rec.variantKey !== variantKey)) {
        this.disposeActorRecord(rec);
        this.unitActors.delete(w.id);
        rec = undefined;
      }
      if (!rec) {
        const rig = this.modelLib.createWardInstance(w.wardKind, team, !this.softwareRenderer);
        this.scene.add(rig.root);
        rec = {
          id: w.id,
          kind: "ward",
          variantKey,
          isBoss: false,
          rig,
          animState: createRigAnimatorState("ward", w.wardKind === "ward_sentry" ? 1 : 0),
          presentation: createPosePresentation({ x: w.x, y: gy, z: w.z, yaw: w.yaw }),
          auraMesh: null,
          shieldMesh: null,
          lastSeenFrame: this.frameCounter,
        };
        this.unitActors.set(w.id, rec);
      }
      rec.lastSeenFrame = this.frameCounter;
      const visible = w.visibleToPlayer && !w.dead;
      rec.rig.root.visible = visible;
      if (simStepped) {
        rec.presentation.capture({ x: w.x, y: gy, z: w.z, yaw: w.yaw });
      }
      const pose = rec.presentation.sample(alpha * FIXED_SIM_DT, FIXED_SIM_DT);
      rec.rig.root.position.set(pose.x, pose.y, pose.z);
      if (visible) {
        this.entityPosLookup.set(w.id, new THREE.Vector3(pose.x, pose.y, pose.z));
        updateRigAnimation(rec.rig, rec.animState, tSec, dt, {
          speed: 0,
          attack: -1,
          cast: -1,
          slot: 0,
          dead: 0,
          hit: w.hitFlash,
          stun: false,
        });
        this.tmpShadowBuf.push({ x: pose.x, y: pose.y, z: pose.z, radius: 0.49 });
      }
    }
  }

  private syncRunes(snapshot: RenderSnapshot): void {
    if (!this.scene || !this.modelLib || !this.topology) return;
    for (let i = 0; i < snapshot.runes.length; i++) {
      const r = snapshot.runes[i]!;
      let entry = this.runeNodes.get(r.id);
      if (!entry) {
        const group = this.modelLib.createRuneMesh(r.color);
        this.scene.add(group);
        entry = { group, kind: r.kind, lastSeenFrame: this.frameCounter };
        this.runeNodes.set(r.id, entry);
      } else if (entry.kind !== r.kind) {
        // Reuse exact geometry & mesh, only re-tint color (zero WebGL geometry leak across rotations!)
        this.modelLib.updateRuneColor(entry.group, r.color);
        entry.kind = r.kind;
      }
      entry.lastSeenFrame = this.frameCounter;
      const runeVisible = r.active && (r.visibleToPlayer ?? true);
      entry.group.visible = runeVisible;
      const gy = Math.max(0, this.topology.sampleGroundHeight(r.x, r.z));
      entry.group.position.set(r.x, gy, r.z);
      if (runeVisible) {
        const crystal = entry.group.getObjectByName("runeCrystal");
        const ring = entry.group.getObjectByName("runeRing");
        if (crystal) {
          crystal.rotation.y = this.elapsedSec * 2.1;
          crystal.position.y = 1.05 + Math.sin(this.elapsedSec * 3.1 + r.id) * 0.14;
        }
        if (ring) {
          ring.rotation.z = -this.elapsedSec * 1.4;
        }
        this.tmpShadowBuf.push({ x: r.x, y: gy, z: r.z, radius: 0.62 });
      }
    }
  }

  private pruneStaleActors(): void {
    for (const [id, rec] of this.unitActors) {
      if (rec.lastSeenFrame !== this.frameCounter) {
        this.disposeActorRecord(rec);
        this.unitActors.delete(id);
      }
    }
    for (const [id, entry] of this.runeNodes) {
      if (entry.lastSeenFrame !== this.frameCounter) {
        this.modelLib?.disposeRuneInstance(entry.group);
        this.scene?.remove(entry.group);
        this.runeNodes.delete(id);
      }
    }
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    for (const rec of this.unitActors.values()) {
      rec.rig.dispose();
    }
    this.unitActors.clear();
    for (const entry of this.runeNodes.values()) {
      this.modelLib?.disposeRuneInstance(entry.group);
      this.scene?.remove(entry.group);
    }
    this.runeNodes.clear();

    this.indicatorsVfx?.dispose();
    this.arenaWorld?.dispose();
    this.modelLib?.dispose();
    this.worldOverlay?.dispose();
    this.textures?.dispose();
    if (this.ownsAudioSynth) {
      this.audioSynth.dispose();
    }

    if (this.renderer) {
      if (this.contextLostHandler) {
        this.renderer.domElement.removeEventListener("webglcontextlost", this.contextLostHandler);
        this.contextLostHandler = null;
      }
      this.renderer.dispose();
      if (this.ownsCanvas && this.renderer.domElement.parentElement) {
        this.renderer.domElement.parentElement.removeChild(this.renderer.domElement);
      }
    }

    this.afterRenderCallback = null;
    this.renderer = null;
    this.scene = null;
    this.camera = null;
    this.container = null;
  }
}

export function createRunespireRenderer(options?: RunespireRendererOptions): RunespireRenderer {
  return new RunespireRenderer(options);
}

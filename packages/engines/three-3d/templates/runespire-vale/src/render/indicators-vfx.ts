/**
 * Runespire Vale (圣符峡谷) — 1:1 Port of Original 15-Hero Bespoke VFX Engine (`Zv` + `Kv`)
 *
 * - Zero bulky 3D aim rings/planes (aim & target indicators are rendered as crisp slender 2D
 *   orthographic linework in `world-overlay.ts`, matching original `dm()`/`hm()`).
 * - Full 15-hero bespoke VFX (`u`, `d`, `M`):
 *   - 384×384 terrain-conforming 14×14 ground sigils (`ice`, `crack`, `leaf`, `cut`, `dawn`,
 *     `wave`, `wind`, `gear`, `wood`, `boltmark`, `clockface`, `bellseal`, `sunwheel`, `ink`,
 *     `plume`) + `warning`/`ally`/`rune`/`seal`/`arc`/`glow`
 *   - Hero-specific linear VFX: Soraya twin spinning sunblades, Bastian/Aurelia 5-wave arcs,
 *     Lucian dark ink brushstroke, Torvin jagged dual-layer lightning, Serina surging waves,
 *     Valerian lance + 4 trailing shards
 *   - Hero-specific AOE/field VFX: Lyra Q falling arrow rain, Kael dual spinning slash arcs,
 *     Aldric dawn light pillars, Garrick R 5-fireball barrage, Valerian/Oakveil spinning parry/thorn
 *     aura, Elara Q echo warning & ice burst, Elder Wyrm 0.8s red slam warning + crack + 12 shards
 */

import * as THREE from "three";
import { HEROES } from "../data/heroes.ts";
import type {
  MapTopology,
  ProjectileEntity,
  RunespireTheme,
  VfxEvent,
  ZoneEffectEntity,
} from "../types.ts";
import {
  HERO_DECAL_KEYS,
  getVfxDecalTexture,
  injectShieldRimShader,
  type RunespireTextureBundle,
} from "./textures.ts";

const PI = Math.PI;
const TAU = PI * 2;
const sin = Math.sin;
const cos = Math.cos;
const max = Math.max;
const min = Math.min;

function clamp01(v: number): number {
  return max(0, min(1, v));
}

export interface IndicatorsVfxHandle {
  readonly root: THREE.Group;
  makeShape(shape: string, color: number | string, opacity?: number): THREE.Mesh;
  recycleShape(shape: string, mesh: THREE.Mesh): void;
  placeFlat(
    mesh: THREE.Mesh,
    x: number,
    y: number,
    z: number,
    scale: number,
    opacity: number,
    rotZ?: number,
  ): void;
  spawnClickRipple(x: number, z: number, colorHex?: string): void;
  consumeVfxEvents(
    events: readonly VfxEvent[],
    playerTeamIsVermilion: boolean,
    playerId: number,
    entityPosLookup: ReadonlyMap<number, THREE.Vector3>,
  ): void;
  syncProjectilesAndZones(
    projectiles: readonly ProjectileEntity[],
    zones: readonly ZoneEffectEntity[],
    elapsedSec: number,
  ): void;
  update(dt: number, elapsedSec: number): void;
  clearActiveEffects(): void;
  dispose(): void;
}

interface ActiveFxEntry {
  readonly mesh: THREE.Mesh;
  readonly shape: string;
  readonly duration: number;
  readonly update: (mesh: THREE.Mesh, progress: number) => void;
  t: number;
}

const DECAL_SHAPE_SET = new Set<string>(["warning", "ally", ...HERO_DECAL_KEYS]);
const MAX_ACTIVE_FX = 148;

export function createIndicatorsVfx(
  scene: THREE.Scene,
  _theme: RunespireTheme,
  topology: MapTopology,
  _textures: RunespireTextureBundle,
): IndicatorsVfxHandle {
  const root = new THREE.Group();
  root.name = "RunespireBespokeVfx";
  scene.add(root);

  // Original `Pn(x, z)`: ground height conformal baseline
  const groundY = (x: number, z: number): number => max(0, topology.sampleGroundHeight(x, z));

  // Shared faceted octahedron shard geometry (exact facet shading from original `Zv`)
  const shardGeo = new THREE.OctahedronGeometry(1);
  {
    const pos = shardGeo.attributes.position as THREE.BufferAttribute;
    const cols: number[] = [];
    const facetShades = [1, 0.58, 0.36, 0.78, 0.72, 0.38, 0.29, 0.52];
    for (let i = 0; i < pos.count; i++) {
      const sh = facetShades[Math.floor(i / 3) % facetShades.length]!;
      cols.push(sh, sh, sh);
    }
    shardGeo.setAttribute("color", new THREE.Float32BufferAttribute(cols, 3));
  }

  const sharedGeos: Record<string, THREE.BufferGeometry> = {
    orb: new THREE.SphereGeometry(1, 28, 18),
    bolt: new THREE.SphereGeometry(1, 8, 6),
    shard: shardGeo,
    ring: new THREE.RingGeometry(0.944, 1, 64),
    flat: new THREE.PlaneGeometry(2, 2),
  };

  const freePool = new Map<string, THREE.Mesh[]>();
  const activeList: ActiveFxEntry[] = [];
  const createdMeshes: THREE.Mesh[] = [];
  const seenEventIds = new Set<number>();

  const getTextureForShape = (shape: string): THREE.Texture | null => {
    if (
      shape === "orb" ||
      shape === "bolt" ||
      shape === "shard" ||
      shape === "ring" ||
      shape === "flat"
    ) {
      return null;
    }
    return getVfxDecalTexture(shape);
  };

  // Unified pre-warmed terrain decal pool (zero runtime PlaneGeometry allocations!)
  const DECAL_POOL_KEY = "__terrain_decal__";
  const MAX_ACTIVE_DECALS = 24;
  {
    const decalBucket: THREE.Mesh[] = [];
    for (let i = 0; i < MAX_ACTIVE_DECALS; i++) {
      const mat = new THREE.MeshBasicMaterial({
        map: getVfxDecalTexture("warning"),
        transparent: true,
        depthWrite: false,
        side: THREE.DoubleSide,
        toneMapped: false,
      });
      const geo = new THREE.PlaneGeometry(2, 2, 14, 14).rotateX(-PI / 2);
      const mesh = new THREE.Mesh(geo, mat);
      mesh.renderOrder = 2;
      mesh.visible = false;
      root.add(mesh);
      createdMeshes.push(mesh);
      decalBucket.push(mesh);
    }
    freePool.set(DECAL_POOL_KEY, decalBucket);
  }

  // Original `l(shape, color, opacity)`
  function makeShape(shape: string, color: number | string, opacity = 1): THREE.Mesh {
    const isTerrainDecal = DECAL_SHAPE_SET.has(shape);
    const poolKey = isTerrainDecal ? DECAL_POOL_KEY : shape;
    let bucket = freePool.get(poolKey);
    if (!bucket) {
      bucket = [];
      freePool.set(poolKey, bucket);
    }
    let mesh = bucket.pop();
    if (!mesh) {
      const mat = new THREE.MeshBasicMaterial({
        map: getTextureForShape(shape),
        vertexColors: shape === "shard",
        transparent: true,
        depthWrite: false,
        side: THREE.DoubleSide,
        toneMapped: false,
      });
      if (shape === "orb") {
        mat.onBeforeCompile = injectShieldRimShader;
      }
      const geo = isTerrainDecal
        ? new THREE.PlaneGeometry(2, 2, 14, 14).rotateX(-PI / 2)
        : sharedGeos[shape] ?? sharedGeos.flat!;
      mesh = new THREE.Mesh(geo, mat);
      mesh.renderOrder = isTerrainDecal ? 2 : 5;
      root.add(mesh);
      createdMeshes.push(mesh);
    }
    mesh.rotation.set(0, 0, 0);
    mesh.position.set(0, 0, 0);
    mesh.scale.setScalar(1);
    mesh.visible = true;
    const mat = mesh.material as THREE.MeshBasicMaterial;
    if (isTerrainDecal) {
      mat.map = getTextureForShape(shape);
    }
    mat.color.set(color);
    mat.opacity = opacity;
    return mesh;
  }

  function recycleShape(shape: string, mesh: THREE.Mesh): void {
    mesh.visible = false;
    const poolKey = DECAL_SHAPE_SET.has(shape) ? DECAL_POOL_KEY : shape;
    let bucket = freePool.get(poolKey);
    if (!bucket) {
      bucket = [];
      freePool.set(poolKey, bucket);
    }
    if (!bucket.includes(mesh)) {
      bucket.push(mesh);
    }
  }

  // Original `c(shape, color, duration, updater, delay)`
  function spawnFx(
    shape: string,
    color: number | string,
    duration: number,
    updater: (mesh: THREE.Mesh, progress: number) => void,
    delay = 0,
  ): THREE.Mesh | null {
    const isDecal = DECAL_SHAPE_SET.has(shape);
    if (!isDecal && activeList.length >= MAX_ACTIVE_FX) return null;
    if (isDecal) {
      let decalCount = 0;
      for (let i = 0; i < activeList.length; i++) {
        if (DECAL_SHAPE_SET.has(activeList[i]!.shape)) decalCount += 1;
      }
      if (decalCount >= MAX_ACTIVE_DECALS) return null;
    }
    const mesh = makeShape(shape, color);
    mesh.visible = false;
    activeList.push({
      mesh,
      shape,
      duration: max(0.05, duration),
      update: updater,
      t: -delay,
    });
    return mesh;
  }

  // Original `f(mesh, x, y, z, scale, opacity, rotZ)`
  function placeFlat(
    mesh: THREE.Mesh,
    x: number,
    y: number,
    z: number,
    scale: number,
    opacity: number,
    rotZ = 0,
  ): void {
    mesh.position.set(x, y, z);
    mesh.rotation.set(-PI / 2, 0, rotZ);
    mesh.scale.set(scale, scale, 1);
    (mesh.material as THREE.MeshBasicMaterial).opacity = opacity;
  }

  // Original `p(x, z, color, radius, shape, duration, delay)`
  function spawnSplashRing(
    x: number,
    z: number,
    color: number | string,
    radius: number,
    shape = "ring",
    duration = 0.36,
    delay = 0,
  ): void {
    const gy = groundY(x, z);
    spawnFx(
      shape,
      color,
      duration,
      (m, u) => placeFlat(m, x, gy + 0.1, z, radius * (1 - (1 - u) ** 3 * 0.72), 0.95 * (1 - u * u), 0),
      delay,
    );
  }

  // Original `h(shape, x, z, radius, color, duration, alphaFn, delay)` — 14×14 terrain-conforming ground decal!
  function spawnTerrainDecal(
    shape: string,
    x: number,
    z: number,
    radius: number,
    color: number | string,
    duration: number,
    alphaFn: (u: number) => number,
    delay = 0,
  ): void {
    const mesh = spawnFx(
      shape,
      color,
      duration,
      (m, u) => {
        (m.material as THREE.MeshBasicMaterial).opacity = alphaFn(u);
      },
      delay,
    );
    if (!mesh) return;
    mesh.position.set(x, 0, z);
    mesh.scale.set(radius, 1, radius);
    const pos = mesh.geometry.attributes.position as THREE.BufferAttribute;
    for (let i = 0; i < pos.count; i++) {
      pos.setY(i, groundY(x + radius * pos.getX(i), z + radius * pos.getZ(i)) + 0.1);
    }
    pos.needsUpdate = true;
    mesh.geometry.computeBoundingSphere();
  }

  // Original `g(x, y, z, color, count, scale, delay)` — faceted shard burst
  function spawnShardBurst(
    x: number,
    y: number,
    z: number,
    color: number | string,
    count: number,
    scale = 1,
    delay = 0,
  ): void {
    for (let i = 0; i < count; i++) {
      const a = (TAU * (i + Math.random())) / count;
      const dist = (0.32 + 0.81 * Math.random()) * scale;
      const arcH = (0.21 + 0.5 * Math.random()) * scale;
      spawnFx(
        "shard",
        i % 3 ? color : 0xffeeaa,
        0.2 + Math.random() * 0.17,
        (m, u) => {
          m.position.set(
            x + cos(a) * dist * u,
            y + 4 * arcH * u * (1 - u) - u * 0.14,
            z + sin(a) * u * dist,
          );
          m.rotation.set(a, u * 4, a + u);
          m.scale.set(0.038 * scale, 0.21 * (1 - u) * scale, 0.038 * scale);
          (m.material as THREE.MeshBasicMaterial).opacity = 1 - u * u;
        },
        delay,
      );
    }
  }

  // Original `m(x, y, z, color, size, delay)` — soft radiant flash
  function spawnGlowFlash(
    x: number,
    y: number,
    z: number,
    color: number | string,
    size: number,
    delay = 0,
  ): void {
    spawnFx(
      "glow",
      color,
      0.2,
      (m, u) => {
        m.position.set(x, y, z);
        m.rotation.x = -0.9;
        m.scale.setScalar(size * (0.58 + 0.65 * u));
        (m.material as THREE.MeshBasicMaterial).opacity = 0.78 * (1 - u) ** 2;
      },
      delay,
    );
  }

  // Original `_(x0, z0, x1, z1, thick, color, duration, delay, jitter, opacity, yLift)` — segmented beam/lightning
  function spawnSegmentedBeam(
    x0: number,
    z0: number,
    x1: number,
    z1: number,
    thick: number,
    color: number | string,
    duration: number,
    delay = 0,
    jitter = 0,
    opacity = 0.8,
    yLift = 0.28,
  ): void {
    const dist = Math.hypot(x1 - x0, z1 - z0);
    if (dist < 0.04) return;
    const segs = max(1, Math.ceil(dist / 2));
    let px = x0;
    let pz = z0;
    for (let i = 1; i <= segs; i++) {
      const f = i / segs;
      const offset = i < segs ? jitter * sin(i * 7.55) * sin(f * PI) : 0;
      const nx = x0 + (x1 - x0) * f + (offset * (z1 - z0)) / dist;
      const nz = z0 + (z1 - z0) * f - (offset * (x1 - x0)) / dist;
      const mx = (px + nx) * 0.5;
      const mz = (pz + nz) * 0.5;
      const my = groundY(mx, mz) + yLift;
      const ang = Math.atan2(px - nx, nz - pz);
      const segLen = Math.hypot(nx - px, nz - pz);
      spawnFx(
        "shard",
        color,
        duration,
        (m, u) => {
          m.position.set(mx, my, mz);
          m.rotation.set(PI / 2, 0, ang);
          m.scale.set(thick * (1 - u * 0.55), segLen * 0.85, thick * 0.68);
          (m.material as THREE.MeshBasicMaterial).opacity = opacity * clamp01((1 - u) * 3);
        },
        delay,
      );
      px = nx;
      pz = nz;
    }
  }

  function heroDecalForIndex(heroIndex: number | null): string {
    if (heroIndex === null) return "seal";
    return HERO_DECAL_KEYS[((heroIndex % 15) + 15) % 15] ?? "seal";
  }

  // Original `u(ev, role, isHostile, color, alpha)` — 15-hero bespoke linear skill VFX!
  function emitLineCast(
    ev: VfxEvent,
    role: number,
    isHostile: boolean,
    color: string,
    alpha: number,
  ): void {
    const { x, z, fromX, fromZ, radius, durationSec } = ev;
    const dx = x - fromX;
    const dz = z - fromZ;
    const dist = Math.hypot(dx, dz) || 1;
    const borderCol = isHostile ? 0xff624e : 0xa1ecfb;

    // Slender corridor edge beams
    for (const side of [-1, 1] as const) {
      const ox = (side * radius * dz) / dist;
      const oz = (-side * radius * dx) / dist;
      spawnSegmentedBeam(fromX + ox, fromZ + oz, x + ox, z + oz, 0.09, borderCol, durationSec + 0.073, 0, 0, alpha);
    }

    if (role === 12) {
      // Soraya Q: twin counter-spinning golden sunblades!
      for (let k = 0; k < 2; k++) {
        spawnFx("arc", k ? 0xfff7bf : color, durationSec + 0.025, (m, u) => {
          const cx = fromX + dx * u;
          const cz = fromZ + dz * u;
          placeFlat(m, cx, groundY(cx, cz) + 0.94, cz, radius * 0.93, alpha * (1 - 0.4 * u), 12 * u + k * PI);
        });
      }
    } else if (role === 11 || role === 14) {
      // Bastian Q / Aurelia Q: 5-fan shockwave / sonic arcs!
      for (let k = -2; k <= 2; k++) {
        spawnFx("arc", color, durationSec + 0.128, (m, u) => {
          const st = clamp01(u * 1.27 - 0.09 * Math.abs(k));
          const cx = fromX + st * dx + (0.39 * k * radius * dz) / dist;
          const cz = fromZ + st * dz - (0.39 * k * radius * dx) / dist;
          placeFlat(
            m,
            cx,
            groundY(cx, cz) + 0.24 + 0.12 * Math.abs(k),
            cz,
            radius * 0.73,
            alpha * (1 - u * u),
            Math.atan2(-dz, dx) + 0.24 * k,
          );
        });
      }
    } else if (role === 13) {
      // Lucian W: dark ink brush-sweep + luminous highlight streak!
      spawnSegmentedBeam(fromX, fromZ, x, z, 0.59, 0x0b2225, 0.38, 0, 0.16, 0.94, 0.39);
      spawnSegmentedBeam(fromX, fromZ, x, z, 0.16, color, 0.3, 0.048, 0.11, 0.9, 0.64);
    } else if (role === 9) {
      // Torvin R: jagged dual-layer sky-splitting thunderbolt!
      spawnSegmentedBeam(fromX, fromZ, x, z, 0.29, color, 0.34, durationSec, 0.82, 1, 1.11);
      spawnSegmentedBeam(fromX, fromZ, x, z, 0.13, 0xe4faff, 0.33, durationSec, 0.77, 0.96, 1.21);
    } else {
      // Serina Q (4 surging wave arcs) / Valerian Q & R (piercing crimson lance + 4 shards)
      spawnSegmentedBeam(fromX, fromZ, x, z, 0.13, color, 0.2, durationSec * 0.51, 0, 0.74, 0.92);
      for (let k = 0; k < 4; k++) {
        spawnFx(role === 5 ? "arc" : "shard", color, durationSec + 0.12, (m, u) => {
          const st = clamp01(u * 1.25 - 0.055 * k);
          const cx = fromX + st * dx;
          const cz = fromZ + st * dz;
          const cy = groundY(cx, cz) + 0.55;
          if (role === 5) {
            placeFlat(m, cx, cy + k * 0.12, cz, radius * (0.94 - 0.061 * k), alpha * (1 - u * u), Math.atan2(-dz, dx));
          } else {
            m.position.set(cx, cy + 0.15 * k, cz);
            m.rotation.set(PI / 2, 0, Math.atan2(-dx, dz));
            m.scale.set(0.081, 1.88, 0.049);
            (m.material as THREE.MeshBasicMaterial).opacity = alpha * (1 - u * u);
          }
        });
      }
    }
    spawnShardBurst(x, groundY(x, z) + 0.72, z, color, 4, 1.4, durationSec);
  }

  // Original `d(ev, color, isOwn, isHostile, entityPosLookup)` — 15-hero bespoke AOE / jump / field cast VFX!
  function emitAreaOrJumpCast(
    ev: VfxEvent,
    color: string,
    isOwn: boolean,
    isHostile: boolean,
    entityPosLookup: ReadonlyMap<number, THREE.Vector3>,
  ): void {
    const role = ev.heroIndex ?? 0;
    const slot = ev.slotIndex ?? 0;
    const { x, z, fromX, fromZ, durationSec } = ev;
    const heroDef = HEROES[role];
    const rad = ev.radius || heroDef?.skills[slot as 0 | 1 | 2 | 3]?.radius || 2.5;
    const isUlt = slot === 3;
    const gy = groundY(x, z);
    const isWJump = slot === 1 && Boolean(ev.isJump);
    const dist = Math.hypot(x - fromX, z - fromZ);
    const alpha = isOwn ? 1 : isHostile ? 0.82 : 0.53;

    if (ev.isLine) {
      emitLineCast(ev, role, isHostile, color, alpha);
      return;
    }

    // Torvin W: delayed lightning warning decal at origin
    if (role === 9 && slot === 1) {
      spawnTerrainDecal(
        isHostile ? "warning" : "ally",
        fromX,
        fromZ,
        rad,
        isHostile ? 0xff664c : color,
        0.68,
        (u) => alpha * (0.45 + 0.49 * u),
      );
    }

    // In-flight projectile/dash streak for casts travelling > 1m
    if (dist > 1) {
      const startY = groundY(fromX, fromZ) + (isWJump ? 1 : 1.5);
      const flatFlight = isWJump || role === 3 || role === 1;
      spawnFx("shard", color, durationSec, (m, u) => {
        const cy = startY + (gy + 0.27 - startY) * u + (flatFlight ? 0 : 0.8 * sin(u * PI));
        m.position.set(fromX + (x - fromX) * u, cy, fromZ + (z - fromZ) * u);
        m.rotation.set(PI / 2, 0, Math.atan2(fromX - x, fromZ - z));
        m.scale.set(0.095, min(dist * 0.32, flatFlight ? 2.5 : 0.69), 0.095);
        (m.material as THREE.MeshBasicMaterial).opacity = alpha * sin(u * PI);
      });
    }

    if (isWJump) {
      spawnSplashRing(fromX, fromZ, color, 0.9, "ring", 0.24);
      spawnShardBurst(x, gy + 0.21, z, color, 4, 0.82);
      return;
    }

    const isSupportField =
      (role === 4 && slot === 1 && ev.buildIndex !== 1) ||
      (role === 8 && slot === 3) ||
      role === 14 ||
      (role === 10 && slot === 1);

    // Garrick R barrage / Serina W tidepool persistent ground sigil
    if ((role === 7 && isUlt) || (role === 5 && slot === 1)) {
      const fieldDur = role === 7 ? 2.17 : 3.4;
      spawnTerrainDecal(
        isHostile ? "warning" : "ally",
        x,
        z,
        rad,
        isHostile ? 0xff664c : color,
        fieldDur,
        (u) => alpha * 0.65 * clamp01((1 - u) * 3),
      );
      spawnTerrainDecal(
        heroDecalForIndex(role),
        x,
        z,
        rad,
        color,
        fieldDur,
        (u) => alpha * 0.4 * clamp01((1 - u) * 3),
      );
      return;
    }

    // Valerian W parry / Oakveil W thorns spinning aura following caster
    if ((role === 6 && slot === 1) || (role === 8 && slot === 1)) {
      spawnFx("arc", color, role === 6 ? 1.6 : 2.65, (m, u) => {
        const pos = entityPosLookup.get(ev.sourceId);
        const cx = pos ? pos.x : x;
        const cz = pos ? pos.z : z;
        placeFlat(m, cx, groundY(cx, cz) + 0.55, cz, 1.42, alpha * 0.86 * (1 - u * u), u * TAU * 1.4);
      });
      return;
    }

    // Warning / ally ground ring + Elara Q build-0 delayed echo warning ring
    if (!isSupportField) {
      const ringCol = isHostile ? 0xff664c : isOwn ? 0x9de9ff : 0x58cfcf;
      if (role === 0 && slot === 0 && ev.buildIndex === 0) {
        spawnTerrainDecal(
          isHostile ? "warning" : "ally",
          x,
          z,
          rad,
          ringCol,
          0.65,
          (u) => alpha * (0.32 + 0.62 * u * u),
          durationSec,
        );
      }
      spawnTerrainDecal(
        isHostile ? "warning" : "ally",
        x,
        z,
        rad,
        ringCol,
        durationSec + 0.13,
        (u) => {
          const rem = (durationSec + 0.13) * (1 - u);
          return alpha * clamp01(rem / 0.13) * (0.77 + 0.23 * clamp01(1 - (rem - 0.13) / max(0.05, durationSec)));
        },
      );
    }

    // Hero bespoke hand-painted 384×384 sigil decal + glow flash on impact!
    spawnTerrainDecal(
      heroDecalForIndex(role),
      x,
      z,
      rad,
      isSupportField ? 0x77eeac : color,
      isUlt ? 0.62 : 0.4,
      (u) => alpha * 0.89 * (1 - u * u),
      durationSec,
    );
    spawnGlowFlash(x, gy + 0.38, z, color, isUlt ? 1.8 : 1.22, durationSec);

    // Hero-specific 3D eruption burst: Lyra falling arrow rain, Kael dual slash arcs, Aldric pillars, radial spikes
    const isArrowRain = role === 2 && slot === 0;
    const count = isOwn || isHostile ? (isUlt ? 10 : 6) : 4;
    for (let k = 0; k < count; k++) {
      const a = (TAU * (k + Math.random() * 0.38)) / count;
      const distFrac = isArrowRain ? 0.3 + Math.random() * 0.54 : 0.77 + 0.115 * Math.random();
      const px = x + cos(a) * rad * distFrac;
      const pz = z + sin(a) * rad * distFrac;
      const py = groundY(px, pz);
      const ht = (0.6 + Math.random() * 0.42) * (isUlt ? 1.37 : 0.84);

      if (isArrowRain) {
        spawnFx("shard", color, durationSec + 0.13, (m, u) => {
          const fall = clamp01(1 - (u * (durationSec + 0.13)) / max(0.05, durationSec)) * 3.6;
          m.position.set(px + 0.29 * fall, py + fall + 0.38, pz - 0.18 * fall);
          m.rotation.set(-0.18, 0, -0.29);
          m.scale.set(0.044, 0.55, 0.044);
          (m.material as THREE.MeshBasicMaterial).opacity = alpha * clamp01((1 - u) * 4);
        });
      } else if (role === 3) {
        if (k >= 2) break;
        spawnFx(
          "arc",
          color,
          0.26,
          (m, u) => placeFlat(m, x, gy + 0.47, z, rad * (0.7 + 0.31 * u), alpha * (1 - u * u), k * PI + u * 1.8),
          durationSec * 0.44,
        );
      } else {
        const thick = role === 4 ? 0.037 : role === 2 ? 0.093 : role === 0 ? 0.15 : 0.19;
        spawnFx(
          "shard",
          k % 3 ? color : 0xfff0aa,
          isUlt ? 0.48 : 0.32,
          (m, u) => {
            const lift = role === 4 ? u * 1.8 : sin(Math.sqrt(u) * PI);
            m.position.set(px, py + ht * lift * 0.53, pz);
            m.scale.set(thick * (1 - u * 0.65), ht * (role === 4 ? 0.42 : 0.78 * lift), thick * (1 - u * 0.65));
            m.rotation.set(role === 4 ? 0 : 0.42 * sin(a), 0, role === 4 ? 0 : -0.42 * cos(a));
            (m.material as THREE.MeshBasicMaterial).opacity = alpha * (1 - u * u);
          },
          durationSec + 0.045 * Math.random(),
        );
      }
    }
  }

  // Original `M(ev)` — full event dispatcher
  function emitVfxEvent(
    ev: VfxEvent,
    playerTeamIsVermilion: boolean,
    playerId: number,
    entityPosLookup: ReadonlyMap<number, THREE.Vector3>,
  ): void {
    const gy = groundY(ev.x, ev.z);
    const isHeroSrc = ev.heroIndex !== null;
    const isOwn = ev.sourceId === playerId;
    const isPlayerInvolved = isOwn || ev.targetId === playerId;
    const isHostile =
      ev.team !== "neutral" && (ev.team === "vermilion") !== playerTeamIsVermilion;
    const col =
      ev.colorHex ||
      (isHeroSrc ? HEROES[ev.heroIndex! % HEROES.length]?.visual.glowHex : undefined) ||
      (ev.team === "vermilion" ? "#ff8451" : "#72e5f0");
    const decal = heroDecalForIndex(ev.heroIndex);

    switch (ev.kind) {
      case "cast":
        emitAreaOrJumpCast(ev, col, isOwn, isHostile, entityPosLookup);
        return;

      case "field": {
        const rad = max(1, ev.radius || 3.5);
        const dur = max(0.2, ev.durationSec || 2);
        spawnTerrainDecal(
          isHostile ? "warning" : "ally",
          ev.x,
          ev.z,
          rad,
          isHostile ? 0xff7349 : col,
          dur,
          (u) => (0.56 + 0.31 * u) * clamp01((1 - u) * 12),
        );
        spawnTerrainDecal(
          decal,
          ev.x,
          ev.z,
          rad,
          col,
          dur,
          (u) => (0.23 + 0.32 * u) * clamp01((1 - u) * 12),
        );
        return;
      }

      case "beam":
        if (Math.hypot(ev.x - ev.fromX, ev.z - ev.fromZ) < 0.03) {
          spawnGlowFlash(ev.x, gy + 1, ev.z, col, 1.2);
          return;
        }
        spawnSegmentedBeam(
          ev.fromX,
          ev.fromZ,
          ev.x,
          ev.z,
          ev.heroIndex === 9 ? 0.123 : 0.25,
          col,
          0.235,
          0,
          ev.heroIndex === 9 ? 0.35 : 0.05,
          0.96,
          1.28,
        );
        spawnGlowFlash(ev.x, gy + 0.64, ev.z, col, 1.27);
        return;

      case "slam":
      case "item": {
        const isSlam = ev.kind === "slam";
        const rad = ev.radius || 1.31;
        const dur = ev.durationSec || 0.12;
        const bCol = isSlam ? 0xff774a : isHostile ? 0xff8761 : 0xffdb79;
        if (rad > 2.25) {
          spawnTerrainDecal(isSlam || isHostile ? "warning" : "ally", ev.x, ev.z, rad, bCol, dur + 0.08, () => 0.88);
        }
        if (isSlam || ev.itemEffectKey === "meteor") {
          spawnTerrainDecal("crack", ev.x, ev.z, rad, bCol, 0.46, (u) => 0.86 * (1 - u * u), dur);
          spawnShardBurst(ev.x, gy + 0.4, ev.z, bCol, 12, 2.9, dur);
        } else if (ev.itemEffectKey === "blink") {
          spawnSegmentedBeam(ev.fromX, ev.fromZ, ev.x, ev.z, 0.156, bCol, 0.26);
        }
        spawnSplashRing(ev.x, ev.z, bCol, rad, "seal", 0.33, dur);
        return;
      }

      case "pulse":
      case "parry": {
        const rad = max(0.8, ev.radius || 2.5);
        const pCol = ev.heroIndex === 5 && ev.slotIndex === 1 ? 0x6cffe7 : col;
        // Garrick R: 5 falling fiery meteors per barrage wave!
        if (ev.heroIndex === 7) {
          for (let k = 0; k < 5; k++) {
            const ox = sin((k * TAU) / 5) * rad * 0.65;
            const oz = cos((k * TAU) / 5) * rad * 0.65;
            spawnFx("shard", k % 2 ? 0xff7231 : 0xffde90, 0.21, (m, u) => {
              m.position.set(ev.x + ox + u - 0.9, gy + 5 * (1 - u), ev.z + oz);
              m.rotation.z = 0.22;
              m.scale.set(0.16, 1.05, 0.16);
              (m.material as THREE.MeshBasicMaterial).opacity = 1 - u * u;
            });
          }
        }
        spawnTerrainDecal(decal, ev.x, ev.z, rad, pCol, 0.36, (u) => (isOwn ? 0.81 : 0.57) * (1 - u * u));
        spawnGlowFlash(ev.x, gy + 0.4, ev.z, pCol, 1.45);
        return;
      }

      case "ward":
      case "summon":
      case "rune":
      case "buyback":
      case "rebirth":
        spawnSplashRing(ev.x, ev.z, 0xffde90, 1.24, "seal", 0.54);
        spawnShardBurst(ev.x, gy + 0.38, ev.z, col, 6, 1.22);
        return;

      case "echo":
      case "frost_trail": {
        const isTrail = ev.kind === "frost_trail";
        spawnTerrainDecal("ice", ev.x, ev.z, max(1.2, ev.radius), col, isTrail ? 0.94 : 0.38, (u) => 0.92 * (1 - u * u));
        spawnShardBurst(ev.x, gy + 0.26, ev.z, col, 7, 1.45);
        spawnGlowFlash(ev.x, gy + 0.35, ev.z, col, 1.45);
        return;
      }

      case "attack": {
        const sx = ev.fromX;
        const sz = ev.fromZ;
        const lift =
          ev.sourceKind === "hero"
            ? 1.5
            : ev.sourceKind === "core"
              ? 3.6
              : ev.sourceKind === "tower"
                ? 3.5
                : 0.88;
        const startY = groundY(sx, sz) + lift;
        const dist = Math.hypot(ev.x - sx, ev.z - sz);
        const isRanged = dist > 3.6 || ev.sourceKind === "tower" || ev.sourceKind === "core" || ev.sourceKind === "ranged" || ev.sourceKind === "turret";
        if (isRanged) {
          const szBolt = ev.sourceKind === "ranged" ? 0.106 : 0.168;
          const dur = max(0.16, ev.durationSec || 0.25);
          for (let k = 0; k < 2; k++) {
            spawnFx(k ? "glow" : "bolt", k ? col : 0xfffaeb, dur, (m, u) => {
              const p = clamp01((u - 0.18) / 0.82 - 0.062 * k);
              const liveTarget = ev.targetId !== null ? entityPosLookup.get(ev.targetId) : undefined;
              const tx = liveTarget ? liveTarget.x : ev.x;
              const tz = liveTarget ? liveTarget.z : ev.z;
              const ty = groundY(tx, tz) + 1;
              m.position.set(
                sx + (tx - sx) * p,
                startY + (ty - startY) * p + sin(PI * p) * 0.54,
                sz + (tz - sz) * p,
              );
              m.rotation.x = -0.85;
              m.scale.setScalar(szBolt * (k ? 4.4 : 0.87));
              (m.material as THREE.MeshBasicMaterial).opacity = u < 0.16 ? 0 : k ? 0.7 : 0.95;
            });
          }
        } else if (isHeroSrc || isPlayerInvolved) {
          const ang = Math.atan2(sz - ev.z, ev.x - sx);
          spawnFx(
            "arc",
            ev.isCrit ? 0xffe46b : col,
            0.19,
            (m, u) =>
              placeFlat(
                m,
                sx,
                startY - 0.19,
                sz,
                isHeroSrc ? 2.05 : 1.08,
                sin(u * PI) * (isOwn ? 0.88 : 0.55),
                ang - 1 + u * 1.8,
              ),
            0.082,
          );
        }
        return;
      }

      case "hit":
        if (isPlayerInvolved || (isHeroSrc && ev.targetKind === "hero")) {
          const hy = gy + (ev.targetKind === "hero" ? 1.22 : 0.84);
          const hCol =
            (ev.absorbed ?? 0) > 0
              ? 0x89e2ff
              : ev.targetId === playerId
                ? 0xff764f
                : ev.isCrit
                  ? 0xffcd68
                  : col;
          spawnGlowFlash(ev.x, hy, ev.z, hCol, ev.isCrit ? 1.36 : 0.89);
          if (isPlayerInvolved) {
            spawnShardBurst(ev.x, hy, ev.z, hCol, ev.isCrit ? 7 : 3, ev.isCrit ? 1.18 : 0.78);
          }
        }
        return;

      case "death":
      case "kill": {
        const major = Boolean(ev.isMajorUnit);
        if (major || isOwn) {
          spawnShardBurst(ev.x, gy + 0.31, ev.z, col, major ? 11 : 4, major ? 1.9 : 1);
        }
        if (major) {
          spawnSplashRing(ev.x, ev.z, col, 2.3, "ring", 0.41);
        }
        return;
      }

      case "heal":
        if (ev.targetId === playerId) {
          spawnGlowFlash(ev.x, gy + 0.48, ev.z, 0x6cfcb1, 1.21);
        }
        return;

      case "level_up":
      case "spawn":
        if (isPlayerInvolved) {
          spawnSplashRing(ev.x, ev.z, 0xffdd87, 1.55, "seal", 0.69);
          spawnShardBurst(ev.x, gy, ev.z, 0xffcf4e, 7, 1.48);
        }
        return;

      case "recall":
        spawnSplashRing(ev.x, ev.z, 0x7be0ff, 1.5, "seal", 0.55);
        return;

      case "miss":
        spawnSplashRing(ev.x, ev.z, 0xd4dbe6, 0.75, "ring", 0.25);
        return;
    }
  }

  return {
    root,
    makeShape,
    recycleShape,
    placeFlat,

    spawnClickRipple(x, z, colorHex = "#5AB8FF"): void {
      spawnSplashRing(x, z, colorHex, 1.15, "ring", 0.32);
    },

    consumeVfxEvents(events, playerTeamIsVermilion, playerId, entityPosLookup): void {
      for (let i = 0; i < events.length; i++) {
        const ev = events[i]!;
        if (seenEventIds.has(ev.id)) continue;
        seenEventIds.add(ev.id);
        if (seenEventIds.size > 600) {
          const oldest = seenEventIds.values().next().value;
          if (oldest !== undefined) seenEventIds.delete(oldest);
        }
        emitVfxEvent(ev, playerTeamIsVermilion, playerId, entityPosLookup);
      }
    },

    syncProjectilesAndZones(): void {
      // All projectiles & persistent ground zones are rendered directly via pooled `Zv` events
    },

    update(dt): void {
      for (let i = activeList.length - 1; i >= 0; i--) {
        const entry = activeList[i]!;
        entry.t += dt;
        if (entry.t >= entry.duration) {
          recycleShape(entry.shape, entry.mesh);
          activeList.splice(i, 1);
          continue;
        }
        if (entry.t >= 0) {
          entry.mesh.visible = true;
          entry.update(entry.mesh, entry.t / entry.duration);
        }
      }
    },

    clearActiveEffects(): void {
      for (let i = activeList.length - 1; i >= 0; i--) {
        const entry = activeList[i]!;
        recycleShape(entry.shape, entry.mesh);
      }
      activeList.length = 0;
      seenEventIds.clear();
    },

    dispose(): void {
      for (let i = 0; i < createdMeshes.length; i++) {
        const m = createdMeshes[i]!;
        (m.material as THREE.Material).dispose();
        if (!Object.values(sharedGeos).includes(m.geometry)) {
          m.geometry.dispose();
        }
      }
      for (const geo of Object.values(sharedGeos)) {
        geo.dispose();
      }
      activeList.length = 0;
      freePool.clear();
      seenEventIds.clear();
      root.removeFromParent();
    },
  };
}

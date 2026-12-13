/**
 * Runespire Vale (圣符峡谷) — 384×384 Painted Ground Decals, Pooled VFX Engine & 3D Aim Wheel
 *
 * Combines:
 * 1. 100% faithful port of the original `Zv()` pooled VFX engine:
 *    - Terrain-conforming 14×14 ground decal quads for all 15 champion sigils (`ice`, `crack`,
 *      `leaf`, `cut`, `dawn`, `wave`, `wind`, `gear`, `wood`, `boltmark`, `clockface`, `bellseal`,
 *      `sunwheel`, `ink`, `plume`) + `warning`/`ally`/`rune`/`seal`/`arc`/`glow`
 *    - Faceted octahedron `shard` bursts, jagged lightning/beam segments, curved sword `arc` slashes,
 *      glowing ranged bolts, shockwave rings, and Fresnel arcane `orb` shields
 * 2. High-craft 3D Ground Skill Wheel Aim Indicators (`@pressmake/three-runtime`):
 *    - Luminous sapphire-gold directional arrow, AOE rune circle + spinning arcane sigil,
 *      cone telegraph, unit target-lock reticle, and instant blood-crimson Cancel Zone alert
 */

import * as THREE from "three";
import { createGroundSkillIndicators, type GroundSkillIndicatorsHandle } from "@pressmake/three-runtime";
import { HEROES } from "../data/heroes.ts";
import type {
  ActiveAimPreview,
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
  placeFlat(mesh: THREE.Mesh, x: number, y: number, z: number, scale: number, opacity: number, rotZ?: number): void;
  updateAimPreview(
    preview: ActiveAimPreview | null,
    entityPosLookup: ReadonlyMap<number, THREE.Vector3>,
    elapsedSec: number,
  ): void;
  updateTargetLockRing(
    targetId: number | null,
    targetRadius: number,
    entityPosLookup: ReadonlyMap<number, THREE.Vector3>,
    elapsedSec: number,
  ): void;
  spawnClickRipple(x: number, z: number, colorHex?: string): void;
  consumeVfxEvents(events: readonly VfxEvent[], playerTeamIsVermilion: boolean, playerId: number): void;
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
const MAX_PROJECTILES = 64;
const MAX_ZONES = 28;

export function createIndicatorsVfx(
  scene: THREE.Scene,
  theme: RunespireTheme,
  topology: MapTopology,
  textures: RunespireTextureBundle,
): IndicatorsVfxHandle {
  const root = new THREE.Group();
  root.name = "RunespireIndicatorsAndVfx";
  scene.add(root);

  const groundY = (x: number, z: number): number => max(0.025, topology.sampleGroundHeight(x, z)) + 0.135;

  // -------------------------------------------------------------------------
  // 1. Shared Primitives & 384×384 Painted VFX Pool (`Zv`)
  // -------------------------------------------------------------------------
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

  const getTextureForShape = (shape: string): THREE.Texture | null => {
    if (shape === "orb" || shape === "bolt" || shape === "shard" || shape === "ring" || shape === "flat") {
      return null;
    }
    return getVfxDecalTexture(shape);
  };

  function makeShape(shape: string, color: number | string, opacity = 1): THREE.Mesh {
    let bucket = freePool.get(shape);
    if (!bucket) {
      bucket = [];
      freePool.set(shape, bucket);
    }
    let mesh = bucket.pop();
    if (!mesh) {
      const isTerrainDecal = DECAL_SHAPE_SET.has(shape);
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
    mat.color.set(color);
    mat.opacity = opacity;
    return mesh;
  }

  function spawnFx(
    shape: string,
    color: number | string,
    duration: number,
    updater: (mesh: THREE.Mesh, progress: number) => void,
    delay = 0,
  ): THREE.Mesh | null {
    if (activeList.length >= MAX_ACTIVE_FX && !DECAL_SHAPE_SET.has(shape)) return null;
    const mesh = makeShape(shape, color);
    mesh.visible = false;
    activeList.push({ mesh, shape, duration: max(0.06, duration), update: updater, t: -delay });
    return mesh;
  }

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
          m.position.set(x + cos(a) * dist * u, y + 4 * arcH * u * (1 - u) - u * 0.14, z + sin(a) * u * dist);
          m.rotation.set(a, u * 4, a + u);
          m.scale.set(0.038 * scale, 0.21 * (1 - u) * scale, 0.038 * scale);
          (m.material as THREE.MeshBasicMaterial).opacity = 1 - u * u;
        },
        delay,
      );
    }
  }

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

  const seenEventIds = new Set<number>();

  function emitVfxEvent(ev: VfxEvent, playerTeamIsVermilion: boolean, playerId: number): void {
    const gy = groundY(ev.x, ev.z);
    const isHostile =
      ev.team !== "neutral" && (ev.team === "vermilion") !== playerTeamIsVermilion;
    const isOwn = ev.sourceId === playerId;
    const col =
      ev.colorHex ||
      (ev.heroIndex !== null ? HEROES[ev.heroIndex % HEROES.length]?.visual.glowHex : undefined) ||
      (ev.team === "vermilion" ? "#ff7648" : "#6ce2ff");
    const alphaScale = isOwn ? 1 : isHostile ? 0.84 : 0.58;
    const decal = heroDecalForIndex(ev.heroIndex);
    const rad = max(1.1, ev.radius || 2.4);
    const dur = max(0.16, ev.durationSec || 0.35);

    switch (ev.kind) {
      case "cast": {
        if (ev.isLine) {
          const dx = ev.x - ev.fromX;
          const dz = ev.z - ev.fromZ;
          const dist = Math.hypot(dx, dz) || 1;
          const borderCol = isHostile ? 0xff5a40 : 0x72e2ff;
          for (const side of [-1, 1] as const) {
            const ox = (side * rad * 0.5 * dz) / dist;
            const oz = (-side * rad * 0.5 * dx) / dist;
            spawnSegmentedBeam(ev.fromX + ox, ev.fromZ + oz, ev.x + ox, ev.z + oz, 0.09, borderCol, dur + 0.08, 0, 0, alphaScale);
          }
          if (ev.heroIndex === 9) {
            spawnSegmentedBeam(ev.fromX, ev.fromZ, ev.x, ev.z, 0.28, col, 0.34, dur * 0.25, 0.82, 1, 1.1);
            spawnSegmentedBeam(ev.fromX, ev.fromZ, ev.x, ev.z, 0.13, 0xe4faff, 0.33, dur * 0.25, 0.77, 0.96, 1.2);
          } else if (ev.heroIndex === 12) {
            for (let k = 0; k < 2; k++) {
              spawnFx("arc", k ? 0xfff8bf : col, dur + 0.04, (m, u) => {
                const cx = ev.fromX + dx * u;
                const cz = ev.fromZ + dz * u;
                placeFlat(m, cx, groundY(cx, cz) + 0.94, cz, rad * 0.93, alphaScale * (1 - 0.4 * u), 12 * u + k * PI);
              });
            }
          } else {
            spawnSegmentedBeam(ev.fromX, ev.fromZ, ev.x, ev.z, 0.15, col, 0.24, 0, 0.08, 0.82, 0.92);
            for (let k = 0; k < 4; k++) {
              spawnFx(ev.heroIndex === 5 ? "arc" : "shard", col, dur + 0.12, (m, u) => {
                const st = clamp01(u * 1.25 - 0.055 * k);
                const cx = ev.fromX + st * dx;
                const cz = ev.fromZ + st * dz;
                const cy = groundY(cx, cz) + 0.55;
                if (ev.heroIndex === 5) {
                  placeFlat(m, cx, cy + k * 0.12, cz, rad * (0.94 - 0.061 * k), alphaScale * (1 - u * u), Math.atan2(-dz, dx));
                } else {
                  m.position.set(cx, cy + 0.15 * k, cz);
                  m.rotation.set(PI / 2, 0, Math.atan2(-dx, dz));
                  m.scale.set(0.081, 1.88, 0.049);
                  (m.material as THREE.MeshBasicMaterial).opacity = alphaScale * (1 - u * u);
                }
              });
            }
          }
          spawnShardBurst(ev.x, gy + 0.72, ev.z, col, 4, 1.35, dur * 0.5);
          break;
        }

        if (ev.isJump) {
          spawnSplashRing(ev.fromX, ev.fromZ, col, 1.0, "ring", 0.24);
          spawnShardBurst(ev.x, gy + 0.25, ev.z, col, 5, 0.9);
          break;
        }

        const isUlt = ev.slotIndex === 3;
        const ringCol = isHostile ? 0xff5a40 : isOwn ? 0x7be0ff : 0x56c8df;
        spawnTerrainDecal(isHostile ? "warning" : "ally", ev.x, ev.z, rad, ringCol, dur + 0.14, (u) => alphaScale * clamp01((1 - u) * 3) * 0.85);
        spawnTerrainDecal(decal, ev.x, ev.z, rad, col, isUlt ? 0.68 : 0.46, (u) => alphaScale * 0.9 * (1 - u * u), dur * 0.2);
        spawnGlowFlash(ev.x, gy + 0.38, ev.z, col, isUlt ? 1.85 : 1.25, dur * 0.2);

        const spikes = isOwn || isHostile ? (isUlt ? 10 : 6) : 4;
        for (let k = 0; k < spikes; k++) {
          const a = (TAU * (k + Math.random() * 0.38)) / spikes;
          const px = ev.x + cos(a) * rad * (0.76 + 0.12 * Math.random());
          const pz = ev.z + sin(a) * rad * (0.76 + 0.12 * Math.random());
          const py = groundY(px, pz);
          const ht = (0.6 + Math.random() * 0.42) * (isUlt ? 1.37 : 0.84);
          spawnFx(
            "shard",
            k % 3 ? col : 0xfff0aa,
            isUlt ? 0.48 : 0.32,
            (m, u) => {
              const sVal = sin(Math.sqrt(u) * PI);
              m.position.set(px, py + ht * sVal * 0.53, pz);
              m.scale.set(0.15 * (1 - u * 0.65), ht * 0.78 * sVal, 0.15 * (1 - u * 0.65));
              m.rotation.set(0.42 * sin(a), 0, -0.42 * cos(a));
              (m.material as THREE.MeshBasicMaterial).opacity = alphaScale * (1 - u * u);
            },
            dur * 0.2 + 0.045 * Math.random(),
          );
        }
        break;
      }

      case "field":
        spawnTerrainDecal(isHostile ? "warning" : "ally", ev.x, ev.z, rad, isHostile ? 0xff6b49 : col, dur, (u) => (0.56 + 0.31 * u) * clamp01((1 - u) * 12));
        spawnTerrainDecal(decal, ev.x, ev.z, rad, col, dur, (u) => (0.24 + 0.34 * u) * clamp01((1 - u) * 12));
        break;

      case "beam":
        if (Math.hypot(ev.x - ev.fromX, ev.z - ev.fromZ) < 0.05) {
          spawnGlowFlash(ev.x, gy + 1.0, ev.z, col, 1.2);
        } else {
          spawnSegmentedBeam(ev.fromX, ev.fromZ, ev.x, ev.z, ev.heroIndex === 9 ? 0.13 : 0.25, col, 0.24, 0, ev.heroIndex === 9 ? 0.35 : 0.05, 0.96, 1.28);
          spawnGlowFlash(ev.x, gy + 0.64, ev.z, col, 1.27);
        }
        break;

      case "slam":
      case "item": {
        const isSlam = ev.kind === "slam";
        const bCol = isSlam ? 0xff6e4a : isHostile ? 0xff8248 : 0xffd86e;
        if (rad > 2.2) {
          spawnTerrainDecal(isSlam || isHostile ? "warning" : "ally", ev.x, ev.z, rad, bCol, dur + 0.1, () => 0.85);
        }
        if (isSlam || ev.itemEffectKey === "meteor") {
          spawnTerrainDecal("crack", ev.x, ev.z, rad, bCol, 0.5, (u) => 0.88 * (1 - u * u), dur * 0.35);
          spawnShardBurst(ev.x, gy + 0.4, ev.z, bCol, 12, 2.7, dur * 0.35);
        } else if (ev.itemEffectKey === "blink") {
          spawnSegmentedBeam(ev.fromX, ev.fromZ, ev.x, ev.z, 0.16, bCol, 0.26);
        }
        spawnSplashRing(ev.x, ev.z, bCol, rad, "seal", 0.34, dur * 0.2);
        break;
      }

      case "pulse":
      case "parry":
        spawnTerrainDecal(decal, ev.x, ev.z, rad, col, 0.38, (u) => (isOwn ? 0.82 : 0.58) * (1 - u * u));
        spawnGlowFlash(ev.x, gy + 0.4, ev.z, col, 1.45);
        break;

      case "echo":
      case "frost_trail":
        spawnTerrainDecal("ice", ev.x, ev.z, rad, col, ev.kind === "frost_trail" ? 0.94 : 0.4, (u) => 0.92 * (1 - u * u));
        spawnShardBurst(ev.x, gy + 0.26, ev.z, col, 7, 1.45);
        spawnGlowFlash(ev.x, gy + 0.35, ev.z, col, 1.45);
        break;

      case "attack": {
        const dist = Math.hypot(ev.x - ev.fromX, ev.z - ev.fromZ);
        const startY = groundY(ev.fromX, ev.fromZ) + 1.35;
        if (dist > 4.2) {
          for (let k = 0; k < 2; k++) {
            spawnFx(k ? "glow" : "bolt", k ? col : 0xfffaeb, max(0.18, ev.durationSec || 0.26), (m, u) => {
              const p = clamp01((u - 0.14) / 0.86 - 0.06 * k);
              m.position.set(
                ev.fromX + (ev.x - ev.fromX) * p,
                startY + (gy + 1 - startY) * p + sin(PI * p) * 0.52,
                ev.fromZ + (ev.z - ev.fromZ) * p,
              );
              m.rotation.x = -0.85;
              m.scale.setScalar(0.16 * (k ? 4.4 : 0.88));
              (m.material as THREE.MeshBasicMaterial).opacity = u < 0.12 ? 0 : k ? 0.7 : 0.95;
            });
          }
        } else {
          const ang = Math.atan2(ev.fromZ - ev.z, ev.x - ev.fromX);
          spawnFx(
            "arc",
            ev.isCrit ? 0xffe46b : col,
            0.19,
            (m, u) => placeFlat(m, ev.fromX, startY - 0.19, ev.fromZ, ev.heroIndex !== null ? 2.05 : 1.1, sin(u * PI) * (isOwn ? 0.9 : 0.62), ang - 1 + u * 1.8),
            0.05,
          );
        }
        break;
      }

      case "hit": {
        const hitCol = ev.isCrit ? 0xffd85a : col;
        spawnGlowFlash(ev.x, gy + 1.15, ev.z, hitCol, ev.isCrit ? 1.4 : 0.92);
        spawnShardBurst(ev.x, gy + 1.15, ev.z, hitCol, ev.isCrit ? 7 : 3, ev.isCrit ? 1.2 : 0.78);
        break;
      }

      case "death":
      case "kill":
        spawnShardBurst(ev.x, gy + 0.35, ev.z, col, 10, 1.85);
        spawnSplashRing(ev.x, ev.z, col, 2.35, "ring", 0.42);
        break;

      case "heal":
        spawnGlowFlash(ev.x, gy + 0.5, ev.z, 0x6dffb0, 1.25);
        spawnSplashRing(ev.x, ev.z, 0x6dffb0, 1.6, "ring", 0.4);
        break;

      case "level_up":
      case "spawn":
      case "recall":
      case "ward":
      case "summon":
      case "rune":
      case "buyback":
      case "rebirth":
        spawnSplashRing(ev.x, ev.z, 0xffd86e, 1.55, "seal", 0.68);
        spawnShardBurst(ev.x, gy + 0.3, ev.z, 0xffd058, 7, 1.45);
        break;

      case "miss":
        spawnSplashRing(ev.x, ev.z, 0xc8d2de, 0.85, "ring", 0.28);
        break;
    }
  }

  // -------------------------------------------------------------------------
  // 2. 3D Ground Skill Wheel Aim Indicators (王者荣耀轮盘指示器)
  // -------------------------------------------------------------------------
  const groundIndicators: GroundSkillIndicatorsHandle = createGroundSkillIndicators(scene, {
    groundY: 0.16,
    maxLines: 4,
    maxCircles: 6,
    maxCones: 4,
    maxRangeRings: 8,
    maxRipples: 12,
    renderOrder: 12,
  });

  const aoeDecalGeo = new THREE.PlaneGeometry(2, 2);
  aoeDecalGeo.rotateX(-PI / 2);
  const aoeDecalMat = new THREE.MeshBasicMaterial({
    color: theme.vfx.aimAoeStroke,
    map: getVfxDecalTexture("seal"),
    transparent: true,
    opacity: 0.76,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    toneMapped: false,
  });
  const aoeDecalMesh = new THREE.Mesh(aoeDecalGeo, aoeDecalMat);
  aoeDecalMesh.visible = false;
  aoeDecalMesh.renderOrder = 13;
  root.add(aoeDecalMesh);

  const lockReticleGeo = new THREE.RingGeometry(0.82, 1.05, 24);
  lockReticleGeo.rotateX(-PI / 2);
  const lockReticleMat = new THREE.MeshBasicMaterial({
    color: theme.vfx.aimEnemyTarget,
    transparent: true,
    opacity: 0.92,
    side: THREE.DoubleSide,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    toneMapped: false,
  });
  const lockReticleMesh = new THREE.Mesh(lockReticleGeo, lockReticleMat);
  lockReticleMesh.visible = false;
  lockReticleMesh.renderOrder = 14;
  root.add(lockReticleMesh);

  const activeTargetRingMat = new THREE.MeshBasicMaterial({
    color: theme.vfx.aimEnemyTarget,
    transparent: true,
    opacity: 0.88,
    side: THREE.DoubleSide,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    toneMapped: false,
  });
  const activeTargetRingMesh = new THREE.Mesh(lockReticleGeo, activeTargetRingMat);
  activeTargetRingMesh.visible = false;
  activeTargetRingMesh.renderOrder = 14;
  root.add(activeTargetRingMesh);

  // -------------------------------------------------------------------------
  // 3. Pooled Active Projectiles & Persistent Ground Zones
  // -------------------------------------------------------------------------
  const projCoreGeo = new THREE.OctahedronGeometry(0.24, 0);
  const projGlowGeo = new THREE.PlaneGeometry(0.95, 0.95);
  const projPool: Array<{
    group: THREE.Group;
    coreMat: THREE.MeshBasicMaterial;
    glowMat: THREE.MeshBasicMaterial;
  }> = [];
  for (let i = 0; i < MAX_PROJECTILES; i++) {
    const group = new THREE.Group();
    group.visible = false;
    const coreMat = new THREE.MeshBasicMaterial({ color: 0x78dcff, toneMapped: false });
    const core = new THREE.Mesh(projCoreGeo, coreMat);
    core.scale.set(0.85, 0.85, 2.0);
    const glowMat = new THREE.MeshBasicMaterial({
      color: 0x78dcff,
      map: textures.softGlow,
      transparent: true,
      opacity: 0.78,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false,
    });
    const glow = new THREE.Mesh(projGlowGeo, glowMat);
    glow.rotation.x = -PI * 0.35;
    group.add(core, glow);
    root.add(group);
    projPool.push({ group, coreMat, glowMat });
  }

  const zonePool: Array<{
    mesh: THREE.Mesh;
    mat: THREE.MeshBasicMaterial;
    lastDecalKey: string;
  }> = [];
  const zoneQuadGeo = new THREE.PlaneGeometry(2, 2);
  zoneQuadGeo.rotateX(-PI / 2);
  for (let i = 0; i < MAX_ZONES; i++) {
    const mat = new THREE.MeshBasicMaterial({
      color: 0x63daff,
      map: getVfxDecalTexture("seal"),
      transparent: true,
      opacity: 0.68,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false,
    });
    const mesh = new THREE.Mesh(zoneQuadGeo, mat);
    mesh.visible = false;
    mesh.renderOrder = 10;
    root.add(mesh);
    zonePool.push({ mesh, mat, lastDecalKey: "seal" });
  }

  const tmpLook = new THREE.Vector3();

  return {
    root,
    makeShape,
    recycleShape(shape: string, mesh: THREE.Mesh): void {
      mesh.visible = false;
      let bucket = freePool.get(shape);
      if (!bucket) {
        bucket = [];
        freePool.set(shape, bucket);
      }
      if (!bucket.includes(mesh)) {
        bucket.push(mesh);
      }
    },
    placeFlat,

    updateAimPreview(preview, entityPosLookup, elapsedSec): void {
      if (!preview || !preview.active) {
        groundIndicators.hideLine("aim_line");
        groundIndicators.hideCircle("aim_aoe");
        groundIndicators.hideCone("aim_cone");
        groundIndicators.removeRangeRing("aim_range");
        aoeDecalMesh.visible = false;
        lockReticleMesh.visible = false;
        return;
      }

      const canceling = preview.isCanceling;
      const isAlly = preview.targetFilter === "ally";
      const fillHex = canceling
        ? theme.vfx.aimCancelFill
        : preview.isBlocked
          ? "#808b9c"
          : isAlly
            ? theme.vfx.aimAllyFill
            : preview.colorHex || theme.vfx.aimArrowFill;
      const strokeHex = canceling
        ? theme.vfx.aimCancelStroke
        : isAlly
          ? theme.vfx.aimAllyStroke
          : theme.vfx.aimArrowStroke;

      const origY = groundY(preview.originX, preview.originZ) + 0.14;
      const targY = groundY(preview.targetX, preview.targetZ) + 0.14;

      if (preview.range > 0.5) {
        groundIndicators.setRangeRing("aim_range", {
          center: { x: preview.originX, z: preview.originZ },
          radius: preview.range,
          state: canceling ? "red" : preview.isOutOfRange ? "warning" : "blue",
          color: canceling ? theme.vfx.aimCancelFill : theme.vfx.aimRangeRing,
          opacity: canceling ? 0.92 : 0.68,
          pulse: canceling || preview.isOutOfRange,
          y: origY,
        });
      } else {
        groundIndicators.removeRangeRing("aim_range");
      }

      groundIndicators.hideLine("aim_line");
      groundIndicators.hideCircle("aim_aoe");
      groundIndicators.hideCone("aim_cone");
      aoeDecalMesh.visible = false;
      lockReticleMesh.visible = false;

      if (preview.castKind === "line_skillshot" || preview.castKind === "dash_jump") {
        const len = max(1.5, preview.range || Math.hypot(preview.targetX - preview.originX, preview.targetZ - preview.originZ));
        groundIndicators.showLine({
          id: "aim_line",
          origin: { x: preview.originX, z: preview.originZ },
          direction: { x: preview.dirX, z: preview.dirZ },
          length: len,
          width: max(0.95, preview.width || preview.radius * 1.4 || 1.35),
          color: fillHex,
          accentColor: strokeHex,
          opacity: canceling ? 0.94 : 0.84,
          fillProgress: canceling ? 1 : 0.45 + 0.2 * sin(elapsedSec * 6),
          y: origY + 0.03,
        });
        if (preview.castKind === "dash_jump" && preview.radius > 1.2) {
          groundIndicators.showCircle({
            id: "aim_aoe",
            center: { x: preview.targetX, z: preview.targetZ },
            radius: preview.radius,
            color: strokeHex,
            fillColor: fillHex,
            opacity: canceling ? 0.9 : 0.72,
            progress: canceling ? 1 : 0.35,
            y: targY + 0.03,
          });
        }
      } else if (preview.castKind === "cone") {
        groundIndicators.showCone({
          id: "aim_cone",
          origin: { x: preview.originX, z: preview.originZ },
          direction: { x: preview.dirX, z: preview.dirZ },
          radius: max(2, preview.range || preview.radius || 5),
          angleDeg: preview.coneAngleDeg || 62,
          color: fillHex,
          opacity: canceling ? 0.92 : 0.78,
          progress: canceling ? 1 : 0.55,
          y: origY + 0.03,
        });
      } else if (preview.castKind === "circle_aoe" || preview.castKind === "delayed_zone") {
        const r = max(1.2, preview.radius || 3.2);
        groundIndicators.showCircle({
          id: "aim_aoe",
          center: { x: preview.targetX, z: preview.targetZ },
          radius: r,
          color: strokeHex,
          fillColor: fillHex,
          opacity: canceling ? 0.94 : 0.78,
          progress: canceling ? 1 : 0.45 + 0.15 * sin(elapsedSec * 5),
          y: targY + 0.03,
        });
        aoeDecalMesh.visible = true;
        aoeDecalMesh.position.set(preview.targetX, targY + 0.05, preview.targetZ);
        aoeDecalMesh.scale.setScalar(r * 0.98);
        aoeDecalMesh.rotation.y = elapsedSec * (canceling ? -2.8 : 0.85);
        aoeDecalMat.color.set(strokeHex);
        aoeDecalMat.opacity = canceling ? 0.9 : 0.66;
      } else if (preview.castKind === "unit_target") {
        let lx = preview.targetX;
        let lz = preview.targetZ;
        if (preview.lockedEntityId !== null) {
          const pos = entityPosLookup.get(preview.lockedEntityId);
          if (pos) {
            lx = pos.x;
            lz = pos.z;
          }
        }
        const ly = groundY(lx, lz) + 0.16;
        lockReticleMesh.visible = true;
        lockReticleMesh.position.set(lx, ly, lz);
        lockReticleMesh.rotation.y = elapsedSec * 3.2;
        lockReticleMesh.scale.setScalar(1.15 + 0.14 * sin(elapsedSec * 7));
        lockReticleMat.color.set(canceling ? theme.vfx.aimCancelFill : isAlly ? theme.vfx.aimAllyFill : theme.vfx.aimEnemyTarget);

        groundIndicators.showLine({
          id: "aim_line",
          origin: { x: preview.originX, z: preview.originZ },
          target: { x: lx, z: lz },
          width: 0.45,
          color: fillHex,
          accentColor: strokeHex,
          opacity: canceling ? 0.88 : 0.58,
          y: origY + 0.03,
        });
      } else {
        const r = max(1.8, preview.radius || 3.4);
        groundIndicators.showCircle({
          id: "aim_aoe",
          center: { x: preview.originX, z: preview.originZ },
          radius: r,
          color: strokeHex,
          fillColor: fillHex,
          opacity: canceling ? 0.92 : 0.72,
          progress: canceling ? 1 : 0.5,
          y: origY + 0.03,
        });
      }
    },

    updateTargetLockRing(targetId, targetRadius, entityPosLookup, elapsedSec): void {
      if (targetId === null) {
        activeTargetRingMesh.visible = false;
        return;
      }
      const pos = entityPosLookup.get(targetId);
      if (!pos) {
        activeTargetRingMesh.visible = false;
        return;
      }
      const ringY = groundY(pos.x, pos.z) + 0.15;
      activeTargetRingMesh.visible = true;
      activeTargetRingMesh.position.set(pos.x, ringY, pos.z);
      activeTargetRingMesh.rotation.y = elapsedSec * 2.6;
      const baseScale = max(1.0, targetRadius * 1.45);
      activeTargetRingMesh.scale.setScalar(baseScale * (1.0 + 0.08 * sin(elapsedSec * 7.5)));
    },

    spawnClickRipple(x, z, colorHex): void {
      const y = groundY(x, z) + 0.08;
      groundIndicators.spawnClickRipple(
        { x, z },
        {
          color: colorHex ?? theme.palette.forgedGold,
          startRadius: 0.25,
          endRadius: 1.45,
          durationSec: 0.42,
          opacity: 0.9,
          y,
        },
      );
    },

    consumeVfxEvents(events, playerTeamIsVermilion, playerId): void {
      for (let i = 0; i < events.length; i++) {
        const ev = events[i]!;
        if (seenEventIds.has(ev.id)) continue;
        seenEventIds.add(ev.id);
        if (seenEventIds.size > 512) {
          const oldest = seenEventIds.values().next().value;
          if (oldest !== undefined) seenEventIds.delete(oldest);
        }
        emitVfxEvent(ev, playerTeamIsVermilion, playerId);
      }
    },

    syncProjectilesAndZones(projectiles, zones, elapsedSec): void {
      const pCount = min(MAX_PROJECTILES, projectiles.length);
      for (let i = 0; i < MAX_PROJECTILES; i++) {
        const slot = projPool[i]!;
        if (i >= pCount) {
          slot.group.visible = false;
          continue;
        }
        const p = projectiles[i]!;
        slot.group.visible = true;
        slot.group.position.set(p.x, p.y > 0.05 ? p.y : groundY(p.x, p.z) + 1.0, p.z);
        tmpLook.set(p.targetX, slot.group.position.y, p.targetZ);
        slot.group.lookAt(tmpLook);
        slot.group.scale.setScalar(max(0.55, min(2.2, p.radius * 2.4)) * (p.isSpell ? 1.25 : 0.9));
        slot.coreMat.color.set(p.colorHex || "#78dcff");
        slot.glowMat.color.set(p.colorHex || "#78dcff");
      }

      const zCount = min(MAX_ZONES, zones.length);
      for (let i = 0; i < MAX_ZONES; i++) {
        const slot = zonePool[i]!;
        if (i >= zCount) {
          slot.mesh.visible = false;
          continue;
        }
        const z = zones[i]!;
        const key = (z.decalKey || "seal").toLowerCase();
        if (slot.lastDecalKey !== key) {
          slot.lastDecalKey = key;
          slot.mat.map = getVfxDecalTexture(key);
          slot.mat.needsUpdate = true;
        }
        slot.mesh.visible = true;
        slot.mesh.position.set(z.x, groundY(z.x, z.z) + 0.08, z.z);
        slot.mesh.scale.setScalar(max(0.8, z.radius));
        slot.mesh.rotation.y = elapsedSec * (z.isHostileToPlayer ? -0.65 : 0.55);
        slot.mat.color.set(z.colorHex || (z.isHostileToPlayer ? theme.palette.vermilionGlow : theme.palette.azureGlow));
        const fade = z.durationSec > 0 ? clamp01(z.remainingSec / min(0.45, z.durationSec)) : 1;
        slot.mat.opacity = 0.72 * max(0.15, fade);
      }
    },

    update(dt, _elapsedSec): void {
      const safeDt = max(0, min(0.1, dt));
      groundIndicators.update(safeDt);

      for (let i = activeList.length - 1; i >= 0; i--) {
        const entry = activeList[i]!;
        entry.t += safeDt;
        if (entry.t >= entry.duration) {
          entry.mesh.visible = false;
          freePool.get(entry.shape)?.push(entry.mesh);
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
        entry.mesh.visible = false;
        freePool.get(entry.shape)?.push(entry.mesh);
      }
      activeList.length = 0;
      seenEventIds.clear();
    },

    dispose(): void {
      groundIndicators.dispose();
      scene.remove(root);
      for (const m of createdMeshes) {
        if (DECAL_SHAPE_SET.has(m.name) || !Object.values(sharedGeos).includes(m.geometry)) {
          m.geometry.dispose();
        }
        (m.material as THREE.Material).dispose();
      }
      for (const geo of Object.values(sharedGeos)) geo.dispose();
      aoeDecalGeo.dispose();
      aoeDecalMat.dispose();
      lockReticleGeo.dispose();
      lockReticleMat.dispose();
      activeTargetRingMat.dispose();
      projCoreGeo.dispose();
      projGlowGeo.dispose();
      zoneQuadGeo.dispose();
      for (const p of projPool) {
        p.coreMat.dispose();
        p.glowMat.dispose();
      }
      for (const z of zonePool) z.mat.dispose();
    },
  };
}

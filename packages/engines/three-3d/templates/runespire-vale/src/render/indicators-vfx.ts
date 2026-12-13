/**
 * Runespire Vale (圣符峡谷) — 3D Ground Skill Wheel Indicators & Pooled Dark-Epic VFX
 *
 * - Reuses `@pressmake/three-runtime`'s `createGroundSkillIndicators` layered with
 *   bespoke Runespire arcane hexagram sigils & unit target-lock reticles.
 * - Instant blood-crimson warning state when `aimPreview.isCanceling === true`.
 * - Fixed-capacity VFX Object Pool (max 160 active instances, zero per-frame geometry alloc):
 *   Dark-epic molten-gold & spark slash arcs, arcane magic circles, volcanic magma
 *   eruption pillars, crackling chain lightning bolts, abyssal whirlpools, 4-wave artillery,
 *   level-up gold pillars, recall spirals, rune pickups, projectiles, and ground zone fields.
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
import type { RunespireTextureBundle } from "./textures.ts";

export interface IndicatorsVfxHandle {
  readonly root: THREE.Group;
  updateAimPreview(
    preview: ActiveAimPreview | null,
    entityPosLookup: ReadonlyMap<number, THREE.Vector3>,
    elapsedSec: number,
  ): void;
  spawnClickRipple(x: number, z: number, colorHex?: string): void;
  consumeVfxEvents(events: readonly VfxEvent[]): void;
  syncProjectilesAndZones(
    projectiles: readonly ProjectileEntity[],
    zones: readonly ZoneEffectEntity[],
    elapsedSec: number,
  ): void;
  update(dt: number, elapsedSec: number): void;
  dispose(): void;
}

type PoolKind = "slash" | "ring" | "pillar" | "bolt" | "burst" | "spiral" | "decal";

interface VfxSlot {
  active: boolean;
  kind: PoolKind;
  age: number;
  duration: number;
  x: number;
  y: number;
  z: number;
  tx: number;
  ty: number;
  tz: number;
  radius: number;
  yaw: number;
  mesh: THREE.Mesh;
  mat: THREE.MeshBasicMaterial;
  extraMesh?: THREE.Mesh;
  extraMat?: THREE.MeshBasicMaterial;
}

const MAX_VFX_POOL = 160;
const MAX_PROJECTILES = 64;
const MAX_ZONES = 28;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export function createIndicatorsVfx(
  scene: THREE.Scene,
  theme: RunespireTheme,
  topology: MapTopology,
  textures: RunespireTextureBundle,
): IndicatorsVfxHandle {
  const root = new THREE.Group();
  root.name = "RunespireIndicatorsAndVfx";
  scene.add(root);

  const disposables: Array<{ dispose(): void }> = [];
  const track = <T extends { dispose(): void }>(res: T): T => {
    disposables.push(res);
    return res;
  };

  // -------------------------------------------------------------------------
  // 1. 3D Ground Skill Wheel Aim Indicators
  // -------------------------------------------------------------------------
  const groundIndicators: GroundSkillIndicatorsHandle = createGroundSkillIndicators(scene, {
    groundY: 0.14,
    maxLines: 4,
    maxCircles: 6,
    maxCones: 4,
    maxRangeRings: 8,
    maxRipples: 12,
    renderOrder: 12,
  });

  // Bespoke arcane hexagram decal inside AOE circle + spinning unit target-lock reticle
  const aoeDecalGeo = track(new THREE.PlaneGeometry(2, 2));
  aoeDecalGeo.rotateX(-Math.PI / 2);
  const aoeDecalMat = track(
    new THREE.MeshBasicMaterial({
      color: theme.vfx.aimAoeStroke,
      map: textures.getDecal("arcane"),
      transparent: true,
      opacity: 0.72,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    }),
  );
  const aoeDecalMesh = new THREE.Mesh(aoeDecalGeo, aoeDecalMat);
  aoeDecalMesh.visible = false;
  aoeDecalMesh.renderOrder = 13;
  root.add(aoeDecalMesh);

  const lockReticleGeo = track(new THREE.RingGeometry(0.82, 1.05, 24));
  lockReticleGeo.rotateX(-Math.PI / 2);
  const lockReticleMat = track(
    new THREE.MeshBasicMaterial({
      color: theme.vfx.aimEnemyTarget,
      transparent: true,
      opacity: 0.9,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    }),
  );
  const lockReticleMesh = new THREE.Mesh(lockReticleGeo, lockReticleMat);
  lockReticleMesh.visible = false;
  lockReticleMesh.renderOrder = 14;
  root.add(lockReticleMesh);

  // -------------------------------------------------------------------------
  // 2. Shared Immutable Geometries for 160-Capacity VFX Pool
  // -------------------------------------------------------------------------
  const slashGeo = track(new THREE.RingGeometry(0.42, 1.0, 20, 1, -Math.PI * 0.44, Math.PI * 0.88));
  slashGeo.rotateX(-Math.PI / 2);
  const ringGeo = track(new THREE.RingGeometry(0.74, 1.0, 32));
  ringGeo.rotateX(-Math.PI / 2);
  const pillarGeo = track(new THREE.CylinderGeometry(0.55, 0.95, 1.0, 12, 1, true));
  pillarGeo.translate(0, 0.5, 0);
  const boltGeo = track(new THREE.CylinderGeometry(0.08, 0.12, 1.0, 6, 1, true));
  boltGeo.rotateX(Math.PI / 2);
  boltGeo.translate(0, 0, 0.5);
  const burstGeo = track(new THREE.IcosahedronGeometry(0.75, 1));
  const decalQuadGeo = track(new THREE.PlaneGeometry(2, 2));
  decalQuadGeo.rotateX(-Math.PI / 2);

  const vfxSlots: VfxSlot[] = [];
  for (let i = 0; i < MAX_VFX_POOL; i++) {
    const mat = track(
      new THREE.MeshBasicMaterial({
        color: "#ffd870",
        transparent: true,
        opacity: 0,
        side: THREE.DoubleSide,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    );
    const mesh = new THREE.Mesh(ringGeo, mat);
    mesh.visible = false;
    mesh.frustumCulled = false;
    mesh.renderOrder = 15;
    root.add(mesh);

    vfxSlots.push({
      active: false,
      kind: "ring",
      age: 0,
      duration: 0.4,
      x: 0,
      y: 0,
      z: 0,
      tx: 0,
      ty: 0,
      tz: 0,
      radius: 1,
      yaw: 0,
      mesh,
      mat,
    });
  }

  let vfxCursor = 0;
  const seenEventIds = new Set<number>();

  function allocSlot(
    kind: PoolKind,
    x: number,
    y: number,
    z: number,
    radius: number,
    duration: number,
    colorHex: string,
    opts?: { tx?: number; ty?: number; tz?: number; yaw?: number; decalKey?: string },
  ): VfxSlot {
    let slot = vfxSlots[vfxCursor]!;
    for (let i = 0; i < MAX_VFX_POOL; i++) {
      const candidate = vfxSlots[(vfxCursor + i) % MAX_VFX_POOL]!;
      if (!candidate.active) {
        slot = candidate;
        vfxCursor = (vfxCursor + i + 1) % MAX_VFX_POOL;
        break;
      }
    }
    if (slot.active) {
      vfxCursor = (vfxCursor + 1) % MAX_VFX_POOL;
    }

    slot.active = true;
    slot.kind = kind;
    slot.age = 0;
    slot.duration = Math.max(0.12, duration);
    slot.x = x;
    slot.y = y;
    slot.z = z;
    slot.tx = opts?.tx ?? x;
    slot.ty = opts?.ty ?? y;
    slot.tz = opts?.tz ?? z;
    slot.radius = Math.max(0.35, radius);
    slot.yaw = opts?.yaw ?? 0;

    slot.mat.color.set(colorHex);
    slot.mat.opacity = 0.92;
    slot.mat.map = kind === "decal" ? textures.getDecal(opts?.decalKey ?? "arcane") : null;
    slot.mat.needsUpdate = true;

    switch (kind) {
      case "slash":
        slot.mesh.geometry = slashGeo;
        break;
      case "pillar":
      case "spiral":
        slot.mesh.geometry = pillarGeo;
        break;
      case "bolt":
        slot.mesh.geometry = boltGeo;
        break;
      case "burst":
        slot.mesh.geometry = burstGeo;
        break;
      case "decal":
        slot.mesh.geometry = decalQuadGeo;
        break;
      default:
        slot.mesh.geometry = ringGeo;
        break;
    }

    slot.mesh.visible = true;
    slot.mesh.position.set(x, y, z);
    slot.mesh.rotation.set(0, slot.yaw, 0);
    return slot;
  }

  // -------------------------------------------------------------------------
  // 3. Pooled Projectiles & Persistent Ground Zones
  // -------------------------------------------------------------------------
  const projCoreGeo = track(new THREE.OctahedronGeometry(0.24, 0));
  const projGlowGeo = track(new THREE.PlaneGeometry(0.95, 0.95));
  const projPool: Array<{
    group: THREE.Group;
    core: THREE.Mesh;
    glow: THREE.Mesh;
    coreMat: THREE.MeshBasicMaterial;
    glowMat: THREE.MeshBasicMaterial;
  }> = [];

  for (let i = 0; i < MAX_PROJECTILES; i++) {
    const group = new THREE.Group();
    group.visible = false;
    const coreMat = track(new THREE.MeshBasicMaterial({ color: "#78dcff" }));
    const core = new THREE.Mesh(projCoreGeo, coreMat);
    core.scale.set(0.85, 0.85, 2.0);
    const glowMat = track(
      new THREE.MeshBasicMaterial({
        color: "#78dcff",
        map: textures.softGlow,
        transparent: true,
        opacity: 0.78,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    );
    const glow = new THREE.Mesh(projGlowGeo, glowMat);
    glow.rotation.x = -Math.PI * 0.35;
    group.add(core, glow);
    root.add(group);
    projPool.push({ group, core, glow, coreMat, glowMat });
  }

  const zonePool: Array<{
    mesh: THREE.Mesh;
    mat: THREE.MeshBasicMaterial;
    lastDecalKey: string;
  }> = [];
  for (let i = 0; i < MAX_ZONES; i++) {
    const mat = track(
      new THREE.MeshBasicMaterial({
        color: "#63daff",
        map: textures.getDecal("arcane"),
        transparent: true,
        opacity: 0.65,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    );
    const mesh = new THREE.Mesh(decalQuadGeo, mat);
    mesh.visible = false;
    mesh.renderOrder = 10;
    root.add(mesh);
    zonePool.push({ mesh, mat, lastDecalKey: "arcane" });
  }

  function resolveHeroDecalKey(heroIndex: number | null): string {
    if (heroIndex === null) return "arcane";
    const hero = HEROES[((heroIndex % HEROES.length) + HEROES.length) % HEROES.length];
    return hero?.visual.rig.groundDecalKey ?? "arcane";
  }

  const tmpLook = new THREE.Vector3();

  function spawnEventVfx(ev: VfxEvent): void {
    const gy = topology.sampleGroundHeight(ev.x, ev.z);
    const fy = topology.sampleGroundHeight(ev.fromX, ev.fromZ);
    const yaw = Math.atan2(ev.x - ev.fromX, ev.z - ev.fromZ);
    const col = ev.colorHex || theme.vfx.slashGoldEdge;
    const decalKey = resolveHeroDecalKey(ev.heroIndex);

    switch (ev.kind) {
      case "attack":
        // Dark-epic molten gold slash arc + glowing spark
        allocSlot("slash", ev.fromX, fy + 1.12, ev.fromZ, Math.max(1.5, ev.radius || 2.1), 0.24, ev.isCrit ? theme.vfx.critGoldSpark : col, { yaw });
        if (ev.isCrit) {
          allocSlot("burst", ev.x, gy + 1.0, ev.z, 0.9, 0.26, theme.vfx.critGoldSpark);
        }
        break;

      case "hit":
        allocSlot("burst", ev.x, gy + 1.05, ev.z, ev.isCrit ? 1.15 : 0.65, 0.24, ev.isCrit ? theme.vfx.critGoldSpark : col);
        if (ev.isCrit) {
          allocSlot("ring", ev.x, gy + 0.16, ev.z, 1.8, 0.34, theme.vfx.critGoldSpark);
        }
        break;

      case "cast":
      case "echo":
        if (ev.isLine) {
          allocSlot("bolt", ev.fromX, fy + 0.95, ev.fromZ, 0.45, Math.max(0.32, ev.durationSec || 0.36), col, {
            tx: ev.x,
            ty: gy + 0.95,
            tz: ev.z,
          });
        }
        allocSlot("decal", ev.x, gy + 0.16, ev.z, Math.max(1.4, ev.radius || 2.8), Math.max(0.55, ev.durationSec || 0.65), col, { decalKey });
        allocSlot("ring", ev.x, gy + 0.2, ev.z, Math.max(1.6, ev.radius || 3.0), 0.42, col);
        if (ev.isJump) {
          allocSlot("burst", ev.fromX, fy + 0.85, ev.fromZ, 1.1, 0.3, col);
        }
        break;

      case "beam":
        // Chain lightning / long laser beam
        allocSlot("bolt", ev.fromX, fy + 1.15, ev.fromZ, 0.36, Math.max(0.28, ev.durationSec || 0.34), col, {
          tx: ev.x,
          ty: gy + 1.15,
          tz: ev.z,
        });
        allocSlot("burst", ev.x, gy + 1.15, ev.z, 0.85, 0.28, col);
        break;

      case "slam":
        // Boss Elder Wyrm slam or Theron Volcanic Cataclysm
        allocSlot("decal", ev.x, gy + 0.16, ev.z, Math.max(2.6, ev.radius || 5.0), Math.max(0.75, ev.durationSec || 0.85), col || theme.vfx.bossSlamTelegraph, { decalKey: "crack" });
        allocSlot("pillar", ev.x, gy + 0.08, ev.z, Math.max(1.4, (ev.radius || 4.0) * 0.45), 0.56, col);
        allocSlot("ring", ev.x, gy + 0.24, ev.z, Math.max(3.2, ev.radius || 5.4), 0.48, theme.vfx.slashGoldEdge);
        break;

      case "field":
      case "pulse":
      case "frost_trail":
        allocSlot("decal", ev.x, gy + 0.15, ev.z, Math.max(1.8, ev.radius || 3.6), Math.max(0.65, ev.durationSec || 0.8), col, {
          decalKey: ev.kind === "frost_trail" ? "ice" : decalKey,
        });
        allocSlot("ring", ev.x, gy + 0.2, ev.z, Math.max(1.8, ev.radius || 3.6), 0.45, col);
        break;

      case "level_up":
      case "rebirth":
      case "buyback":
        allocSlot("pillar", ev.x, gy + 0.06, ev.z, 1.35, 1.05, theme.vfx.critGoldSpark);
        allocSlot("decal", ev.x, gy + 0.16, ev.z, 2.4, 1.05, theme.vfx.critGoldSpark, { decalKey: "dawn" });
        break;

      case "heal":
        allocSlot("pillar", ev.x, gy + 0.08, ev.z, 1.1, 0.58, theme.vfx.healEmeraldMist);
        allocSlot("ring", ev.x, gy + 0.16, ev.z, Math.max(1.6, ev.radius || 2.0), 0.52, theme.vfx.healEmeraldMist);
        break;

      case "recall":
        allocSlot("spiral", ev.x, gy + 0.08, ev.z, 1.25, Math.max(0.7, ev.durationSec || 0.9), theme.palette.azureGlow);
        allocSlot("decal", ev.x, gy + 0.16, ev.z, 1.9, Math.max(0.7, ev.durationSec || 0.9), theme.palette.azureGlow, { decalKey: "arcane" });
        break;

      case "parry":
        allocSlot("ring", ev.x, gy + 1.05, ev.z, 2.1, 0.36, theme.vfx.slashGoldEdge);
        allocSlot("burst", ev.x, gy + 1.15, ev.z, 1.2, 0.28, "#ffffff");
        break;

      case "rune":
      case "ward":
      case "summon":
      case "item":
      case "spawn":
        allocSlot("decal", ev.x, gy + 0.16, ev.z, Math.max(1.4, ev.radius || 2.1), 0.65, col, { decalKey });
        allocSlot("pillar", ev.x, gy + 0.08, ev.z, 0.95, 0.52, col);
        break;

      case "death":
      case "kill":
        allocSlot("burst", ev.x, gy + 1.0, ev.z, 1.8, 0.55, col || theme.palette.vermilionGlow);
        allocSlot("ring", ev.x, gy + 0.18, ev.z, 3.2, 0.58, theme.vfx.slashGoldEdge);
        break;

      case "miss":
        allocSlot("ring", ev.x, gy + 0.9, ev.z, 0.85, 0.3, "#9ba7ba");
        break;
    }
  }

  return {
    root,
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

      const sampleSurfaceY = (x: number, z: number): number => {
        const ground = topology.sampleGroundHeight(x, z);
        // Elevate indicators above the midlane stone bridge deck when crossing the river
        const onMidBridge = Math.abs(x + z) < 6.5 && Math.abs(x - z) < 8.5;
        return onMidBridge ? Math.max(ground, 0.76) : ground;
      };
      const origY = sampleSurfaceY(preview.originX, preview.originZ) + 0.16;
      const targY = sampleSurfaceY(preview.targetX, preview.targetZ) + 0.16;

      // Outer cast range ring around hero
      if (preview.range > 0.5) {
        groundIndicators.setRangeRing("aim_range", {
          center: { x: preview.originX, z: preview.originZ },
          radius: preview.range,
          state: canceling ? "red" : preview.isOutOfRange ? "warning" : "blue",
          color: canceling ? theme.vfx.aimCancelFill : theme.vfx.aimRangeRing,
          opacity: canceling ? 0.92 : 0.64,
          pulse: canceling || preview.isOutOfRange,
          y: origY,
        });
      } else {
        groundIndicators.removeRangeRing("aim_range");
      }

      // Reset sub-indicators before lighting up the active cast mode
      groundIndicators.hideLine("aim_line");
      groundIndicators.hideCircle("aim_aoe");
      groundIndicators.hideCone("aim_cone");
      aoeDecalMesh.visible = false;
      lockReticleMesh.visible = false;

      if (preview.castKind === "line_skillshot" || preview.castKind === "dash_jump") {
        const len = Math.max(1.5, preview.range || Math.hypot(preview.targetX - preview.originX, preview.targetZ - preview.originZ));
        groundIndicators.showLine({
          id: "aim_line",
          origin: { x: preview.originX, z: preview.originZ },
          direction: { x: preview.dirX, z: preview.dirZ },
          length: len,
          width: Math.max(0.95, preview.width || preview.radius * 1.4 || 1.35),
          color: fillHex,
          accentColor: strokeHex,
          opacity: canceling ? 0.92 : 0.8,
          fillProgress: canceling ? 1 : 0.45 + 0.2 * Math.sin(elapsedSec * 6),
          y: origY + 0.02,
        });
        if (preview.castKind === "dash_jump" && preview.radius > 1.2) {
          groundIndicators.showCircle({
            id: "aim_aoe",
            center: { x: preview.targetX, z: preview.targetZ },
            radius: preview.radius,
            color: strokeHex,
            fillColor: fillHex,
            opacity: canceling ? 0.88 : 0.68,
            progress: canceling ? 1 : 0.35,
            y: targY + 0.02,
          });
        }
      } else if (preview.castKind === "cone") {
        groundIndicators.showCone({
          id: "aim_cone",
          origin: { x: preview.originX, z: preview.originZ },
          direction: { x: preview.dirX, z: preview.dirZ },
          radius: Math.max(2, preview.range || preview.radius || 5),
          angleDeg: preview.coneAngleDeg || 62,
          color: fillHex,
          opacity: canceling ? 0.9 : 0.74,
          progress: canceling ? 1 : 0.55,
          y: origY + 0.02,
        });
      } else if (preview.castKind === "circle_aoe" || preview.castKind === "delayed_zone") {
        const r = Math.max(1.2, preview.radius || 3.2);
        groundIndicators.showCircle({
          id: "aim_aoe",
          center: { x: preview.targetX, z: preview.targetZ },
          radius: r,
          color: strokeHex,
          fillColor: fillHex,
          opacity: canceling ? 0.92 : 0.76,
          progress: canceling ? 1 : 0.45 + 0.15 * Math.sin(elapsedSec * 5),
          y: targY + 0.02,
        });
        aoeDecalMesh.visible = true;
        aoeDecalMesh.position.set(preview.targetX, targY + 0.04, preview.targetZ);
        aoeDecalMesh.scale.setScalar(r * 0.98);
        aoeDecalMesh.rotation.y = elapsedSec * (canceling ? -2.8 : 0.85);
        aoeDecalMat.color.set(strokeHex);
        aoeDecalMat.opacity = canceling ? 0.88 : 0.62;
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
        const ly = topology.sampleGroundHeight(lx, lz) + 0.18;
        lockReticleMesh.visible = true;
        lockReticleMesh.position.set(lx, ly, lz);
        lockReticleMesh.rotation.y = elapsedSec * 3.2;
        const pulse = 1.15 + 0.14 * Math.sin(elapsedSec * 7);
        lockReticleMesh.scale.setScalar(pulse);
        lockReticleMat.color.set(canceling ? theme.vfx.aimCancelFill : isAlly ? theme.vfx.aimAllyFill : theme.vfx.aimEnemyTarget);

        groundIndicators.showLine({
          id: "aim_line",
          origin: { x: preview.originX, z: preview.originZ },
          target: { x: lx, z: lz },
          width: 0.45,
          color: fillHex,
          accentColor: strokeHex,
          opacity: canceling ? 0.86 : 0.55,
          y: origY + 0.02,
        });
      } else {
        // self_instant
        const r = Math.max(1.8, preview.radius || 3.4);
        groundIndicators.showCircle({
          id: "aim_aoe",
          center: { x: preview.originX, z: preview.originZ },
          radius: r,
          color: strokeHex,
          fillColor: fillHex,
          opacity: canceling ? 0.9 : 0.7,
          progress: canceling ? 1 : 0.5,
          y: origY + 0.02,
        });
      }
    },

    spawnClickRipple(x, z, colorHex): void {
      const y = topology.sampleGroundHeight(x, z) + 0.14;
      groundIndicators.spawnClickRipple(
        { x, z },
        {
          color: colorHex ?? theme.palette.forgedGold,
          startRadius: 0.25,
          endRadius: 1.45,
          durationSec: 0.42,
          opacity: 0.88,
          y,
        },
      );
    },

    consumeVfxEvents(events): void {
      for (let i = 0; i < events.length; i++) {
        const ev = events[i]!;
        if (seenEventIds.has(ev.id)) continue;
        seenEventIds.add(ev.id);
        if (seenEventIds.size > 512) {
          const oldest = seenEventIds.values().next().value;
          if (oldest !== undefined) seenEventIds.delete(oldest);
        }
        spawnEventVfx(ev);
      }
    },

    syncProjectilesAndZones(projectiles, zones, elapsedSec): void {
      const pCount = Math.min(MAX_PROJECTILES, projectiles.length);
      for (let i = 0; i < MAX_PROJECTILES; i++) {
        const slot = projPool[i]!;
        if (i >= pCount) {
          slot.group.visible = false;
          continue;
        }
        const p = projectiles[i]!;
        slot.group.visible = true;
        slot.group.position.set(p.x, p.y > 0.05 ? p.y : topology.sampleGroundHeight(p.x, p.z) + 1.05, p.z);
        tmpLook.set(p.targetX, slot.group.position.y, p.targetZ);
        slot.group.lookAt(tmpLook);
        const sc = clamp(p.radius * 2.4, 0.55, 2.2) * (p.isSpell ? 1.25 : 0.9);
        slot.group.scale.setScalar(sc);
        slot.coreMat.color.set(p.colorHex || "#78dcff");
        slot.glowMat.color.set(p.colorHex || "#78dcff");
      }

      const zCount = Math.min(MAX_ZONES, zones.length);
      for (let i = 0; i < MAX_ZONES; i++) {
        const slot = zonePool[i]!;
        if (i >= zCount) {
          slot.mesh.visible = false;
          continue;
        }
        const z = zones[i]!;
        const key = (z.decalKey || "arcane").toLowerCase();
        if (slot.lastDecalKey !== key) {
          slot.lastDecalKey = key;
          slot.mat.map = textures.getDecal(key);
          slot.mat.needsUpdate = true;
        }
        slot.mesh.visible = true;
        const gy = topology.sampleGroundHeight(z.x, z.z) + 0.14;
        slot.mesh.position.set(z.x, gy, z.z);
        slot.mesh.scale.setScalar(Math.max(0.8, z.radius));
        slot.mesh.rotation.y = elapsedSec * (z.isHostileToPlayer ? -0.65 : 0.55);
        slot.mat.color.set(z.colorHex || (z.isHostileToPlayer ? theme.palette.vermilionGlow : theme.palette.azureGlow));
        const fade = z.durationSec > 0 ? clamp(z.remainingSec / Math.min(0.45, z.durationSec), 0.15, 1) : 1;
        slot.mat.opacity = 0.68 * fade;
      }
    },

    update(dt, elapsedSec): void {
      const safeDt = clamp(dt, 0, 0.1);
      groundIndicators.update(safeDt);

      for (let i = 0; i < MAX_VFX_POOL; i++) {
        const s = vfxSlots[i]!;
        if (!s.active) continue;
        s.age += safeDt;
        const u = s.age / s.duration;
        if (u >= 1) {
          s.active = false;
          s.mesh.visible = false;
          continue;
        }

        const easeOut = 1 - (1 - u) * (1 - u);
        if (s.kind === "slash") {
          s.mesh.position.set(s.x, s.y, s.z);
          s.mesh.rotation.set(0.18, s.yaw - 0.85 + easeOut * 1.9, 0);
          s.mesh.scale.setScalar(s.radius * (0.75 + 0.35 * easeOut));
          s.mat.opacity = (1 - u) * 0.95;
        } else if (s.kind === "ring") {
          s.mesh.position.set(s.x, s.y, s.z);
          s.mesh.rotation.set(0, elapsedSec * 1.4, 0);
          s.mesh.scale.setScalar(s.radius * (0.28 + 0.82 * easeOut));
          s.mat.opacity = (1 - u) * 0.88;
        } else if (s.kind === "pillar") {
          const h = 4.6 * Math.sin(Math.min(1, u * 1.6) * Math.PI * 0.5);
          s.mesh.position.set(s.x, s.y, s.z);
          s.mesh.rotation.set(0, elapsedSec * 2.5, 0);
          s.mesh.scale.set(s.radius * (1 - 0.35 * u), Math.max(0.2, h), s.radius * (1 - 0.35 * u));
          s.mat.opacity = (1 - u) * 0.84;
        } else if (s.kind === "spiral") {
          s.mesh.position.set(s.x, s.y, s.z);
          s.mesh.rotation.set(0, elapsedSec * 5.2, 0);
          s.mesh.scale.set(s.radius * (1.1 - 0.45 * u), 2.8 + u * 2.2, s.radius * (1.1 - 0.45 * u));
          s.mat.opacity = Math.sin(u * Math.PI) * 0.78;
        } else if (s.kind === "bolt") {
          s.mesh.position.set(s.x, s.y, s.z);
          tmpLook.set(s.tx, s.ty, s.tz);
          const dist = Math.max(0.2, s.mesh.position.distanceTo(tmpLook));
          s.mesh.lookAt(tmpLook);
          const thick = s.radius * (1.2 - 0.85 * u);
          s.mesh.scale.set(thick, thick, dist);
          s.mat.opacity = (1 - u) * 0.96;
        } else if (s.kind === "burst") {
          s.mesh.position.set(s.x, s.y + u * 0.45, s.z);
          s.mesh.rotation.set(elapsedSec * 4, elapsedSec * 3.1, 0);
          s.mesh.scale.setScalar(s.radius * (0.4 + 1.15 * easeOut));
          s.mat.opacity = (1 - u) * 0.9;
        } else {
          // decal
          s.mesh.position.set(s.x, s.y, s.z);
          s.mesh.rotation.set(0, elapsedSec * 0.7, 0);
          s.mesh.scale.setScalar(s.radius * (0.86 + 0.16 * easeOut));
          s.mat.opacity = (1 - u * u) * 0.78;
        }
      }
    },

    dispose(): void {
      groundIndicators.dispose();
      scene.remove(root);
      for (let i = 0; i < disposables.length; i++) {
        disposables[i]!.dispose();
      }
      disposables.length = 0;
    },
  };
}

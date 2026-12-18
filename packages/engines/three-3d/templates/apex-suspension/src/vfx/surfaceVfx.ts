import * as THREE from "three";
import { createDustCloudTexture, createTireRutTexture, createWaterSplashTexture } from "../textures.ts";
import { WATER_LEVEL } from "../terrain/circuit.ts";
import type { VehicleState } from "../types.ts";

interface ParticleSlot {
  active: boolean;
  kind: "dust" | "gravel" | "spark";
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  age: number;
  maxAge: number;
  sizeStart: number;
  sizeEnd: number;
  rot: number;
  vRot: number;
  r: number;
  g: number;
  b: number;
}

interface SplashSlot {
  active: boolean;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  age: number;
  maxAge: number;
  sizeStart: number;
  sizeEnd: number;
}

interface WakeRingSlot {
  active: boolean;
  x: number;
  z: number;
  age: number;
  maxAge: number;
  sizeStart: number;
  sizeEnd: number;
}

interface TireTrackRibbon {
  readonly mesh: THREE.Mesh;
  readonly posAttr: THREE.BufferAttribute;
  readonly uvAttr: THREE.BufferAttribute;
  readonly maxSegs: number;
  head: number;
  lastX: number;
  lastY: number;
  lastZ: number;
  hasLast: boolean;
  uvV: number;
}

const MAX_DUST = 320;
const MAX_SPLASH = 180;
const MAX_WAKES = 48;
const TRACK_SEGS_PER_WHEEL = 88;

/**
 * Ground-hugging segmented tire-rut ribbons (ZERO midair/floating strips!) +
 * organic FBM canyon red-earth dust clouds, tumbling dark gravel clods,
 * crisp granular turquoise-white water splash droplets + flat V-wake foam ripples,
 * and turbo exhaust ember sparks!
 */
export class SurfaceVfxSystem {
  readonly root: THREE.Group;
  private readonly ribbons: TireTrackRibbon[] = [];
  private readonly dustSlots: ParticleSlot[] = [];
  private readonly dustMesh: THREE.InstancedMesh;
  private readonly splashSlots: SplashSlot[] = [];
  private readonly splashMesh: THREE.InstancedMesh;
  private readonly wakeSlots: WakeRingSlot[] = [];
  private readonly wakeMesh: THREE.InstancedMesh;
  private readonly dummy = new THREE.Object3D();
  private readonly tmpColor = new THREE.Color();
  private readonly rotQuat = new THREE.Quaternion();
  private readonly zAxis = new THREE.Vector3(0, 0, 1);
  private dustCursor = 0;
  private splashCursor = 0;
  private wakeCursor = 0;
  private emitAccum = 0;
  private wakeAccum = 0;

  constructor(wheelCount = 6) {
    this.root = new THREE.Group();

    // 1. 6 Ground-Locked Segmented Tire-Rut Ribbons with feathered chevron tread texture!
    const rutTex = createTireRutTexture();
    const trackMat = new THREE.MeshBasicMaterial({
      map: rutTex,
      transparent: true,
      opacity: 0.62,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -4,
      polygonOffsetUnits: -4,
    });

    for (let w = 0; w < wheelCount; w++) {
      const quadCount = TRACK_SEGS_PER_WHEEL;
      const positions = new Float32Array(quadCount * 6 * 3);
      const uvs = new Float32Array(quadCount * 6 * 2);
      const geo = new THREE.BufferGeometry();
      const posAttr = new THREE.BufferAttribute(positions, 3);
      const uvAttr = new THREE.BufferAttribute(uvs, 2);
      posAttr.setUsage(THREE.DynamicDrawUsage);
      uvAttr.setUsage(THREE.DynamicDrawUsage);
      geo.setAttribute("position", posAttr);
      geo.setAttribute("uv", uvAttr);
      const mesh = new THREE.Mesh(geo, trackMat);
      mesh.frustumCulled = false;
      this.root.add(mesh);
      this.ribbons.push({
        mesh,
        posAttr,
        uvAttr,
        maxSegs: quadCount,
        head: 0,
        lastX: 0,
        lastY: 0,
        lastZ: 0,
        hasLast: false,
        uvV: 0,
      });
    }

    // 2. Organic FBM Canyon Red-Earth Dust Clouds + Gravel Clods + Turbo Sparks
    const dustTex = createDustCloudTexture();
    const partGeo = new THREE.PlaneGeometry(1, 1);
    const dustMat = new THREE.MeshBasicMaterial({
      map: dustTex,
      transparent: true,
      opacity: 0.72,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.dustMesh = new THREE.InstancedMesh(partGeo, dustMat, MAX_DUST);
    this.dustMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.dustMesh.frustumCulled = false;
    this.root.add(this.dustMesh);

    for (let i = 0; i < MAX_DUST; i++) {
      this.dustSlots.push({
        active: false,
        kind: "dust",
        x: 0,
        y: -999,
        z: 0,
        vx: 0,
        vy: 0,
        vz: 0,
        age: 0,
        maxAge: 1,
        sizeStart: 0.4,
        sizeEnd: 1.8,
        rot: 0,
        vRot: 0,
        r: 0.68,
        g: 0.4,
        b: 0.22,
      });
      this.hideInstance(this.dustMesh, i);
      this.dustMesh.setColorAt(i, this.tmpColor.setRGB(0.68, 0.4, 0.22));
    }

    // 3. Crisp Granular Water Droplet Splash Pool (NO giant milky riverbank fog clouds!)
    const splashTex = createWaterSplashTexture();
    const splashMat = new THREE.MeshBasicMaterial({
      map: splashTex,
      transparent: true,
      opacity: 0.88,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.splashMesh = new THREE.InstancedMesh(partGeo, splashMat, MAX_SPLASH);
    this.splashMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.splashMesh.frustumCulled = false;
    this.root.add(this.splashMesh);

    for (let i = 0; i < MAX_SPLASH; i++) {
      this.splashSlots.push({
        active: false,
        x: 0,
        y: -999,
        z: 0,
        vx: 0,
        vy: 0,
        vz: 0,
        age: 0,
        maxAge: 0.6,
        sizeStart: 0.3,
        sizeEnd: 1.0,
      });
      this.hideInstance(this.splashMesh, i);
      this.splashMesh.setColorAt(i, this.tmpColor.setRGB(0.86, 0.98, 0.99));
    }

    // 4. Organic Feathered Water Foam Wake Decals on Turquoise River Surface (NO rigid CAD rings!)
    const wakeGeo = new THREE.PlaneGeometry(1.0, 1.0);
    wakeGeo.rotateX(-Math.PI / 2);
    const wakeMat = new THREE.MeshBasicMaterial({
      map: splashTex,
      color: 0xdafafa,
      transparent: true,
      opacity: 0.34,
      depthWrite: false,
    });
    this.wakeMesh = new THREE.InstancedMesh(wakeGeo, wakeMat, MAX_WAKES);
    this.wakeMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.wakeMesh.frustumCulled = false;
    this.root.add(this.wakeMesh);

    for (let i = 0; i < MAX_WAKES; i++) {
      this.wakeSlots.push({ active: false, x: 0, z: 0, age: 0, maxAge: 1, sizeStart: 0.5, sizeEnd: 3.5 });
      this.hideInstance(this.wakeMesh, i);
    }
  }

  private hideInstance(mesh: THREE.InstancedMesh, i: number): void {
    this.dummy.position.set(0, -999, 0);
    this.dummy.scale.setScalar(0.0001);
    this.dummy.rotation.set(0, 0, 0);
    this.dummy.updateMatrix();
    mesh.setMatrixAt(i, this.dummy.matrix);
  }

  reset(): void {
    for (const r of this.ribbons) {
      r.hasLast = false;
      r.head = 0;
      r.uvV = 0;
      (r.posAttr.array as Float32Array).fill(0);
      r.posAttr.needsUpdate = true;
    }
    for (let i = 0; i < MAX_DUST; i++) {
      this.dustSlots[i]!.active = false;
      this.hideInstance(this.dustMesh, i);
    }
    for (let i = 0; i < MAX_SPLASH; i++) {
      this.splashSlots[i]!.active = false;
      this.hideInstance(this.splashMesh, i);
    }
    for (let i = 0; i < MAX_WAKES; i++) {
      this.wakeSlots[i]!.active = false;
      this.hideInstance(this.wakeMesh, i);
    }
    this.dustMesh.instanceMatrix.needsUpdate = true;
    this.splashMesh.instanceMatrix.needsUpdate = true;
    this.wakeMesh.instanceMatrix.needsUpdate = true;
  }

  private spawnDust(cfg: Omit<ParticleSlot, "active" | "age" | "rot" | "vRot">): void {
    const slot = this.dustSlots[this.dustCursor]!;
    this.dustCursor = (this.dustCursor + 1) % MAX_DUST;
    slot.active = true;
    slot.age = 0;
    slot.kind = cfg.kind;
    slot.x = cfg.x;
    slot.y = cfg.y;
    slot.z = cfg.z;
    slot.vx = cfg.vx;
    slot.vy = cfg.vy;
    slot.vz = cfg.vz;
    slot.maxAge = cfg.maxAge;
    slot.sizeStart = cfg.sizeStart;
    slot.sizeEnd = cfg.sizeEnd;
    slot.rot = Math.random() * Math.PI * 2;
    slot.vRot = (Math.random() - 0.5) * 2.2;
    slot.r = cfg.r;
    slot.g = cfg.g;
    slot.b = cfg.b;
  }

  private spawnSplash(cfg: Omit<SplashSlot, "active" | "age">): void {
    const slot = this.splashSlots[this.splashCursor]!;
    this.splashCursor = (this.splashCursor + 1) % MAX_SPLASH;
    slot.active = true;
    slot.age = 0;
    slot.x = cfg.x;
    slot.y = cfg.y;
    slot.z = cfg.z;
    slot.vx = cfg.vx;
    slot.vy = cfg.vy;
    slot.vz = cfg.vz;
    slot.maxAge = cfg.maxAge;
    slot.sizeStart = cfg.sizeStart;
    slot.sizeEnd = cfg.sizeEnd;
  }

  private spawnWake(x: number, z: number): void {
    const slot = this.wakeSlots[this.wakeCursor]!;
    this.wakeCursor = (this.wakeCursor + 1) % MAX_WAKES;
    slot.active = true;
    slot.age = 0;
    slot.x = x;
    slot.z = z;
    slot.maxAge = 0.85;
    slot.sizeStart = 0.65;
    slot.sizeEnd = 3.2;
  }

  emitLandingShockRing(x: number, y: number, z: number, intensity: number): void {
    const count = Math.round(14 + intensity * 14);
    for (let i = 0; i < count; i++) {
      const ang = (i / count) * Math.PI * 2 + (Math.random() - 0.5) * 0.25;
      const spd = (3.4 + Math.random() * 4.2) * (0.65 + intensity * 0.7);
      this.spawnDust({
        kind: "dust",
        x: x + Math.cos(ang) * 1.5,
        y: y + 0.25,
        z: z + Math.sin(ang) * 1.5,
        vx: Math.cos(ang) * spd,
        vy: 1.0 + Math.random() * 1.9 * intensity,
        vz: Math.sin(ang) * spd,
        maxAge: 0.68 + Math.random() * 0.45,
        sizeStart: 0.75 + intensity * 0.35,
        sizeEnd: 2.3 + intensity * 1.4,
        r: 0.7,
        g: 0.42,
        b: 0.23,
      });
    }
  }

  private stampTrackQuad(
    ribbon: TireTrackRibbon,
    x0: number,
    y0: number,
    z0: number,
    x1: number,
    y1: number,
    z1: number,
    halfW: number,
  ): void {
    const dx = x1 - x0;
    const dz = z1 - z0;
    const len = Math.hypot(dx, dz);
    if (len < 0.01) return;
    const rx = (-dz / len) * halfW;
    const rz = (dx / len) * halfW;

    const base = ribbon.head * 18;
    const uvBase = ribbon.head * 12;
    const p = ribbon.posAttr.array as Float32Array;
    const uv = ribbon.uvAttr.array as Float32Array;

    const ax = x0 - rx, az = z0 - rz;
    const bx = x0 + rx, bz = z0 + rz;
    const cx = x1 + rx, cz = z1 + rz;
    const dxp = x1 - rx, dzp = z1 - rz;

    // Strictly ground-hugging (+0.024m with polygonOffset!)
    const ya = y0 + 0.024;
    const yb = y1 + 0.024;

    p[base + 0] = ax; p[base + 1] = ya; p[base + 2] = az;
    p[base + 3] = bx; p[base + 4] = ya; p[base + 5] = bz;
    p[base + 6] = cx; p[base + 7] = yb; p[base + 8] = cz;

    p[base + 9] = ax; p[base + 10] = ya; p[base + 11] = az;
    p[base + 12] = cx; p[base + 13] = yb; p[base + 14] = cz;
    p[base + 15] = dxp; p[base + 16] = yb; p[base + 17] = dzp;

    const v0 = ribbon.uvV;
    const v1 = v0 + len * 0.9;
    ribbon.uvV = v1;

    uv[uvBase + 0] = 0; uv[uvBase + 1] = v0;
    uv[uvBase + 2] = 1; uv[uvBase + 3] = v0;
    uv[uvBase + 4] = 1; uv[uvBase + 5] = v1;
    uv[uvBase + 6] = 0; uv[uvBase + 7] = v0;
    uv[uvBase + 8] = 1; uv[uvBase + 9] = v1;
    uv[uvBase + 10] = 0; uv[uvBase + 11] = v1;

    ribbon.head = (ribbon.head + 1) % ribbon.maxSegs;
    ribbon.posAttr.needsUpdate = true;
    ribbon.uvAttr.needsUpdate = true;
  }

  update(dt: number, _timeSec: number, vehicle: VehicleState, camera: THREE.Camera): void {
    const speedMag = Math.abs(vehicle.forwardSpeed);
    const sinY = Math.sin(vehicle.yaw);
    const cosY = Math.cos(vehicle.yaw);

    // 1. Strict Ground-Locked Tire-Rut Ribbons (ZERO midair spans across drops, rocks, or jumps!)
    for (let i = 0; i < vehicle.wheels.length && i < this.ribbons.length; i++) {
      const w = vehicle.wheels[i]!;
      const rib = this.ribbons[i]!;
      const strictlyGroundedDirt =
        !vehicle.airborne &&
        speedMag > 1.4 &&
        w.gap < 0.032 &&
        w.load > 0.35 &&
        (w.surface === "dirt" || w.surface === "gravel");

      if (!strictlyGroundedDirt) {
        rib.hasLast = false;
        continue;
      }

      if (!rib.hasLast) {
        rib.lastX = w.worldX;
        rib.lastY = w.groundY;
        rib.lastZ = w.worldZ;
        rib.hasLast = true;
      } else {
        const stepDist = Math.hypot(w.worldX - rib.lastX, w.worldZ - rib.lastZ);
        const heightJump = Math.abs(w.groundY - rib.lastY);
        // Break ribbon immediately on any sudden ledge drop, jump, or teleport!
        if (stepDist > 1.35 || heightJump > 0.18) {
          rib.lastX = w.worldX;
          rib.lastY = w.groundY;
          rib.lastZ = w.worldZ;
        } else if (stepDist >= 0.34) {
          this.stampTrackQuad(
            rib,
            rib.lastX,
            rib.lastY,
            rib.lastZ,
            w.worldX,
            w.groundY,
            w.worldZ,
            w.spec.width * 0.44,
          );
          rib.lastX = w.worldX;
          rib.lastY = w.groundY;
          rib.lastZ = w.worldZ;
        }
      }
    }

    // 2. Emit Dynamic Red-Earth Dust Plumes, Gravel Clods, Crisp Water Splashes & Turbo Sparks!
    this.emitAccum += dt * (speedMag > 1.5 ? 54 : 8);
    this.wakeAccum += dt * (speedMag > 1.5 ? 14 : 0);

    while (this.emitAccum >= 1) {
      this.emitAccum -= 1;

      // Turbo exhaust hot orange ember sparks!
      if (vehicle.turboActive && Math.random() < 0.72) {
        const side = Math.random() > 0.5 ? 0.46 : -0.46;
        const ex = vehicle.x + cosY * side - sinY * 3.1;
        const ez = vehicle.z - sinY * side - cosY * 3.1;
        this.spawnDust({
          kind: "spark",
          x: ex + (Math.random() - 0.5) * 0.16,
          y: vehicle.y + 2.0 + (Math.random() - 0.5) * 0.14,
          z: ez + (Math.random() - 0.5) * 0.16,
          vx: -sinY * (speedMag + 7 + Math.random() * 5) + (Math.random() - 0.5) * 2.2,
          vy: 1.4 + Math.random() * 2.4,
          vz: -cosY * (speedMag + 7 + Math.random() * 5) + (Math.random() - 0.5) * 2.2,
          maxAge: 0.24 + Math.random() * 0.2,
          sizeStart: 0.16,
          sizeEnd: 0.04,
          r: 1.0,
          g: 0.72,
          b: 0.25,
        });
      }

      for (const w of vehicle.wheels) {
        if (w.gap > 0.12) continue;

        if (w.surface === "water" && w.waterDepth > 0.04 && speedMag > 1.4) {
          // Crisp granular parabolic water-droplet splashes (compact size — NEVER milky fog wall!)
          const sprayAmt = Math.min(1, speedMag / 14 + w.waterDepth * 0.9);
          if (Math.random() < 0.86 * sprayAmt) {
            const sideDir = w.spec.side;
            const sideSpeed = sideDir * (2.4 + Math.random() * 3.2) * sprayAmt;
            this.spawnSplash({
              x: w.worldX - sinY * 0.45 + cosY * sideDir * 0.35 + (Math.random() - 0.5) * 0.28,
              y: WATER_LEVEL + 0.16,
              z: w.worldZ - cosY * 0.45 - sinY * sideDir * 0.35 + (Math.random() - 0.5) * 0.28,
              vx: -sinY * (speedMag * 0.24 + 1.4) + cosY * sideSpeed + (Math.random() - 0.5) * 1.2,
              vy: (3.2 + Math.random() * 3.8) * sprayAmt,
              vz: -cosY * (speedMag * 0.24 + 1.4) - sinY * sideSpeed + (Math.random() - 0.5) * 1.2,
              maxAge: 0.48 + Math.random() * 0.28,
              sizeStart: 0.28 + sprayAmt * 0.18,
              sizeEnd: 0.78 + sprayAmt * 0.56,
            });
          }
        } else if ((w.surface === "dirt" || w.surface === "gravel" || w.surface === "rock") && speedMag > 2.6) {
          const dustChance = Math.min(0.85, (speedMag / 24) * 0.48 + w.slip * 0.52 + (vehicle.turboActive ? 0.24 : 0));
          if (Math.random() < dustChance * 0.5) {
            if (Math.random() < 0.34) {
              // Parabolic flying dark canyon gravel clod / pebble!
              this.spawnDust({
                kind: "gravel",
                x: w.worldX - sinY * 0.45 + (Math.random() - 0.5) * 0.32,
                y: w.groundY + 0.14,
                z: w.worldZ - cosY * 0.45 + (Math.random() - 0.5) * 0.32,
                vx: -sinY * (2.8 + speedMag * 0.3) + (Math.random() - 0.5) * 2.8,
                vy: 2.6 + Math.random() * 3.4,
                vz: -cosY * (2.8 + speedMag * 0.3) + (Math.random() - 0.5) * 2.8,
                maxAge: 0.42 + Math.random() * 0.26,
                sizeStart: 0.17,
                sizeEnd: 0.13,
                r: 0.34,
                g: 0.2,
                b: 0.12,
              });
            } else {
              // Billowing warm ochre-terracotta red-earth dust puff (ZERO white beams!)
              const warmVar = 0.88 + Math.random() * 0.24;
              this.spawnDust({
                kind: "dust",
                x: w.worldX - sinY * 0.52 + (Math.random() - 0.5) * 0.45,
                y: w.groundY + 0.26,
                z: w.worldZ - cosY * 0.52 + (Math.random() - 0.5) * 0.45,
                vx: -sinY * (1.1 + speedMag * 0.12) + (Math.random() - 0.5) * 1.9,
                vy: 0.8 + Math.random() * 1.35 + (vehicle.turboActive ? 0.45 : 0),
                vz: -cosY * (1.1 + speedMag * 0.12) + (Math.random() - 0.5) * 1.9,
                maxAge: 0.65 + Math.random() * 0.5,
                sizeStart: 0.52 + (vehicle.turboActive ? 0.25 : 0),
                sizeEnd: 2.05 + Math.random() * 0.95,
                r: (w.surface === "gravel" ? 0.62 : 0.72) * warmVar,
                g: (w.surface === "gravel" ? 0.54 : 0.43) * warmVar,
                b: (w.surface === "gravel" ? 0.44 : 0.24) * warmVar,
              });
            }
          }
        }
      }
    }

    // Spawn flat expanding V-wake foam ripples on river water surface!
    while (this.wakeAccum >= 1) {
      this.wakeAccum -= 1;
      for (const w of vehicle.wheels) {
        if (w.surface === "water" && w.waterDepth > 0.06 && w.gap < 0.12 && (w.spec.axle === 0 || w.spec.axle === 2)) {
          this.spawnWake(w.worldX, w.worldZ);
        }
      }
    }

    // 3. Integrate & Render Dust / Gravel / Sparks Pool
    const camQuat = camera.quaternion;
    for (let i = 0; i < MAX_DUST; i++) {
      const p = this.dustSlots[i]!;
      if (!p.active) continue;
      p.age += dt;
      if (p.age >= p.maxAge) {
        p.active = false;
        this.hideInstance(this.dustMesh, i);
        continue;
      }
      const lifeT = p.age / p.maxAge;
      const drag = p.kind === "gravel" ? 0.5 : p.kind === "spark" ? 1.1 : 2.6;
      const grav = p.kind === "gravel" ? 14.5 : p.kind === "spark" ? 5.5 : -0.3;
      p.vx *= Math.exp(-drag * dt);
      p.vz *= Math.exp(-drag * dt);
      p.vy -= grav * dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.z += p.vz * dt;
      p.rot += p.vRot * dt;

      const fade = Math.sin(Math.min(1, lifeT * 5) * Math.PI * 0.5) * (1 - lifeT * lifeT);
      const size = (p.sizeStart + (p.sizeEnd - p.sizeStart) * Math.sqrt(lifeT)) * Math.max(0.02, fade > 0.04 ? 1 : 0.02);

      this.dummy.position.set(p.x, p.y, p.z);
      this.rotQuat.setFromAxisAngle(this.zAxis, p.rot);
      this.dummy.quaternion.copy(camQuat).multiply(this.rotQuat);
      this.dummy.scale.setScalar(size);
      this.dummy.updateMatrix();
      this.dustMesh.setMatrixAt(i, this.dummy.matrix);

      const lum = p.kind === "spark" ? 1.0 : 0.55 + fade * 0.45;
      this.tmpColor.setRGB(p.r * lum, p.g * lum, p.b * lum);
      this.dustMesh.setColorAt(i, this.tmpColor);
    }
    this.dustMesh.instanceMatrix.needsUpdate = true;
    if (this.dustMesh.instanceColor) this.dustMesh.instanceColor.needsUpdate = true;

    // 4. Integrate & Render Crisp Granular Water Splash Droplets
    for (let i = 0; i < MAX_SPLASH; i++) {
      const s = this.splashSlots[i]!;
      if (!s.active) continue;
      s.age += dt;
      if (s.age >= s.maxAge || s.y < WATER_LEVEL - 0.15) {
        s.active = false;
        this.hideInstance(this.splashMesh, i);
        continue;
      }
      const lifeT = s.age / s.maxAge;
      s.vx *= Math.exp(-1.1 * dt);
      s.vz *= Math.exp(-1.1 * dt);
      s.vy -= 12.8 * dt;
      s.x += s.vx * dt;
      s.y += s.vy * dt;
      s.z += s.vz * dt;

      const fade = 1 - lifeT * lifeT;
      const size = (s.sizeStart + (s.sizeEnd - s.sizeStart) * Math.sqrt(lifeT)) * Math.max(0.05, fade);
      this.dummy.position.set(s.x, s.y, s.z);
      this.dummy.quaternion.copy(camQuat);
      this.dummy.scale.setScalar(size);
      this.dummy.updateMatrix();
      this.splashMesh.setMatrixAt(i, this.dummy.matrix);
    }
    this.splashMesh.instanceMatrix.needsUpdate = true;

    // 5. Integrate & Render Expanding River V-Wake Foam Rings
    for (let i = 0; i < MAX_WAKES; i++) {
      const wk = this.wakeSlots[i]!;
      if (!wk.active) continue;
      wk.age += dt;
      if (wk.age >= wk.maxAge) {
        wk.active = false;
        this.hideInstance(this.wakeMesh, i);
        continue;
      }
      const t = wk.age / wk.maxAge;
      const sc = (wk.sizeStart + (wk.sizeEnd - wk.sizeStart) * Math.sqrt(t)) * (1 - t * 0.35);
      this.dummy.position.set(wk.x, WATER_LEVEL + 0.03, wk.z);
      this.dummy.rotation.set(0, i * 1.7, 0);
      this.dummy.scale.set(sc, 1, sc);
      this.dummy.updateMatrix();
      this.wakeMesh.setMatrixAt(i, this.dummy.matrix);
    }
    this.wakeMesh.instanceMatrix.needsUpdate = true;
  }
}

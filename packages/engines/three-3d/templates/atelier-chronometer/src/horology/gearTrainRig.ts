import * as THREE from "three";
import { ALLOYS, type MaterialLibrary } from "../studio/alloyMaterials.ts";
import type { GearTeeth, NodeSimState, SimulationState } from "../types.ts";
import {
  AlloyBatchBuilder,
  buildInvoluteGearGroup,
  gearPitchRadius,
} from "./geometryBuilders.ts";
import { VAULT_CENTER } from "./vaultIris.ts";

const GEAR_Z = 26;
const TWO_PI = Math.PI * 2;

interface NodeVisual {
  readonly id: string;
  readonly kind: NodeSimState["kind"];
  readonly container: THREE.Group;
  readonly hitMesh: THREE.Mesh;
  gearGroup: THREE.Group | null;
  gearTeeth: GearTeeth | null;
  jewelMesh: THREE.Mesh | null;
  jewelMat: THREE.MeshPhysicalMaterial | null;
  /** Refined engraved brass vernier crosshair ring on open axle sockets. */
  socketRing?: THREE.Mesh;
  socketRingMat?: THREE.MeshBasicMaterial;
  /** Physical animated brass clutch reverser lever. */
  clutchLever?: THREE.Group;
  clutchJewelMat?: THREE.MeshPhysicalMaterial;
  /** Vault Core directional chevron & restrained metallic status halo. */
  vaultRingMat?: THREE.MeshBasicMaterial;
  vaultRing?: THREE.Mesh;
  /** Mechanical transfer pinion spinning when Vault Core delivers torque upward! */
  transferPinion?: THREE.Group;
}

interface MeshContactSpark {
  readonly mesh: THREE.Mesh;
  readonly mat: THREE.ShaderMaterial;
  readonly fromId: string;
  readonly toId: string;
}

export interface GearTrainRig {
  readonly root: THREE.Group;
  readonly interactMeshes: THREE.Mesh[];
  rebuildForState(
    state: SimulationState,
    requiredDirs: ReadonlyMap<string, number>,
    jewelKinds: ReadonlyMap<string, "ruby" | "sapphire" | "amber">,
  ): void;
  update(
    state: SimulationState,
    hoveredNodeId: string | null,
    selectedTeeth: GearTeeth,
    canFitHover: boolean,
    wouldMeshHover: boolean,
    elapsed: number,
  ): void;
  dispose(): void;
}

/**
 * Whisper-fine warm champagne-gold metallic glint pulse positioned at the EXACT
 * involute pitch-circle meshing contact point between two powered gears.
 * Replaces sci-fi neon wires with authentic Swiss watchmaking physical restraint!
 */
function createContactSparkMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    uniforms: {
      uTime: { value: 0 },
      uActive: { value: 0 },
    },
    vertexShader: `varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`,
    fragmentShader: `varying vec2 vUv;
uniform float uTime;
uniform float uActive;
void main() {
  vec2 p = (vUv - 0.5) * 2.0;
  float r = length(p);
  float pulse = 0.65 + 0.35 * sin(uTime * 11.0);
  float core = exp(-r * r * 14.0);
  // Crisp delicate 4-point star optical glint right where teeth kiss
  float star = exp(-abs(p.x) * 18.0) * exp(-abs(p.y) * 3.8) + exp(-abs(p.y) * 18.0) * exp(-abs(p.x) * 3.8);
  float val = (core * 0.85 + star * 0.42) * pulse * uActive;
  vec3 col = mix(vec3(1.45, 1.05, 0.44), vec3(1.9, 1.72, 1.28), core);
  gl_FragColor = vec4(col * val, clamp(val, 0.0, 0.92));
}`,
  });
}

function buildDirectionalChevronRing(radius: number, ccw: boolean): THREE.Group {
  const g = new THREE.Group();
  const arrowCount = 4;
  const shape = new THREE.Shape();
  shape.moveTo(-4.2, -2.1);
  shape.lineTo(4.0, 0);
  shape.lineTo(-4.2, 2.1);
  shape.lineTo(-2.0, 0);
  shape.closePath();
  const arrowGeo = new THREE.ShapeGeometry(shape);
  const mat = new THREE.MeshBasicMaterial({
    color: ccw ? 0x62B8FF : 0xF5CB69,
    transparent: true,
    opacity: 0.88,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  for (let i = 0; i < arrowCount; i++) {
    const a = (i / arrowCount) * TWO_PI + Math.PI * 0.25;
    const m = new THREE.Mesh(arrowGeo, mat);
    m.position.set(Math.cos(a) * radius, Math.sin(a) * radius, 0);
    m.rotation.z = a + (ccw ? Math.PI * 0.5 : -Math.PI * 0.5);
    g.add(m);
  }
  return g;
}

/**
 * Renders the front interactive horological puzzle stage (Story 3, Z = +26):
 * - Stepped machined brass & anthracite axle towers rising through the openworked dial
 * - Dynamically mounted high-precision involute gears (12T / 18T / 24T)
 * - Physical clickable Brass Reverser Clutch levers
 * - Pure Haute-Horlogerie torque feedback: blazing synthetic ruby/sapphire jewel fire,
 *   delicate champagne-gold pitch-contact glints where teeth physically mesh,
 *   and solid machined brass bevel-transfer shafts & pinions climbing to the Iris Vault!
 */
export function createGearTrainRig(materials: MaterialLibrary): GearTrainRig {
  const root = new THREE.Group();
  const stageGroup = new THREE.Group();
  root.add(stageGroup);

  const nodeVisuals = new Map<string, NodeVisual>();
  const contactSparks: MeshContactSpark[] = [];
  const interactMeshes: THREE.Mesh[] = [];
  let chamberDisposables: Array<{ dispose(): void }> = [];

  // Translucent 3D Ghost Preview Gears for instant zero-hitch hover feedback (12T, 18T, 24T)
  const ghostGroup = new THREE.Group();
  ghostGroup.visible = false;
  root.add(ghostGroup);
  const ghostMat = new THREE.MeshStandardMaterial({
    color: 0xF5D98C,
    emissive: 0xCFA042,
    emissiveIntensity: 0.65,
    transparent: true,
    opacity: 0.40,
    roughness: 0.16,
    metalness: 0.65,
    depthWrite: false,
  });
  const ghostByTeeth = new Map<GearTeeth, THREE.Group>();
  for (const t of [12, 18, 24] as const) {
    const built = buildInvoluteGearGroup(materials, {
      teeth: t,
      thickness: 8.5,
      jewel: "none",
    });
    built.group.traverse((obj) => {
      if (obj instanceof THREE.Mesh) {
        obj.material = ghostMat;
        obj.castShadow = false;
        obj.receiveShadow = false;
      }
    });
    built.group.visible = false;
    ghostGroup.add(built.group);
    ghostByTeeth.set(t, built.group);
  }

  function clearStage(): void {
    while (stageGroup.children.length > 0) {
      stageGroup.remove(stageGroup.children[0]!);
    }
    nodeVisuals.clear();
    contactSparks.length = 0;
    interactMeshes.length = 0;
    for (const d of chamberDisposables) d.dispose();
    chamberDisposables = [];
  }

  function buildGearForNode(
    node: NodeSimState,
    teeth: GearTeeth,
    jewel: "ruby" | "sapphire" | "amber",
  ): { group: THREE.Group; jewelMesh: THREE.Mesh | null; jewelMat: THREE.MeshPhysicalMaterial | null } {
    const rimFinish =
      node.kind === "drive"
        ? ALLOYS.satinGold
        : node.kind === "vault"
          ? ALLOYS.roseCopper
          : node.kind === "clutch"
            ? ALLOYS.watchSteel
            : teeth === 24
              ? ALLOYS.champagneBrass
              : teeth === 18
                ? ALLOYS.satinGold
                : ALLOYS.roseCopper;
    const hubFinish =
      node.kind === "clutch"
        ? ALLOYS.flameBluedSteel
        : node.kind === "vault"
          ? ALLOYS.polishedGold
          : ALLOYS.mirrorSteel;

    const built = buildInvoluteGearGroup(materials, {
      teeth,
      thickness: node.kind === "drive" ? 11.0 : 9.0,
      rimFinish,
      hubFinish,
      jewel,
    });
    let clonedJewelMat: THREE.MeshPhysicalMaterial | null = null;
    if (built.jewelMesh) {
      clonedJewelMat = (built.jewelMesh.material as THREE.MeshPhysicalMaterial).clone();
      built.jewelMesh.material = clonedJewelMat;
      chamberDisposables.push(clonedJewelMat);
    }
    built.group.traverse((child) => {
      if (child instanceof THREE.Mesh && child.geometry) {
        chamberDisposables.push(child.geometry);
      }
    });
    return { group: built.group, jewelMesh: built.jewelMesh, jewelMat: clonedJewelMat };
  }

  function rebuildForState(
    state: SimulationState,
    requiredDirs: ReadonlyMap<string, number>,
    jewelKinds: ReadonlyMap<string, "ruby" | "sapphire" | "amber">,
  ): void {
    clearStage();

    // 1. Build stepped horological axle towers, skeleton bridge rails & mechanical vault drive arbors
    const postB = new AlloyBatchBuilder();
    for (const node of state.nodes) {
      // Tall turned mirror-steel axle arbor spanning from Story 1 rear plate (-96) up to Story 3 (+32)!
      postB.addRod(ALLOYS.mirrorSteel, [node.x, node.y, -96], [node.x, node.y, GEAR_Z + 6], 4.2, 3.8, 28);
      postB.addDisc(ALLOYS.anthracite, node.x, node.y, -16, 12, 8, 1.1, 0, 28);
      postB.addDisc(ALLOYS.anthracite, node.x, node.y, GEAR_Z - 12, 16.5, 9, 1.3, 0, 36);
      postB.addChamferedRing(ALLOYS.champagneBrass, node.x, node.y, GEAR_Z - 6.5, 14.5, 3.4, 5.5, 0.7, 36);

      if (node.kind === "socket") {
        // Raised brass locator crown tip + 4 tiny vernier ticks around empty axle socket
        postB.addDisc(ALLOYS.polishedGold, node.x, node.y, GEAR_Z + 6, 5.8, 3.8, 0.9, 0, 28);
        for (let t = 0; t < 4; t++) {
          const a = (t * Math.PI) * 0.5;
          postB.addBox(
            ALLOYS.satinGold,
            node.x + Math.cos(a) * 16.5,
            node.y + Math.sin(a) * 16.5,
            GEAR_Z - 6,
            4.2,
            1.4,
            1.8,
            t * 90,
            0.25,
          );
        }
      } else if (node.kind === "vault") {
        const pr = gearPitchRadius(node.teeth ?? 18);
        postB.addChamferedRing(ALLOYS.bottleGreenEnamel, node.x, node.y, GEAR_Z - 8.5, pr + 9.5, 6.2, 6.5, 0.75, 64);
        postB.addChamferedRing(ALLOYS.polishedGold, node.x, node.y, GEAR_Z - 5, pr + 10.5, 2.2, 3.4, 0.45, 64);
      } else if (node.kind === "drive") {
        const pr = gearPitchRadius(node.teeth ?? 18);
        postB.addChamferedRing(ALLOYS.roseCopper, node.x, node.y, GEAR_Z - 9, pr + 7.5, 4.8, 6.5, 0.85, 64);
      }
    }

    // Pierced anthracite & brass structural bridge bars linking neighboring axles (Z = +10)
    const sparkGeo = new THREE.PlaneGeometry(18, 18);
    chamberDisposables.push(sparkGeo);
    for (let i = 0; i < state.nodes.length; i++) {
      for (let j = i + 1; j < state.nodes.length; j++) {
        const a = state.nodes[i]!;
        const b = state.nodes[j]!;
        const d = Math.hypot(b.x - a.x, b.y - a.y);
        if (d <= 76) {
          postB.addBridgeLink(ALLOYS.anthracite, a.x, a.y, b.x, b.y, GEAR_Z - 14, 11, 5.8, false, ALLOYS.flameBluedSteel);
          // Delicate optical pitch-contact glint plane (positioned dynamically at exact pitch contact!)
          const mat = createContactSparkMaterial();
          const mesh = new THREE.Mesh(sparkGeo, mat);
          mesh.position.set((a.x + b.x) * 0.5, (a.y + b.y) * 0.5, GEAR_Z + 5.6);
          stageGroup.add(mesh);
          chamberDisposables.push(mat);
          contactSparks.push({ mesh, mat, fromId: a.id, toId: b.id });
        }
      }
    }

    // Solid Machined Mechanical Bevel-Drive Transfer Shafts climbing from each Vault Core
    // cleanly up to the Story 4 Central Iris Vault Turret (ZERO neon laser tubes!)
    for (const node of state.nodes) {
      if (node.kind !== "vault") continue;
      const dx = VAULT_CENTER.x - node.x;
      const dy = VAULT_CENTER.y - node.y;
      const len = Math.hypot(dx, dy);
      const ux = dx / Math.max(1, len);
      const uy = dy / Math.max(1, len);
      const p0: [number, number, number] = [node.x + ux * 18, node.y + uy * 18, GEAR_Z - 12];
      const p1: [number, number, number] = [VAULT_CENTER.x - ux * 58, VAULT_CENTER.y - uy * 58, VAULT_CENTER.z - 22];
      // Twin-collar machined steel drive shaft with brass bearing pillow blocks
      postB.addRod(ALLOYS.mirrorSteel, p0, p1, 2.2, 2.2, 16);
      const mx = (p0[0] + p1[0]) * 0.5;
      const my = (p0[1] + p1[1]) * 0.5;
      const mz = (p0[2] + p1[2]) * 0.5;
      postB.addDisc(ALLOYS.champagneBrass, mx, my, mz, 5.4, 6.2, 0.8, 0, 20);
      postB.addSlottedScrew(ALLOYS.flameBluedSteel, mx, my, mz + 3.4, 1.8, 45);
    }

    const postMesh = postB.compile(materials.alloyMaterial);
    stageGroup.add(postMesh);
    chamberDisposables.push(postMesh.geometry);

    // 2. Create interactive per-node containers, gears, socket vernier rings & clutch levers
    const hitMat = new THREE.MeshBasicMaterial({ visible: false });
    chamberDisposables.push(hitMat);

    for (const node of state.nodes) {
      const container = new THREE.Group();
      container.position.set(node.x, node.y, GEAR_Z);
      stageGroup.add(container);

      const hitR = node.kind === "socket" ? 26 : node.kind === "clutch" ? 30 : 24;
      const hitGeo = new THREE.CylinderGeometry(hitR, hitR, 28, 20);
      hitGeo.rotateX(Math.PI * 0.5);
      const hitMesh = new THREE.Mesh(hitGeo, hitMat);
      hitMesh.position.set(node.x, node.y, GEAR_Z + 4);
      hitMesh.userData = { interactKind: node.kind, nodeId: node.id };
      stageGroup.add(hitMesh);
      chamberDisposables.push(hitGeo);
      if (node.kind === "socket" || node.kind === "clutch") {
        interactMeshes.push(hitMesh);
      }

      const visual: NodeVisual = {
        id: node.id,
        kind: node.kind,
        container,
        hitMesh,
        gearGroup: null,
        gearTeeth: null,
        jewelMesh: null,
        jewelMat: null,
      };

      // Refined hairline golden vernier cue ring on open brass axle sockets
      if (node.kind === "socket") {
        const ringGeo = new THREE.RingGeometry(17.5, 19.8, 56);
        const ringMat = new THREE.MeshBasicMaterial({
          color: 0xF5CE74,
          transparent: true,
          opacity: 0.72,
          side: THREE.DoubleSide,
          depthWrite: false,
        });
        const ring = new THREE.Mesh(ringGeo, ringMat);
        ring.position.z = -4.2;
        container.add(ring);
        chamberDisposables.push(ringGeo, ringMat);
        visual.socketRing = ring;
        visual.socketRingMat = ringMat;
      }

      // Physical clickable Brass Reverser Clutch Lever mounted on front of clutch hub!
      if (node.kind === "clutch") {
        const lever = new THREE.Group();
        lever.position.z = 13;
        const levB = new AlloyBatchBuilder();
        levB.addChamferedRing(ALLOYS.anthracite, 0, 0, -2, 13.5, 4.5, 4.4, 0.7, 36);
        levB.addBridgeLink(ALLOYS.polishedGold, 0, 0, 0, 26, 0, 6.2, 4.4, false, ALLOYS.flameBluedSteel);
        levB.addDisc(ALLOYS.satinGold, 0, 27, 2.2, 6.6, 7.6, 1.5, 0, 28);
        const levMesh = levB.compile(materials.alloyMaterial);
        lever.add(levMesh);
        chamberDisposables.push(levMesh.geometry);

        const cjGeo = new THREE.SphereGeometry(3.8, 18, 12);
        const cjMat = materials.sapphireMaterial.clone();
        const cjMesh = new THREE.Mesh(cjGeo, cjMat);
        cjMesh.position.set(0, 27, 6.6);
        lever.add(cjMesh);
        chamberDisposables.push(cjGeo, cjMat);

        container.add(lever);
        visual.clutchLever = lever;
        visual.clutchJewelMat = cjMat;
      }

      // Vault Core directional chevron, restrained metallic bezel indicator & bevel transfer pinion
      if (node.kind === "vault") {
        const pr = gearPitchRadius(node.teeth ?? 18);
        const reqDir = requiredDirs.get(node.id) ?? 1;
        if (reqDir !== 0) {
          const chevrons = buildDirectionalChevronRing(pr + 7.2, reqDir < 0);
          chevrons.position.z = 5.8;
          container.add(chevrons);
          chevrons.traverse((ch) => {
            if (ch instanceof THREE.Mesh) {
              chamberDisposables.push(ch.geometry, ch.material as THREE.Material);
            }
          });
        }
        const vrGeo = new THREE.RingGeometry(pr + 10.6, pr + 12.8, 64);
        const vrMat = new THREE.MeshBasicMaterial({
          color: reqDir < 0 ? 0x5AB2FF : 0xF5CE74,
          transparent: true,
          opacity: 0.42,
          side: THREE.DoubleSide,
          depthWrite: false,
        });
        const vrMesh = new THREE.Mesh(vrGeo, vrMat);
        vrMesh.position.z = -3.8;
        container.add(vrMesh);
        chamberDisposables.push(vrGeo, vrMat);
        visual.vaultRing = vrMesh;
        visual.vaultRingMat = vrMat;

        // Miniature brass bevel transfer pinion perched on the upper shaft neck
        const dx = VAULT_CENTER.x - node.x;
        const dy = VAULT_CENTER.y - node.y;
        const len = Math.hypot(dx, dy);
        const pinion = buildInvoluteGearGroup(materials, {
          teeth: 10,
          module: 1.6,
          thickness: 4.6,
          spokes: 0,
          rimFinish: ALLOYS.polishedGold,
          hubFinish: ALLOYS.flameBluedSteel,
          jewel: "none",
        });
        pinion.group.position.set((dx / len) * (pr + 4), (dy / len) * (pr + 4), -10);
        container.add(pinion.group);
        pinion.group.traverse((ch) => {
          if (ch instanceof THREE.Mesh && ch.geometry) chamberDisposables.push(ch.geometry);
        });
        visual.transferPinion = pinion.group;
      }

      if (node.teeth !== null) {
        const built = buildGearForNode(node, node.teeth, jewelKinds.get(node.id) ?? "ruby");
        container.add(built.group);
        visual.gearGroup = built.group;
        visual.gearTeeth = node.teeth;
        visual.jewelMesh = built.jewelMesh;
        visual.jewelMat = built.jewelMat;
      }

      nodeVisuals.set(node.id, visual);
    }
  }

  return {
    root,
    interactMeshes,
    rebuildForState,
    update(state, hoveredNodeId, selectedTeeth, canFitHover, wouldMeshHover, elapsed) {
      let ghostPlaced = false;
      const nodeMap = new Map(state.nodes.map((n) => [n.id, n]));

      for (const node of state.nodes) {
        const vis = nodeVisuals.get(node.id);
        if (!vis) continue;

        if (vis.gearTeeth !== node.teeth) {
          if (vis.gearGroup) {
            vis.container.remove(vis.gearGroup);
            vis.gearGroup = null;
            vis.jewelMesh = null;
            vis.jewelMat = null;
          }
          vis.gearTeeth = node.teeth;
          if (node.teeth !== null) {
            const jewel = node.teeth === 24 ? "ruby" : node.teeth === 18 ? "amber" : "sapphire";
            const built = buildGearForNode(node, node.teeth, jewel);
            vis.container.add(built.group);
            vis.gearGroup = built.group;
            vis.jewelMesh = built.jewelMesh;
            vis.jewelMat = built.jewelMat;
          }
        }

        if (vis.gearGroup) {
          const snapEase = 1 + Math.sin(node.snapAnim * Math.PI) * 0.14 * (1 - node.snapAnim);
          const zPop = (1 - node.snapAnim) * 16;
          vis.gearGroup.rotation.z = node.angle;
          vis.gearGroup.scale.set(snapEase, snapEase, 1);
          vis.gearGroup.position.z = zPop;
        }

        if (vis.transferPinion && node.powered) {
          vis.transferPinion.rotation.z = -node.angle * 1.8;
        }

        const shakeX = node.rejectAnim > 0.01 ? Math.sin(elapsed * 55) * 4.5 * node.rejectAnim : 0;
        vis.container.position.x = node.x + shakeX;

        // Synthetic Ruby / Sapphire jewel fire ignites cleanly without overexposing to pink-white!
        if (vis.jewelMat) {
          const targetEmissive =
            node.kind === "vault"
              ? node.satisfied
                ? 0.58 + node.charge * 0.48
                : node.powered
                  ? 0.36 + 0.18 * Math.sin(elapsed * 8)
                  : 0.16
              : node.powered
                ? 0.46 + 0.16 * Math.sin(elapsed * 4.5 + node.x * 0.03)
                : 0.12;
          vis.jewelMat.emissiveIntensity = targetEmissive;
        }

        if (vis.socketRing && vis.socketRingMat) {
          const isHovered = hoveredNodeId === node.id;
          const empty = node.teeth === null;
          const pulse = 0.55 + 0.45 * Math.sin(elapsed * 3.6 + node.x * 0.05);
          if (empty) {
            vis.socketRing.visible = true;
            vis.socketRingMat.color.setHex(isHovered ? (canFitHover ? 0xFFE699 : 0xFF5D5D) : 0xF3CB6F);
            vis.socketRingMat.opacity = isHovered ? 0.94 : 0.38 + pulse * 0.44;
            const sc = isHovered ? 1.15 : 0.98 + pulse * 0.09;
            vis.socketRing.scale.set(sc, sc, 1);
          } else {
            vis.socketRing.visible = isHovered;
            vis.socketRingMat.color.setHex(0xFFE699);
            vis.socketRingMat.opacity = 0.62;
          }

          if (isHovered && (empty || node.teeth !== selectedTeeth)) {
            ghostPlaced = true;
            ghostGroup.visible = true;
            ghostGroup.position.set(node.x, node.y, GEAR_Z + 1.5);
            ghostGroup.rotation.z = elapsed * 0.55;
            for (const [t, g] of ghostByTeeth) {
              g.visible = t === selectedTeeth;
            }
            if (!canFitHover) {
              ghostMat.color.setHex(0xFF5A5A);
              ghostMat.emissive.setHex(0xD92B2B);
            } else if (wouldMeshHover) {
              ghostMat.color.setHex(0xFFE89E);
              ghostMat.emissive.setHex(0xE0A838);
            } else {
              ghostMat.color.setHex(0x9FB7D6);
              ghostMat.emissive.setHex(0x4672A8);
            }
          }
        }

        if (vis.clutchLever && vis.clutchJewelMat) {
          vis.clutchLever.rotation.z = -node.leverAnim * 0.52;
          const isHovered = hoveredNodeId === node.id;
          if (node.reversed) {
            vis.clutchJewelMat.color.setHex(0x2884FF);
            vis.clutchJewelMat.emissive.setHex(0x1B66E0);
            vis.clutchJewelMat.emissiveIntensity = isHovered ? 2.3 : 1.75;
          } else {
            vis.clutchJewelMat.color.setHex(0xF2B13A);
            vis.clutchJewelMat.emissive.setHex(0xBA7214);
            vis.clutchJewelMat.emissiveIntensity = isHovered ? 1.7 : 0.78;
          }
        }

        if (vis.vaultRing && vis.vaultRingMat) {
          if (node.satisfied) {
            vis.vaultRingMat.color.setHex(0xF6D478);
            vis.vaultRingMat.opacity = 0.65 + node.charge * 0.30;
          } else if (node.powered) {
            vis.vaultRingMat.color.setHex(0xFF6B3D);
            vis.vaultRingMat.opacity = 0.42 + 0.42 * Math.sin(elapsed * 7.5);
          } else {
            vis.vaultRingMat.color.setHex(0x557399);
            vis.vaultRingMat.opacity = 0.24;
          }
        }
      }

      if (!ghostPlaced) {
        ghostGroup.visible = false;
      }

      // Position delicate warm-gold metallic micro-glint pulses EXACTLY at pitch-circle meshing contact!
      for (const sp of contactSparks) {
        const match = state.links.find(
          (l) =>
            (l.fromId === sp.fromId && l.toId === sp.toId) ||
            (l.fromId === sp.toId && l.toId === sp.fromId),
        );
        sp.mat.uniforms.uTime!.value = elapsed;
        if (match && match.active) {
          const nA = nodeMap.get(sp.fromId);
          const nB = nodeMap.get(sp.toId);
          if (nA && nB && nA.teeth && nB.teeth) {
            const rA = gearPitchRadius(nA.teeth);
            const rB = gearPitchRadius(nB.teeth);
            const frac = rA / (rA + rB);
            sp.mesh.position.set(
              nA.x + (nB.x - nA.x) * frac,
              nA.y + (nB.y - nA.y) * frac,
              GEAR_Z + 5.8,
            );
          }
          sp.mat.uniforms.uActive!.value = 0.85;
        } else {
          sp.mat.uniforms.uActive!.value = 0.0;
        }
      }
    },
    dispose() {
      clearStage();
      ghostMat.dispose();
      for (const g of ghostByTeeth.values()) {
        g.traverse((ch) => {
          if (ch instanceof THREE.Mesh && ch.geometry) ch.geometry.dispose();
        });
      }
    },
  };
}

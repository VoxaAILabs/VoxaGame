/**
 * Runespire Vale (圣符峡谷) — Dark Epic Chiaroscuro 3D Canyon World
 *
 * Constructs the complete Western dark high-fantasy MOBA battlefield:
 * - High-density vertex-colored basalt, mossy highland, and inlaid runestone 3-lane terrain
 * - Dark reflective arcane river with scrolling caustics, glowing bank runestones,
 *   medieval basalt stone arch bridges, and flickering iron fire braziers with rising embers
 * - 12 obsidian & antique-bronze crystal spire towers + continuous sapphire/crimson attack lasers
 * - 2 floating Runespire Core sanctuaries + 2 Order/Crimson fountain healing altars
 * - 298 instanced dark pine/cypress trees with smooth proximity fade around the player hero
 * - Roadside weathered knight/gargoyle monolith statues, 8 jungle shrines, Elder Wyrm Boss pit
 * - Dramatic golden-eclipse sun + cool twilight fill lighting (SwiftShader safe)
 * - 256-instance soft contact ground shadow pool + 168x168 DataTexture twilight smoke Fog of War
 */

import * as THREE from "three";
import { sampleRiverSignedDist } from "../data/map-topology.ts";
import type {
  CoreEntity,
  MapTopology,
  RenderSnapshot,
  RunespireTheme,
  TeamId,
  TowerEntity,
  UnitEntity,
  Vec2,
} from "../types.ts";
import type { RunespireTextureBundle } from "./textures.ts";

export interface ArenaWorldOptions {
  readonly isSoftwareRenderer: boolean;
}

export interface ArenaWorldHandle {
  readonly root: THREE.Group;
  readonly sunLight: THREE.DirectionalLight;
  update(
    snapshot: RenderSnapshot | null,
    dt: number,
    elapsedSec: number,
    playerPos: Vec2 | null,
    entityPosLookup: ReadonlyMap<number, THREE.Vector3>,
  ): void;
  updateShadows(positions: readonly { x: number; y: number; z: number; radius: number }[]): void;
  dispose(): void;
}

interface TowerVisual {
  readonly id: string;
  readonly team: TeamId;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly intactGroup: THREE.Group;
  readonly rubbleGroup: THREE.Group;
  readonly crystal: THREE.Mesh;
  readonly halo: THREE.Mesh;
  readonly baseRing: THREE.Mesh;
  readonly beamMesh: THREE.Mesh;
  readonly beamMat: THREE.MeshBasicMaterial;
  readonly beamFlare: THREE.Mesh;
  readonly beamOrigin: THREE.Vector3;
  alive: boolean;
}

interface CoreVisual {
  readonly team: TeamId;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly intactGroup: THREE.Group;
  readonly rubbleGroup: THREE.Group;
  readonly crystal: THREE.Mesh;
  readonly ringOuter: THREE.Mesh;
  readonly ringInner: THREE.Mesh;
  readonly beamMesh: THREE.Mesh;
  readonly beamMat: THREE.MeshBasicMaterial;
  readonly beamOrigin: THREE.Vector3;
  alive: boolean;
}

interface BrazierVisual {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly flame: THREE.Mesh;
  readonly glow: THREE.Mesh;
  readonly phase: number;
  readonly light?: THREE.PointLight;
}

interface TreeTransform {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly radius: number;
  readonly height: number;
  readonly yaw: number;
  fade: number;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function smoothstep(e0: number, e1: number, x: number): number {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
}

function pointToSegmentDist(px: number, pz: number, a: Vec2, b: Vec2): number {
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  const lenSq = dx * dx + dz * dz;
  const t = lenSq < 1e-6 ? 0 : clamp(((px - a.x) * dx + (pz - a.z) * dz) / lenSq, 0, 1);
  return Math.hypot(px - (a.x + dx * t), pz - (a.z + dz * t));
}

function minLaneDist(x: number, z: number, topology: MapTopology): number {
  let best = 999;
  for (let l = 0; l < topology.lanes.length; l++) {
    const pts = topology.lanes[l]!.waypoints;
    for (let i = 1; i < pts.length; i++) {
      const d = pointToSegmentDist(x, z, pts[i - 1]!, pts[i]!);
      if (d < best) best = d;
    }
  }
  return best;
}

export function createArenaWorld(
  scene: THREE.Scene,
  theme: RunespireTheme,
  topology: MapTopology,
  textures: RunespireTextureBundle,
  options: ArenaWorldOptions,
): ArenaWorldHandle {
  const root = new THREE.Group();
  root.name = "RunespireArenaWorld";
  scene.add(root);

  const disposables: Array<{ dispose(): void }> = [];
  const track = <T extends { dispose(): void }>(res: T): T => {
    disposables.push(res);
    return res;
  };

  // -------------------------------------------------------------------------
  // 1. Chiaroscuro Lighting & Atmospheric Fog
  // -------------------------------------------------------------------------
  const baseFogColor = new THREE.Color(theme.lighting.fogColor);
  const duskFogColor = new THREE.Color(theme.lighting.duskFogColor);
  const liveFogColor = baseFogColor.clone();
  const fog = new THREE.Fog(liveFogColor, theme.lighting.fogNear, theme.lighting.fogFar);
  scene.fog = fog;
  scene.background = liveFogColor.clone();

  const sunColorDay = new THREE.Color(theme.lighting.sunColor);
  const sunColorDusk = new THREE.Color(theme.lighting.duskAmbientTint).lerp(sunColorDay, 0.55);
  const sunLight = new THREE.DirectionalLight(sunColorDay, theme.lighting.sunIntensity);
  const sunDir = new THREE.Vector3(
    theme.lighting.sunDirection.x,
    theme.lighting.sunDirection.y,
    theme.lighting.sunDirection.z,
  ).normalize();
  sunLight.position.copy(sunDir).multiplyScalar(78);

  const enableShadows = !options.isSoftwareRenderer;
  sunLight.castShadow = enableShadows;
  if (enableShadows) {
    const mapSize = Math.min(2048, theme.lighting.shadowMapSize);
    sunLight.shadow.mapSize.set(mapSize, mapSize);
    sunLight.shadow.camera.near = 18;
    sunLight.shadow.camera.far = 175;
    sunLight.shadow.camera.left = -56;
    sunLight.shadow.camera.right = 56;
    sunLight.shadow.camera.top = 56;
    sunLight.shadow.camera.bottom = -56;
    sunLight.shadow.bias = theme.lighting.shadowBias;
    sunLight.shadow.normalBias = 0.04;
  }
  root.add(sunLight);

  const skyDay = new THREE.Color(theme.lighting.skyHemisphereColor);
  const skyDusk = new THREE.Color(theme.lighting.duskAmbientTint);
  const groundHemi = new THREE.Color(theme.lighting.groundHemisphereColor);
  const hemiLight = new THREE.HemisphereLight(skyDay, groundHemi, theme.lighting.hemisphereIntensity);
  root.add(hemiLight);

  const fillLight = new THREE.DirectionalLight(
    theme.lighting.fillLightColor,
    theme.lighting.fillLightIntensity,
  );
  fillLight.position
    .set(
      theme.lighting.fillLightDirection.x,
      theme.lighting.fillLightDirection.y,
      theme.lighting.fillLightDirection.z,
    )
    .normalize()
    .multiplyScalar(68);
  root.add(fillLight);

  // -------------------------------------------------------------------------
  // 2. High-Density Vertex-Colored Dark Epic Terrain Mesh
  // -------------------------------------------------------------------------
  const terrainExtent = 124; // [-62, 62]
  const terrainSegs = options.isSoftwareRenderer ? 104 : 144;
  const terrainGeo = track(new THREE.PlaneGeometry(terrainExtent, terrainExtent, terrainSegs, terrainSegs));
  terrainGeo.rotateX(-Math.PI / 2);

  const posAttr = terrainGeo.getAttribute("position") as THREE.BufferAttribute;
  const colors = new Float32Array(posAttr.count * 3);

  const cRiverBed = new THREE.Color(theme.terrain.riverBedColor);
  const cBank = new THREE.Color(theme.terrain.bankTerraceColor);
  const cHighland = new THREE.Color(theme.terrain.highGroundColor);
  const cMoss = new THREE.Color(theme.terrain.mossAccentColor);
  const cRoad = new THREE.Color(theme.terrain.lanePavingColor);
  const cRoadEdge = new THREE.Color(theme.palette.cobbleRoadEdge);
  const cInlay = new THREE.Color(theme.terrain.laneInlayColor);
  const cCliff = new THREE.Color(theme.terrain.cliffRockColor);
  const cCliffSlate = new THREE.Color(theme.terrain.cliffSlateTint);
  const cAzureBase = new THREE.Color("#223447");
  const cCrimsonBase = new THREE.Color("#3D2526");
  const cBossPit = new THREE.Color("#231D2D");
  const tmpCol = new THREE.Color();

  for (let i = 0; i < posAttr.count; i++) {
    const x = posAttr.getX(i);
    const z = posAttr.getZ(i);
    const y = topology.sampleGroundHeight(x, z);
    posAttr.setY(i, y);

    const riverDist = Math.abs(sampleRiverSignedDist(x, z));
    const laneDist = minLaneDist(x, z, topology);
    const edgeDist = Math.max(Math.abs(x), Math.abs(z));
    const distAzure = Math.hypot(x + 39, z - 39);
    const distCrimson = Math.hypot(x - 39, z + 39);
    const distBoss = Math.hypot(x - topology.bossPit.position.x, z - topology.bossPit.position.z);

    // Base highland mossy basalt gradient
    const mossNoise =
      0.5 +
      0.32 * Math.sin(x * 0.21 + z * 0.17) +
      0.18 * Math.cos(x * 0.43 - z * 0.37);
    tmpCol.copy(cBank).lerp(cHighland, smoothstep(0.15, 0.72, mossNoise));
    tmpCol.lerp(cMoss, smoothstep(0.62, 0.96, mossNoise) * 0.42);

    // River bed depression
    const riverMask = 1 - smoothstep(2.9, 6.2, riverDist);
    if (riverMask > 0.001) {
      tmpCol.lerp(cRiverBed, riverMask * 0.92);
    }

    // Fortress high-ground stone plazas
    const azureMask = 1 - smoothstep(8.2, 13.5, distAzure);
    if (azureMask > 0.001) {
      tmpCol.lerp(cAzureBase, azureMask * 0.84);
    }
    const crimsonMask = 1 - smoothstep(8.2, 13.5, distCrimson);
    if (crimsonMask > 0.001) {
      tmpCol.lerp(cCrimsonBase, crimsonMask * 0.84);
    }

    // Boss pit dark obsidian crater
    const bossMask = 1 - smoothstep(4.2, 7.6, distBoss);
    if (bossMask > 0.001) {
      tmpCol.lerp(cBossPit, bossMask * 0.82);
    }

    // Three-lane cracked flagstone roads with subtle forged-gold rune inlay centerline
    const roadOuter = 1 - smoothstep(2.35, 3.35, laneDist);
    const roadCore = 1 - smoothstep(1.7, 2.55, laneDist);
    if (roadOuter > 0.001 && riverDist > 2.45) {
      const roadFade = smoothstep(2.45, 4.1, riverDist);
      tmpCol.lerp(cRoadEdge, roadOuter * roadFade * 0.86);
      tmpCol.lerp(cRoad, roadCore * roadFade * 0.9);
      // Gilded centerline inlay dashed pattern
      const dash = 0.5 + 0.5 * Math.sin((x + z) * 1.45);
      const inlayMask = (1 - smoothstep(0.16, 0.44, laneDist)) * smoothstep(0.55, 0.85, dash);
      if (inlayMask > 0.001) {
        tmpCol.lerp(cInlay, inlayMask * roadFade * 0.56);
      }
    }

    // Perimeter dark basalt cliff ridges
    const cliffMask = smoothstep(44.5, 52.5, edgeDist);
    if (cliffMask > 0.001) {
      const ridgeShade = 0.5 + 0.5 * Math.sin(x * 0.35) * Math.cos(z * 0.35);
      const cliffTone = cCliff.clone().lerp(cCliffSlate, ridgeShade * 0.55);
      tmpCol.lerp(cliffTone, cliffMask);
    }

    colors[i * 3] = tmpCol.r;
    colors[i * 3 + 1] = tmpCol.g;
    colors[i * 3 + 2] = tmpCol.b;
  }

  terrainGeo.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  terrainGeo.computeVertexNormals();

  const terrainMat = track(
    options.isSoftwareRenderer
      ? new THREE.MeshLambertMaterial({
          vertexColors: true,
          map: textures.basaltDetail,
        })
      : new THREE.MeshStandardMaterial({
          vertexColors: true,
          map: textures.basaltDetail,
          roughness: 0.88,
          metalness: 0.08,
        }),
  );
  const terrainMesh = new THREE.Mesh(terrainGeo, terrainMat);
  terrainMesh.receiveShadow = enableShadows;
  terrainMesh.name = "RunespireTerrain";
  root.add(terrainMesh);

  // -------------------------------------------------------------------------
  // 3. Dark Reflective Arcane River + Scrolling Caustics + Bank Runestones
  // -------------------------------------------------------------------------
  const riverLength = 128;
  const riverWidth = 10.6;
  const riverGeo = track(new THREE.PlaneGeometry(riverWidth, riverLength, 10, 48));
  riverGeo.rotateX(-Math.PI / 2);

  const riverWaterTex = textures.riverWater;
  riverWaterTex.repeat.set(1.5, 11);
  const riverCausticTex = textures.riverCaustic;
  riverCausticTex.repeat.set(2, 13);

  const riverMat = track(
    new THREE.MeshStandardMaterial({
      color: theme.terrain.waterSurfaceTint,
      map: riverWaterTex,
      roughness: 0.22,
      metalness: 0.42,
      transparent: true,
      opacity: theme.terrain.waterOpacity,
    }),
  );
  const riverMesh = new THREE.Mesh(riverGeo, riverMat);
  riverMesh.position.set(0, -0.02, 0);
  riverMesh.rotation.y = Math.PI / 4;
  riverMesh.receiveShadow = enableShadows;
  root.add(riverMesh);

  const causticMat = track(
    new THREE.MeshBasicMaterial({
      color: theme.terrain.waterCausticColor,
      map: riverCausticTex,
      transparent: true,
      opacity: 0.44,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    }),
  );
  const causticMesh = new THREE.Mesh(riverGeo, causticMat);
  causticMesh.position.set(0, 0.02, 0);
  causticMesh.rotation.y = Math.PI / 4;
  root.add(causticMesh);

  // Medieval basalt stone arch bridge across Mid Lane (0, 0) and river crossings
  const darkStoneMat = track(
    new THREE.MeshStandardMaterial({
      color: theme.structures.alabasterBody,
      roughness: 0.82,
      metalness: 0.16,
    }),
  );
  const roadBridgeMat = track(
    new THREE.MeshStandardMaterial({
      color: "#6b7078",
      map: textures.roadFlagstone,
      roughness: 0.78,
      metalness: 0.12,
    }),
  );
  const bronzeMat = track(
    new THREE.MeshStandardMaterial({
      color: theme.structures.darkBronzeTrim,
      roughness: 0.45,
      metalness: 0.72,
    }),
  );
  const goldMat = track(
    new THREE.MeshStandardMaterial({
      color: theme.structures.forgedGoldTrim,
      emissive: "#573808",
      emissiveIntensity: 0.35,
      roughness: 0.32,
      metalness: 0.82,
    }),
  );
  const runeCyanMat = track(
    new THREE.MeshBasicMaterial({
      color: theme.palette.azureGlow,
      transparent: true,
      opacity: 0.88,
    }),
  );

  function buildStoneBridge(cx: number, cz: number, yaw: number, span: number, width: number): void {
    const g = new THREE.Group();
    const gy = Math.max(0.24, topology.sampleGroundHeight(cx, cz) + 0.32);
    g.position.set(cx, gy, cz);
    g.rotation.y = yaw;

    const deckGeo = track(new THREE.BoxGeometry(width, 0.38, span));
    const deck = new THREE.Mesh(deckGeo, roadBridgeMat);
    deck.receiveShadow = enableShadows;
    deck.castShadow = enableShadows;
    g.add(deck);

    // Parapet stone walls & bronze corner finials
    const wallGeo = track(new THREE.BoxGeometry(0.36, 0.62, span));
    const pillarGeo = track(new THREE.BoxGeometry(0.58, 1.05, 0.58));
    const capGeo = track(new THREE.OctahedronGeometry(0.22, 0));

    for (const sx of [-1, 1]) {
      const wall = new THREE.Mesh(wallGeo, darkStoneMat);
      wall.position.set(sx * (width * 0.5 - 0.18), 0.34, 0);
      wall.castShadow = enableShadows;
      g.add(wall);

      for (const sz of [-1, 0, 1]) {
        const pillar = new THREE.Mesh(pillarGeo, darkStoneMat);
        pillar.position.set(sx * (width * 0.5 - 0.18), 0.52, sz * (span * 0.45));
        pillar.castShadow = enableShadows;
        g.add(pillar);

        const cap = new THREE.Mesh(capGeo, sz === 0 ? runeCyanMat : goldMat);
        cap.position.set(sx * (width * 0.5 - 0.18), 1.18, sz * (span * 0.45));
        g.add(cap);
      }
    }
    root.add(g);
  }

  // Central iconic Runespire Mid Bridge + Top/Bot River Crossings
  buildStoneBridge(0, 0, -Math.PI / 4, 8.8, 5.2);
  buildStoneBridge(-37.5, -37.5, -Math.PI / 4, 7.6, 4.4);
  buildStoneBridge(37.5, 37.5, -Math.PI / 4, 7.6, 4.4);

  // Glowing sapphire river runestones lining the banks
  const runestoneGeo = track(new THREE.CylinderGeometry(0.18, 0.34, 1.85, 6));
  const runeBandGeo = track(new THREE.TorusGeometry(0.24, 0.04, 6, 12));
  runeBandGeo.rotateX(Math.PI / 2);
  const bankCoords: readonly (readonly [number, number])[] = [
    [-15, -8.5],
    [-8.5, -15],
    [-4.5, 3.2],
    [3.2, -4.5],
    [8.5, 15],
    [15, 8.5],
    [-25, -19],
    [25, 19],
  ];
  for (let i = 0; i < bankCoords.length; i++) {
    const [rx, rz] = bankCoords[i]!;
    const ry = topology.sampleGroundHeight(rx, rz);
    const stone = new THREE.Mesh(runestoneGeo, darkStoneMat);
    stone.position.set(rx, ry + 0.85, rz);
    stone.rotation.y = i * 0.7;
    stone.castShadow = enableShadows;
    root.add(stone);

    const band = new THREE.Mesh(runeBandGeo, runeCyanMat);
    band.position.set(rx, ry + 1.15, rz);
    root.add(band);
  }

  // -------------------------------------------------------------------------
  // 4. Iron Fire Braziers + Floating Embers (Warm Chiaroscuro Accent)
  // -------------------------------------------------------------------------
  const braziers: BrazierVisual[] = [];
  const brazierCoords: readonly (readonly [number, number, boolean])[] = [
    [-3.4, 3.4, true],
    [3.4, -3.4, true],
    [-16.5, 16.5, true],
    [16.5, -16.5, true],
    [-31, 31, false],
    [31, -31, false],
    [-35.5, -12, false],
    [35.5, 12, false],
    [-12, 35.5, false],
    [12, -35.5, false],
    [-24.2, -16.2, true],
    [-16.2, -24.2, false],
  ];

  const brazierPedestalGeo = track(new THREE.CylinderGeometry(0.24, 0.36, 1.1, 6));
  const brazierBowlGeo = track(new THREE.CylinderGeometry(0.46, 0.24, 0.32, 8));
  const flameGeo = track(new THREE.ConeGeometry(0.3, 0.82, 7));
  const flameMat = track(
    new THREE.MeshBasicMaterial({
      color: "#ffb44c",
      transparent: true,
      opacity: 0.92,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    }),
  );
  const glowSpriteGeo = track(new THREE.PlaneGeometry(2.1, 2.1));
  const brazierGlowMat = track(
    new THREE.MeshBasicMaterial({
      color: theme.structures.brazierWarmGlow,
      map: textures.softGlow,
      transparent: true,
      opacity: 0.62,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    }),
  );

  for (let i = 0; i < brazierCoords.length; i++) {
    const [bx, bz, hasLight] = brazierCoords[i]!;
    const by = topology.sampleGroundHeight(bx, bz);
    const pedestal = new THREE.Mesh(brazierPedestalGeo, darkStoneMat);
    pedestal.position.set(bx, by + 0.55, bz);
    pedestal.castShadow = enableShadows;
    root.add(pedestal);

    const bowl = new THREE.Mesh(brazierBowlGeo, bronzeMat);
    bowl.position.set(bx, by + 1.16, bz);
    root.add(bowl);

    const flame = new THREE.Mesh(flameGeo, flameMat);
    flame.position.set(bx, by + 1.62, bz);
    root.add(flame);

    const glow = new THREE.Mesh(glowSpriteGeo, brazierGlowMat);
    glow.position.set(bx, by + 1.72, bz);
    glow.rotation.x = -Math.PI * 0.28;
    root.add(glow);

    let light: THREE.PointLight | undefined;
    if (hasLight && !options.isSoftwareRenderer) {
      light = new THREE.PointLight(theme.structures.brazierWarmGlow, 5.2, 15.5, 1.6);
      light.position.set(bx, by + 2.1, bz);
      root.add(light);
    }

    braziers.push({ x: bx, y: by + 1.5, z: bz, flame, glow, phase: i * 1.37, ...(light ? { light } : {}) });
  }

  // Rising instanced embers around all fire braziers
  const emberCount = braziers.length * 6;
  const emberGeo = track(new THREE.OctahedronGeometry(0.06, 0));
  const emberMat = track(
    new THREE.MeshBasicMaterial({
      color: "#ffbe55",
      transparent: true,
      opacity: 0.9,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    }),
  );
  const emberMesh = new THREE.InstancedMesh(emberGeo, emberMat, emberCount);
  emberMesh.frustumCulled = false;
  root.add(emberMesh);

  // -------------------------------------------------------------------------
  // 5. 12 Obsidian & Antique-Bronze Crystal Runespire Towers + Laser Beams
  // -------------------------------------------------------------------------
  const towerVisuals = new Map<string, TowerVisual>();
  const towerBaseGeo = track(new THREE.CylinderGeometry(1.18, 1.48, 0.72, 8));
  const towerShaftGeo = track(new THREE.CylinderGeometry(0.68, 1.05, 3.25, 8));
  const towerCrownGeo = track(new THREE.CylinderGeometry(0.96, 0.72, 0.55, 8));
  const towerRibGeo = track(new THREE.BoxGeometry(0.18, 3.0, 0.24));
  const towerCrystalGeo = track(new THREE.OctahedronGeometry(0.62, 0));
  const towerHaloGeo = track(new THREE.TorusGeometry(0.86, 0.06, 8, 24));
  const towerGroundRingGeo = track(new THREE.RingGeometry(1.52, 1.88, 32));
  towerGroundRingGeo.rotateX(-Math.PI / 2);
  const unitBeamGeo = track(new THREE.CylinderGeometry(0.11, 0.16, 1, 8, 1, true));
  unitBeamGeo.rotateX(Math.PI / 2);
  unitBeamGeo.translate(0, 0, 0.5);
  const beamFlareGeo = track(new THREE.SphereGeometry(0.36, 10, 8));

  const azureCrystalMat = track(
    new THREE.MeshStandardMaterial({
      color: theme.structures.crystalCoreAzure,
      emissive: theme.structures.spireCrestAzure,
      emissiveIntensity: 1.55,
      roughness: 0.18,
      metalness: 0.25,
    }),
  );
  const crimsonCrystalMat = track(
    new THREE.MeshStandardMaterial({
      color: theme.structures.crystalCoreVermilion,
      emissive: theme.structures.spireCrestVermilion,
      emissiveIntensity: 1.55,
      roughness: 0.18,
      metalness: 0.25,
    }),
  );
  const azureRingMat = track(
    new THREE.MeshBasicMaterial({
      color: theme.palette.forgedGold,
      transparent: true,
      opacity: 0.76,
      side: THREE.DoubleSide,
    }),
  );
  const rubbleMat = track(
    new THREE.MeshStandardMaterial({
      color: "#22272f",
      roughness: 0.92,
      metalness: 0.08,
    }),
  );

  for (let i = 0; i < topology.towers.length; i++) {
    const def = topology.towers[i]!;
    const ty = topology.sampleGroundHeight(def.position.x, def.position.z);
    const isAzure = def.team === "azure";

    const intactGroup = new THREE.Group();
    intactGroup.position.set(def.position.x, ty, def.position.z);

    const base = new THREE.Mesh(towerBaseGeo, darkStoneMat);
    base.position.y = 0.36;
    base.castShadow = enableShadows;
    base.receiveShadow = enableShadows;
    intactGroup.add(base);

    const shaft = new THREE.Mesh(towerShaftGeo, darkStoneMat);
    shaft.position.y = 2.3;
    shaft.castShadow = enableShadows;
    intactGroup.add(shaft);

    const crown = new THREE.Mesh(towerCrownGeo, bronzeMat);
    crown.position.y = 4.05;
    crown.castShadow = enableShadows;
    intactGroup.add(crown);

    for (let r = 0; r < 4; r++) {
      const a = (r / 4) * Math.PI * 2 + Math.PI / 4;
      const rib = new THREE.Mesh(towerRibGeo, goldMat);
      rib.position.set(Math.cos(a) * 0.88, 2.25, Math.sin(a) * 0.88);
      rib.rotation.y = -a;
      intactGroup.add(rib);
    }

    const crystal = new THREE.Mesh(towerCrystalGeo, isAzure ? azureCrystalMat : crimsonCrystalMat);
    crystal.scale.set(0.85, 1.55, 0.85);
    crystal.position.y = 5.35;
    intactGroup.add(crystal);

    const halo = new THREE.Mesh(towerHaloGeo, goldMat);
    halo.position.y = 5.35;
    halo.rotation.x = Math.PI * 0.35;
    intactGroup.add(halo);

    const baseRing = new THREE.Mesh(towerGroundRingGeo, azureRingMat);
    baseRing.position.y = 0.08;
    intactGroup.add(baseRing);

    root.add(intactGroup);

    const rubbleGroup = new THREE.Group();
    rubbleGroup.position.set(def.position.x, ty, def.position.z);
    rubbleGroup.visible = false;
    const stump = new THREE.Mesh(towerBaseGeo, rubbleMat);
    stump.scale.set(1.06, 0.65, 1.06);
    stump.position.y = 0.22;
    rubbleGroup.add(stump);
    root.add(rubbleGroup);

    const beamMat = track(
      new THREE.MeshBasicMaterial({
        color: isAzure ? theme.structures.crystalCoreAzure : theme.structures.crystalCoreVermilion,
        transparent: true,
        opacity: 0.92,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    );
    const beamMesh = new THREE.Mesh(unitBeamGeo, beamMat);
    beamMesh.visible = false;
    beamMesh.frustumCulled = false;
    root.add(beamMesh);

    const beamFlare = new THREE.Mesh(beamFlareGeo, beamMat);
    beamFlare.visible = false;
    root.add(beamFlare);

    towerVisuals.set(def.id, {
      id: def.id,
      team: def.team,
      x: def.position.x,
      y: ty,
      z: def.position.z,
      intactGroup,
      rubbleGroup,
      crystal,
      halo,
      baseRing,
      beamMesh,
      beamMat,
      beamFlare,
      beamOrigin: new THREE.Vector3(def.position.x, ty + 5.35, def.position.z),
      alive: true,
    });
  }

  // -------------------------------------------------------------------------
  // 6. 2 Floating Runespire Core Sanctuaries & 2 Fountain Healing Altars
  // -------------------------------------------------------------------------
  const coreVisuals = new Map<TeamId, CoreVisual>();
  const corePlinthGeo = track(new THREE.CylinderGeometry(2.3, 2.85, 0.9, 8));
  const coreCrystalGeo = track(new THREE.OctahedronGeometry(1.35, 0));
  const coreRingOuterGeo = track(new THREE.TorusGeometry(2.1, 0.1, 10, 32));
  const coreRingInnerGeo = track(new THREE.TorusGeometry(1.62, 0.08, 10, 28));
  const fountainFloorGeo = track(new THREE.PlaneGeometry(14.5, 14.5));
  fountainFloorGeo.rotateX(-Math.PI / 2);

  for (let i = 0; i < topology.cores.length; i++) {
    const cdef = topology.cores[i]!;
    const isAzure = cdef.team === "azure";
    const cy = topology.sampleGroundHeight(cdef.position.x, cdef.position.z);

    const intactGroup = new THREE.Group();
    intactGroup.position.set(cdef.position.x, cy, cdef.position.z);

    const plinth = new THREE.Mesh(corePlinthGeo, darkStoneMat);
    plinth.position.y = 0.45;
    plinth.castShadow = enableShadows;
    plinth.receiveShadow = enableShadows;
    intactGroup.add(plinth);

    const crystal = new THREE.Mesh(coreCrystalGeo, isAzure ? azureCrystalMat : crimsonCrystalMat);
    crystal.scale.set(0.95, 1.85, 0.95);
    crystal.position.y = 3.85;
    intactGroup.add(crystal);

    const ringOuter = new THREE.Mesh(coreRingOuterGeo, goldMat);
    ringOuter.position.y = 3.85;
    intactGroup.add(ringOuter);

    const ringInner = new THREE.Mesh(coreRingInnerGeo, bronzeMat);
    ringInner.position.y = 3.85;
    intactGroup.add(ringInner);

    // Fountain healing runic floor decal
    const fMat = track(
      new THREE.MeshBasicMaterial({
        color: isAzure ? theme.palette.azureGlow : theme.palette.vermilionGlow,
        map: textures.getDecal("arcane"),
        transparent: true,
        opacity: 0.42,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    );
    const fFloor = new THREE.Mesh(fountainFloorGeo, fMat);
    fFloor.position.y = 0.1;
    intactGroup.add(fFloor);
    root.add(intactGroup);

    const rubbleGroup = new THREE.Group();
    rubbleGroup.position.set(cdef.position.x, cy, cdef.position.z);
    rubbleGroup.visible = false;
    const brokenPlinth = new THREE.Mesh(corePlinthGeo, rubbleMat);
    brokenPlinth.scale.set(1.05, 0.6, 1.05);
    brokenPlinth.position.y = 0.25;
    rubbleGroup.add(brokenPlinth);
    root.add(rubbleGroup);

    const beamMat = track(
      new THREE.MeshBasicMaterial({
        color: isAzure ? theme.structures.crystalCoreAzure : theme.structures.crystalCoreVermilion,
        transparent: true,
        opacity: 0.95,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    );
    const beamMesh = new THREE.Mesh(unitBeamGeo, beamMat);
    beamMesh.visible = false;
    beamMesh.frustumCulled = false;
    root.add(beamMesh);

    coreVisuals.set(cdef.team, {
      team: cdef.team,
      x: cdef.position.x,
      y: cy,
      z: cdef.position.z,
      intactGroup,
      rubbleGroup,
      crystal,
      ringOuter,
      ringInner,
      beamMesh,
      beamMat,
      beamOrigin: new THREE.Vector3(cdef.position.x, cy + 4.4, cdef.position.z),
      alive: true,
    });
  }

  // -------------------------------------------------------------------------
  // 7. 298 Instanced Dark Pine/Cypress Trees + Proximity Fade + Roadside Statues + Boss Pit
  // -------------------------------------------------------------------------
  const treeCount = topology.trees.length;
  const trunkGeo = track(new THREE.CylinderGeometry(0.14, 0.24, 1.6, 6));
  trunkGeo.translate(0, 0.8, 0);
  const foliageLowGeo = track(new THREE.ConeGeometry(1.18, 2.35, 7));
  foliageLowGeo.translate(0, 2.15, 0);
  const foliageTopGeo = track(new THREE.ConeGeometry(0.84, 2.1, 7));
  foliageTopGeo.translate(0, 3.45, 0);

  const trunkMat = track(
    new THREE.MeshStandardMaterial({
      color: theme.terrain.oakBarkColor,
      roughness: 0.92,
      metalness: 0.04,
    }),
  );
  const foliageLowMat = track(
    new THREE.MeshStandardMaterial({
      color: theme.terrain.pineNeedleColor,
      roughness: 0.86,
      metalness: 0.05,
    }),
  );
  const foliageTopMat = track(
    new THREE.MeshStandardMaterial({
      color: theme.terrain.oakCanopyPrimary,
      roughness: 0.82,
      metalness: 0.05,
    }),
  );

  const trunkMesh = new THREE.InstancedMesh(trunkGeo, trunkMat, treeCount);
  const foliageLowMesh = new THREE.InstancedMesh(foliageLowGeo, foliageLowMat, treeCount);
  const foliageTopMesh = new THREE.InstancedMesh(foliageTopGeo, foliageTopMat, treeCount);
  trunkMesh.castShadow = enableShadows;
  foliageLowMesh.castShadow = enableShadows;
  foliageTopMesh.castShadow = enableShadows;
  foliageLowMesh.receiveShadow = enableShadows;

  const treeTransforms: TreeTransform[] = [];
  const dummy = new THREE.Object3D();
  const cPineA = new THREE.Color(theme.terrain.pineNeedleColor);
  const cPineB = new THREE.Color(theme.terrain.oakCanopyHighlight);
  const cTreeTint = new THREE.Color();

  for (let i = 0; i < treeCount; i++) {
    const t = topology.trees[i]!;
    const y = topology.sampleGroundHeight(t.x, t.z);
    const yaw = ((i * 7919) % 628) * 0.01;
    treeTransforms.push({ x: t.x, y, z: t.z, radius: t.radius, height: t.height, yaw, fade: 1 });

    const sXZ = t.radius * 1.15;
    const sY = t.height / 4.2;
    dummy.position.set(t.x, y, t.z);
    dummy.rotation.set(0, yaw, 0);
    dummy.scale.set(sXZ, sY, sXZ);
    dummy.updateMatrix();

    trunkMesh.setMatrixAt(i, dummy.matrix);
    foliageLowMesh.setMatrixAt(i, dummy.matrix);
    foliageTopMesh.setMatrixAt(i, dummy.matrix);

    const tone = ((i * 37) % 100) / 100;
    cTreeTint.copy(cPineA).lerp(cPineB, tone * 0.55);
    foliageLowMesh.setColorAt(i, cTreeTint);
    foliageTopMesh.setColorAt(i, cTreeTint.clone().multiplyScalar(1.16));
  }
  trunkMesh.instanceMatrix.needsUpdate = true;
  foliageLowMesh.instanceMatrix.needsUpdate = true;
  foliageTopMesh.instanceMatrix.needsUpdate = true;
  if (foliageLowMesh.instanceColor) foliageLowMesh.instanceColor.needsUpdate = true;
  if (foliageTopMesh.instanceColor) foliageTopMesh.instanceColor.needsUpdate = true;
  root.add(trunkMesh, foliageLowMesh, foliageTopMesh);

  // Weathered Roadside Knight / Gargoyle Monolith Statues
  const statueCoords: readonly (readonly [number, number, number])[] = [
    [-25, 29, Math.PI * 0.75],
    [-29, 25, Math.PI * 0.25],
    [25, -29, -Math.PI * 0.25],
    [29, -25, -Math.PI * 0.75],
    [-11, 16, Math.PI * 0.6],
    [11, -16, -Math.PI * 0.4],
  ];
  const statuePlinthGeo = track(new THREE.BoxGeometry(1.15, 0.85, 1.15));
  const statueBodyGeo = track(new THREE.CylinderGeometry(0.32, 0.46, 1.9, 6));
  const statueHeadGeo = track(new THREE.OctahedronGeometry(0.32, 0));
  const statueWingGeo = track(new THREE.BoxGeometry(1.25, 0.85, 0.14));
  for (let i = 0; i < statueCoords.length; i++) {
    const [sx, sz, yaw] = statueCoords[i]!;
    const sy = topology.sampleGroundHeight(sx, sz);
    const g = new THREE.Group();
    g.position.set(sx, sy, sz);
    g.rotation.y = yaw;

    const p = new THREE.Mesh(statuePlinthGeo, darkStoneMat);
    p.position.y = 0.42;
    p.castShadow = enableShadows;
    g.add(p);

    const b = new THREE.Mesh(statueBodyGeo, darkStoneMat);
    b.position.y = 1.7;
    b.castShadow = enableShadows;
    g.add(b);

    const h = new THREE.Mesh(statueHeadGeo, darkStoneMat);
    h.position.y = 2.86;
    g.add(h);

    const w = new THREE.Mesh(statueWingGeo, darkStoneMat);
    w.position.set(0, 2.05, -0.28);
    w.rotation.x = 0.22;
    g.add(w);
    root.add(g);
  }

  // 8 Jungle Camp Stone Shrines
  const campRingGeo = track(new THREE.RingGeometry(2.1, 2.38, 24));
  campRingGeo.rotateX(-Math.PI / 2);
  const campRingMat = track(
    new THREE.MeshBasicMaterial({
      color: theme.palette.neutralAmber,
      transparent: true,
      opacity: 0.28,
      side: THREE.DoubleSide,
      depthWrite: false,
    }),
  );
  for (let i = 0; i < topology.jungleCamps.length; i++) {
    const camp = topology.jungleCamps[i]!;
    const cy = topology.sampleGroundHeight(camp.position.x, camp.position.z);
    const ring = new THREE.Mesh(campRingGeo, campRingMat);
    ring.position.set(camp.position.x, cy + 0.06, camp.position.z);
    root.add(ring);
  }

  // Elder Wyrm Sanctum Boss Pit (-20, -20)
  const bp = topology.bossPit.position;
  const bpy = topology.sampleGroundHeight(bp.x, bp.z);
  const bossDecalGeo = track(new THREE.PlaneGeometry(11.6, 11.6));
  bossDecalGeo.rotateX(-Math.PI / 2);
  const bossDecalMat = track(
    new THREE.MeshBasicMaterial({
      color: "#d99242",
      map: textures.getDecal("crack"),
      transparent: true,
      opacity: 0.46,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    }),
  );
  const bossDecal = new THREE.Mesh(bossDecalGeo, bossDecalMat);
  bossDecal.position.set(bp.x, bpy + 0.08, bp.z);
  root.add(bossDecal);

  const fangGeo = track(new THREE.ConeGeometry(0.45, 2.8, 5));
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * Math.PI * 2 + 0.3;
    const fx = bp.x + Math.cos(a) * 5.6;
    const fz = bp.z + Math.sin(a) * 5.6;
    const fy = topology.sampleGroundHeight(fx, fz);
    const fang = new THREE.Mesh(fangGeo, darkStoneMat);
    fang.position.set(fx, fy + 1.15, fz);
    fang.rotation.z = Math.cos(a) * 0.22;
    fang.rotation.x = -Math.sin(a) * 0.22;
    fang.castShadow = enableShadows;
    root.add(fang);
  }

  // -------------------------------------------------------------------------
  // 8. 256-Instance Soft Contact Ground Shadow Pool
  // -------------------------------------------------------------------------
  const maxShadows = 256;
  const shadowQuadGeo = track(new THREE.PlaneGeometry(2.2, 2.2));
  shadowQuadGeo.rotateX(-Math.PI / 2);
  const shadowQuadMat = track(
    new THREE.MeshBasicMaterial({
      map: textures.softShadow,
      transparent: true,
      opacity: 0.78,
      depthWrite: false,
    }),
  );
  const shadowPool = new THREE.InstancedMesh(shadowQuadGeo, shadowQuadMat, maxShadows);
  shadowPool.count = 0;
  shadowPool.frustumCulled = false;
  shadowPool.renderOrder = 2;
  root.add(shadowPool);

  // -------------------------------------------------------------------------
  // 9. 168x168 DataTexture Deep Twilight Blue-Smoke Fog of War Overlay
  // -------------------------------------------------------------------------
  const fogRes = 168;
  const fogData = new Uint8Array(fogRes * fogRes * 4);
  const fogVisBuffer = new Float32Array(fogRes * fogRes);
  fogVisBuffer.fill(0.18);

  const fogTex = track(new THREE.DataTexture(fogData, fogRes, fogRes, THREE.RGBAFormat));
  fogTex.magFilter = THREE.LinearFilter;
  fogTex.minFilter = THREE.LinearFilter;
  fogTex.wrapS = THREE.ClampToEdgeWrapping;
  fogTex.wrapT = THREE.ClampToEdgeWrapping;
  fogTex.needsUpdate = true;

  const fogSpan = topology.worldHalfExtent * 2; // 100m
  const fogGridSegs = options.isSoftwareRenderer ? 64 : 96;
  const fogGeo = track(new THREE.PlaneGeometry(fogSpan, fogSpan, fogGridSegs, fogGridSegs));
  fogGeo.rotateX(-Math.PI / 2);
  const fogPos = fogGeo.getAttribute("position") as THREE.BufferAttribute;
  for (let i = 0; i < fogPos.count; i++) {
    const fx = fogPos.getX(i);
    const fz = fogPos.getZ(i);
    fogPos.setY(i, topology.sampleGroundHeight(fx, fz) + 0.22);
  }
  fogGeo.computeVertexNormals();

  const fogOverlayMat = track(
    new THREE.MeshBasicMaterial({
      map: fogTex,
      transparent: true,
      depthWrite: false,
      fog: false,
    }),
  );
  const fogOverlayMesh = new THREE.Mesh(fogGeo, fogOverlayMat);
  fogOverlayMesh.renderOrder = 8;
  fogOverlayMesh.name = "RunespireFogOfWar";
  root.add(fogOverlayMesh);

  let fogTickAccum = 0;
  const tmpTargetPos = new THREE.Vector3();

  function stampVisionDisk(wx: number, wz: number, radius: number): void {
    const half = topology.worldHalfExtent;
    const gxCenter = ((wx + half) / fogSpan) * (fogRes - 1);
    const gzCenter = ((wz + half) / fogSpan) * (fogRes - 1);
    const rCells = (radius / fogSpan) * fogRes;
    const rOuter = rCells + 2.5;
    const minX = Math.max(0, Math.floor(gxCenter - rOuter));
    const maxX = Math.min(fogRes - 1, Math.ceil(gxCenter + rOuter));
    const minZ = Math.max(0, Math.floor(gzCenter - rOuter));
    const maxZ = Math.min(fogRes - 1, Math.ceil(gzCenter + rOuter));

    for (let iz = minZ; iz <= maxZ; iz++) {
      const dz = iz - gzCenter;
      const rowOff = iz * fogRes;
      for (let ix = minX; ix <= maxX; ix++) {
        const dx = ix - gxCenter;
        const dist = Math.hypot(dx, dz);
        if (dist >= rOuter) continue;
        const vis = 1 - smoothstep(rCells * 0.72, rOuter, dist);
        const idx = rowOff + ix;
        if (vis > fogVisBuffer[idx]!) {
          fogVisBuffer[idx] = vis;
        }
      }
    }
  }

  function updateFogOfWar(snapshot: RenderSnapshot | null, elapsedSec: number): void {
    const playerTeam: TeamId =
      snapshot?.heroes.find((h) => h.id === snapshot.playerId)?.team === "vermilion"
        ? "vermilion"
        : "azure";

    // Decay previous visibility gently into explored dusk fog
    for (let i = 0; i < fogVisBuffer.length; i++) {
      fogVisBuffer[i] = Math.max(0.08, fogVisBuffer[i]! * 0.65);
    }

    if (snapshot) {
      const duskVisionScale = 1 - 0.23 * clamp(snapshot.duskFactor, 0, 1);
      const stampGroup = (units: readonly UnitEntity[], applyDusk: boolean): void => {
        for (let i = 0; i < units.length; i++) {
          const u = units[i]!;
          if (u.dead || u.team !== playerTeam) continue;
          const r = u.visionRadius * (applyDusk ? duskVisionScale : 1);
          stampVisionDisk(u.x, u.z, r);
        }
      };
      stampGroup(snapshot.heroes, true);
      stampGroup(snapshot.minions, true);
      stampGroup(snapshot.towers, false);
      stampGroup(snapshot.cores, false);
      stampGroup(snapshot.wards, false);
    } else {
      // Initial reveal around player side before first snapshot
      stampVisionDisk(-39, 39, 24);
      stampVisionDisk(0, 0, 16);
    }

    // Write deep twilight blue-smoke RGBA into DataTexture
    const tShift = elapsedSec * 0.45;
    for (let iz = 0; iz < fogRes; iz++) {
      for (let ix = 0; ix < fogRes; ix++) {
        const idx = iz * fogRes + ix;
        const vis = fogVisBuffer[idx]!;
        const wisp =
          0.5 +
          0.5 * Math.sin(ix * 0.17 + tShift) * Math.cos(iz * 0.15 - tShift * 0.7);
        const alphaFloat = (1 - vis) * (0.48 + 0.14 * wisp);
        const p = idx * 4;
        fogData[p] = 14 + Math.round(10 * wisp);
        fogData[p + 1] = 24 + Math.round(14 * wisp);
        fogData[p + 2] = 40 + Math.round(18 * wisp);
        fogData[p + 3] = Math.round(clamp(alphaFloat, 0, 0.72) * 255);
      }
    }
    fogTex.needsUpdate = true;
  }

  function updateStructureBeam(
    beamMesh: THREE.Mesh,
    beamFlare: THREE.Mesh | null,
    origin: THREE.Vector3,
    targetId: number | null,
    entityPosLookup: ReadonlyMap<number, THREE.Vector3>,
  ): void {
    if (targetId === null) {
      beamMesh.visible = false;
      if (beamFlare) beamFlare.visible = false;
      return;
    }
    const targetPos = entityPosLookup.get(targetId);
    if (!targetPos) {
      beamMesh.visible = false;
      if (beamFlare) beamFlare.visible = false;
      return;
    }
    tmpTargetPos.copy(targetPos);
    tmpTargetPos.y += 1.05;
    const dist = origin.distanceTo(tmpTargetPos);
    if (dist < 0.2) {
      beamMesh.visible = false;
      if (beamFlare) beamFlare.visible = false;
      return;
    }
    beamMesh.visible = true;
    beamMesh.position.copy(origin);
    beamMesh.lookAt(tmpTargetPos);
    beamMesh.scale.set(1, 1, dist);
    if (beamFlare) {
      beamFlare.visible = true;
      beamFlare.position.copy(tmpTargetPos);
    }
  }

  function updateTowerStates(
    towers: readonly TowerEntity[],
    entityPosLookup: ReadonlyMap<number, THREE.Vector3>,
  ): void {
    for (let i = 0; i < towers.length; i++) {
      const t = towers[i]!;
      // Match by nearest coordinates since tower IDs in sim are numeric UnitEntity.id
      let matched: TowerVisual | null = null;
      let bestD2 = 4.0;
      for (const tv of towerVisuals.values()) {
        const dx = tv.x - t.x;
        const dz = tv.z - t.z;
        const d2 = dx * dx + dz * dz;
        if (d2 < bestD2) {
          bestD2 = d2;
          matched = tv;
        }
      }
      if (!matched) continue;
      matched.alive = !t.dead;
      matched.intactGroup.visible = matched.alive;
      matched.rubbleGroup.visible = !matched.alive;
      if (matched.alive) {
        updateStructureBeam(matched.beamMesh, matched.beamFlare, matched.beamOrigin, t.targetId, entityPosLookup);
      } else {
        matched.beamMesh.visible = false;
        matched.beamFlare.visible = false;
      }
    }
  }

  function updateCoreStates(
    cores: readonly [CoreEntity, CoreEntity],
    entityPosLookup: ReadonlyMap<number, THREE.Vector3>,
  ): void {
    for (let i = 0; i < cores.length; i++) {
      const c = cores[i]!;
      const cv = coreVisuals.get(c.team === "vermilion" ? "vermilion" : "azure");
      if (!cv) continue;
      cv.alive = !c.dead;
      cv.intactGroup.visible = cv.alive;
      cv.rubbleGroup.visible = !cv.alive;
      if (cv.alive) {
        updateStructureBeam(cv.beamMesh, null, cv.beamOrigin, c.targetId, entityPosLookup);
      } else {
        cv.beamMesh.visible = false;
      }
    }
  }

  // Initial fog stamp
  updateFogOfWar(null, 0);

  return {
    root,
    sunLight,
    update(snapshot, dt, elapsedSec, playerPos, entityPosLookup): void {
      const safeDt = clamp(dt, 0, 0.1);

      // 1. Dynamic Chiaroscuro day / dusk interpolation
      const dusk = clamp(snapshot?.duskFactor ?? 0, 0, 1);
      sunLight.color.copy(sunColorDay).lerp(sunColorDusk, dusk * 0.65);
      sunLight.intensity =
        theme.lighting.sunIntensity * (1 - dusk * (1 - theme.lighting.duskSunScale));
      hemiLight.color.copy(skyDay).lerp(skyDusk, dusk * 0.65);
      liveFogColor.copy(baseFogColor).lerp(duskFogColor, dusk);
      fog.color.copy(liveFogColor);
      if (scene.background instanceof THREE.Color) {
        scene.background.copy(liveFogColor);
      }

      // 2. Scroll river currents & caustics
      riverWaterTex.offset.y = (elapsedSec * 0.085) % 1;
      riverCausticTex.offset.y = (elapsedSec * 0.14) % 1;
      riverCausticTex.offset.x = Math.sin(elapsedSec * 0.35) * 0.08;

      // 3. Flicker fire braziers & rising sparks
      let emberIdx = 0;
      for (let i = 0; i < braziers.length; i++) {
        const b = braziers[i]!;
        const flick = 0.88 + 0.18 * Math.sin(elapsedSec * 9.5 + b.phase) + 0.08 * Math.sin(elapsedSec * 23 + b.phase);
        b.flame.scale.set(0.92 + 0.12 * flick, 0.85 + 0.25 * flick, 0.92 + 0.12 * flick);
        b.flame.rotation.y = elapsedSec * 1.4 + b.phase;
        b.glow.scale.setScalar(0.9 + 0.16 * flick);
        if (b.light) {
          b.light.intensity = 4.6 * flick;
        }
        for (let k = 0; k < 6; k++) {
          const life = (elapsedSec * 0.72 + b.phase * 0.31 + k / 6) % 1;
          const angle = elapsedSec * 1.8 + k * 1.9 + b.phase;
          const spread = 0.12 + life * 0.45;
          dummy.position.set(
            b.x + Math.cos(angle) * spread,
            b.y + life * 2.15,
            b.z + Math.sin(angle) * spread,
          );
          const sc = Math.max(0.01, (1 - life) * (0.65 + 0.5 * Math.sin(life * Math.PI)));
          dummy.scale.setScalar(sc);
          dummy.rotation.set(life * 5, angle, 0);
          dummy.updateMatrix();
          emberMesh.setMatrixAt(emberIdx++, dummy.matrix);
        }
      }
      emberMesh.instanceMatrix.needsUpdate = true;

      // 4. Animate towers, cores, and Boss Pit decal
      bossDecal.rotation.z = elapsedSec * 0.14;
      for (const tv of towerVisuals.values()) {
        if (!tv.alive) continue;
        tv.crystal.rotation.y = elapsedSec * 1.15;
        tv.crystal.position.y = 5.35 + Math.sin(elapsedSec * 2.4 + tv.x) * 0.16;
        tv.halo.rotation.z = elapsedSec * 0.9;
        tv.baseRing.rotation.z = -elapsedSec * 0.35;
      }
      for (const cv of coreVisuals.values()) {
        if (!cv.alive) continue;
        cv.crystal.rotation.y = elapsedSec * 0.85;
        cv.crystal.position.y = 3.85 + Math.sin(elapsedSec * 1.9) * 0.22;
        cv.ringOuter.rotation.x = Math.PI * 0.25 + elapsedSec * 0.55;
        cv.ringOuter.rotation.y = elapsedSec * 0.42;
        cv.ringInner.rotation.x = -Math.PI * 0.32 - elapsedSec * 0.72;
        cv.ringInner.rotation.z = elapsedSec * 0.48;
      }

      if (snapshot) {
        updateTowerStates(snapshot.towers, entityPosLookup);
        updateCoreStates(snapshot.cores, entityPosLookup);
      }

      // 5. Smooth proximity canopy fade for trees near player hero
      if (playerPos) {
        let dirtyTrees = false;
        for (let i = 0; i < treeTransforms.length; i++) {
          const t = treeTransforms[i]!;
          const dist = Math.hypot(t.x - playerPos.x, t.z - playerPos.z);
          const targetFade = dist < 5.6 ? 0.34 + 0.66 * smoothstep(2.2, 5.6, dist) : 1.0;
          if (Math.abs(t.fade - targetFade) > 0.01) {
            t.fade += (targetFade - t.fade) * Math.min(1, safeDt * 10);
            const sXZ = t.radius * 1.15 * t.fade;
            const sY = (t.height / 4.2) * (0.55 + 0.45 * t.fade);
            dummy.position.set(t.x, t.y, t.z);
            dummy.rotation.set(0, t.yaw, 0);
            dummy.scale.set(sXZ, sY, sXZ);
            dummy.updateMatrix();
            foliageLowMesh.setMatrixAt(i, dummy.matrix);
            foliageTopMesh.setMatrixAt(i, dummy.matrix);
            dirtyTrees = true;
          }
        }
        if (dirtyTrees) {
          foliageLowMesh.instanceMatrix.needsUpdate = true;
          foliageTopMesh.instanceMatrix.needsUpdate = true;
        }
      }

      // 6. Throttle Fog of War DataTexture updates (~12Hz) for crisp performance
      fogTickAccum += safeDt;
      if (fogTickAccum >= 0.085) {
        fogTickAccum = 0;
        updateFogOfWar(snapshot, elapsedSec);
      }
    },
    updateShadows(positions): void {
      const count = Math.min(maxShadows, positions.length);
      for (let i = 0; i < count; i++) {
        const p = positions[i]!;
        dummy.position.set(p.x, p.y + 0.05, p.z);
        dummy.rotation.set(0, 0, 0);
        const s = Math.max(0.35, p.radius * 1.15);
        dummy.scale.set(s, 1, s);
        dummy.updateMatrix();
        shadowPool.setMatrixAt(i, dummy.matrix);
      }
      shadowPool.count = count;
      shadowPool.instanceMatrix.needsUpdate = true;
    },
    dispose(): void {
      scene.remove(root);
      for (let i = 0; i < disposables.length; i++) {
        disposables[i]!.dispose();
      }
      disposables.length = 0;
      towerVisuals.clear();
      coreVisuals.clear();
    },
  };
}

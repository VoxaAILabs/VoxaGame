---
name: driving-presets
description: Full typed recipes for coastal drive (stylized-cel), cartoon kart circuit (KartDriftController) and wet-night street (unbound-neon) worlds built on @pressmake/three-runtime.
triggers: [drive, driving, drift, racing, racer, race, kart, car, road, street, circuit, rally, nitro, highway, coastal, neon, 赛车, 漂移, 卡丁车, 飙车, 公路, 驾驶, street-racer-3d, ocean-skiff-3d, unbound-neon]
---

# three-3d-creator reference — Driving presets

Use only when the brief is actually about vehicles. These are NOT defaults for non-driving games.

## First playable driving

Use these signatures directly. The host resolves public packages. See `three-runtime-api.md` for the WebGPU shell, the single rain sky, wet surfaces and the spline-to-clearance adapter.

```ts
import type { PerspectiveCamera } from "three";
import { ArcadeCarController, ContactBus, SplineRoadTrack, createFollowCamera3C,
  createRuntimeSession, type ArcadeCarInput, type ArcadeCarState } from "@pressmake/three-runtime";
import { DEFAULT_CIRCUIT_CONTROL_POINTS, createDrivingPhysicsCapability,
  createFollowCamera3CCapability, createDriftFeedbackCapability,
  type DrivingPhysicsState } from "@pressmake/three-runtime/capabilities/action-driving";

export function driving(camera: PerspectiveCamera) {
  // RoadControlPoint = { readonly x: number; readonly y: number; readonly z: number; readonly bank?: number }
  const track = new SplineRoadTrack({ points: DEFAULT_CIRCUIT_CONTROL_POINTS,
    closed: true, roadHalfWidth: 7, samplesPerSegment: 32 });
  const bus = new ContactBus();
  const physics = createDrivingPhysicsCapability({ track, contactBus: bus, checkpointCount: 4, spawnS: 0 });
  const drivingModuleId = physics.module.contract.id;
  const chase = createFollowCamera3CCapability({ drivingModuleId, camera, terrain: track, contactBus: bus });
  const feedback = createDriftFeedbackCapability({ drivingModuleId });
  const session = createRuntimeSession();
  session.load({ schemaVersion: 1, projectId: "drive", fixedDt: 1 / 120 },
    [physics.module, chase.module, feedback]);
  return { track, session, step(input: ArcadeCarInput, dt: number) {
    const tick = session.getTick() + 1;
    session.step(Object.entries(input).map(([actionId, value]) => ({ tick, actionId, value: Number(value) })), dt);
    return physics.getControllerState(session.getModuleState<DrivingPhysicsState>(drivingModuleId)!);
  } };
}

// Alternative direct controller for a shell without RuntimeSession.
export function arcade(camera: PerspectiveCamera, track: SplineRoadTrack) {
  const bus = new ContactBus();
  const car = new ArcadeCarController({ track, bus, spawnS: 0, spawnLateral: 0 });
  const chase = createFollowCamera3C(camera, track, bus, { framing: "low-three-quarter-drift" });
  return { car, chase, step(input: ArcadeCarInput, dt: number): ArcadeCarState { return car.step(input, dt); } };
}
```

- `ArcadeCarInput` requires numeric `steer` (−1…1), `throttle`, `brake` (0…1) and boolean `drift`, `nitro`. Call one controller per fixed step. For the capability path call `session.present(ctx.interpolationAlpha)` once per frame and `session.restart()` on reset. For direct steering call `chase.update(car.state, dt)` each frame and `car.reset()`, `chase.reset(car.state)` on reset.
- `track.sampleAtS(rawS: number, lateral?: number): RoadSample` gives `centerX/Y/Z`, `tangentX/Z`, `roadHeight`, `heading`, `bank`. Use `track.projectPoint(x: number, z: number, hintS?: number, y?: number): RoadSample` for world coordinates.

```ts
declare function createDrivingPhysicsCapability(options?: DrivingPhysicsCapabilityOptions): {
  readonly module: RuntimeBehaviorModule<DrivingPhysicsState>;
  readonly track: SplineRoadTrack;
  readonly contactBus: ContactBus;
  readonly getControllerState: (state: Readonly<DrivingPhysicsState>) => Readonly<KartDriftState>;
};
declare function createFollowCamera3CCapability(options: FollowCamera3CCapabilityOptions): {
  readonly module: RuntimeBehaviorModule<FollowCamera3CCapabilityState>;
  readonly getRigHandle: () => FollowCamera3C | null;
};
declare function createDriftFeedbackCapability(options: DriftFeedbackCapabilityOptions): RuntimeBehaviorModule<DriftFeedbackState>;
declare function createFollowCamera3C(camera: THREE.PerspectiveCamera, terrain: TerrainSampler,
  bus: ContactBus, opts?: FollowCameraOptions): FollowCamera3C;
```

The scene recipes below use standalone presentation. Inside `mountOriginalThreeGame` reuse the shell world and only load assets present in the project.

## A. Coastal Drive (`stylized-cel`, `theme="coastal"`)

```ts
import type * as THREE from "three";
import { ArcadeCarController, ContactBus, OceanWaveField, type ArcadeCarInput, type SplineRoadTrack, type TerrainSampler } from "@pressmake/three-runtime";
import { createWorldPresentation } from "@pressmake/three-runtime/world-presentation";
import { createTerrainSurface } from "@pressmake/three-runtime/terrain-surface";
import { createPathSurface } from "@pressmake/three-runtime/path-surface";
import { createOceanSurface } from "@pressmake/three-runtime/ocean-surface";
import { createKitbashDressing } from "@pressmake/three-runtime/scene-dressing";
import { createHeroPresentation, createSignatureEffects } from "@pressmake/three-runtime/hero-presentation";
import { createFollowCamera3C } from "@pressmake/three-runtime/camera";
import { createLayeredAudioEngine } from "@pressmake/three-runtime/vfx-audio";

export function mountCoastalDrive(
  renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.PerspectiveCamera,
  track: SplineRoadTrack, terrainSampler: TerrainSampler, seed: number,
) {
  const bus = new ContactBus();
  const controller = new ArcadeCarController({ track, bus });
  const world = createWorldPresentation(renderer, scene, camera, {
    look: "stylized-cel", preset: "golden-coast",
    assets: { hdrUrl: "./assets/art-kit/hdri/golden-coast.hdr" },
  });
  const terrain = createTerrainSurface(scene, { track, lighting: world.lighting });
  const road = createPathSurface(scene, track, {
    look: "stylized-cel", lighting: world.lighting,
    maps: {
      albedoUrl: "./assets/art-kit/pbr/asphalt_diff.jpg",
      normalUrl: "./assets/art-kit/pbr/asphalt_nor.jpg",
      roughnessUrl: "./assets/art-kit/pbr/asphalt_rough.jpg",
    },
    kerbs: true, parapets: true, dashedMarkings: true, gantry: true,
  });
  const ocean = createOceanSurface(scene, new OceanWaveField({ seed }), {
    sparkleIntensity: 1, shorelineFoam: true, lighting: world.lighting,
  });
  const dressing = createKitbashDressing(scene, {
    look: "stylized-cel", style: "coastal", glbUrl: "./assets/art-kit/models/coastal_kit.glb",
    track, sampleHeight: (x, z) => terrain.sampleHeight(x, z), seed, lighting: world.lighting,
  });
  const hero = createHeroPresentation(scene, {
    glbUrl: "./assets/models/hero-car.glb", contractUrl: "./assets/models/hero-car.actor.json",
    look: "stylized-cel", lighting: world.lighting,
  });
  world.setHeroObject(hero.root);
  const fx = createSignatureEffects(scene, bus, { look: "stylized-cel", heroMount: hero.body, track });
  const follow = createFollowCamera3C(camera, terrainSampler, bus, { framing: "low-three-quarter-drift" });
  const audio = createLayeredAudioEngine(bus);

  return {
    unlockAudio: () => audio.unlock(),
    step(input: ArcadeCarInput, dt = 1 / 60) {
      const car = controller.step(input, dt);
      const boost = car.boosting ? 1 : 0;
      const slip = car.visualSlipAngle;
      hero.root.position.set(car.x, car.y, car.z);
      hero.root.rotation.y = car.heading;
      hero.setMotion({ speed: car.speed, steer: car.steerAngle, slip, brake: input.brake, boost, groundNormal: car.normal, dt });
      follow.update({ x: car.x, y: car.y, z: car.z, heading: car.heading, speed: car.speed, carveAngle: car.carveAngle, slip, boosting: car.boosting }, dt);
      fx.update(dt, { position: hero.root.position, heading: car.heading, speed: car.speed, slip, drifting: car.drifting, boost, trackS: car.trackS });
      audio.updateContinuous({ speed: car.speed, carveIntensity: Math.abs(slip), grounded: car.grounded, boosting: car.boosting, surface: car.surface });
      ocean.update(car.x, car.z, car.time);
      world.update({ time: car.time, dt, focus: hero.root.position, actionIntensity: boost, boost, drift: slip });
      world.render(dt);
    },
    dispose() {
      audio.dispose(); follow.dispose(); fx.dispose(); hero.dispose();
      dressing.dispose(); ocean.dispose(); road.dispose(); terrain.dispose(); world.dispose();
    },
  };
}
```

## B. Cartoon Kart Circuit (`theme="cartoon-circuit"`)

This example combines a controller, track and presentation. Use only the parts that suit the brief. Choose opponents independently or share assets where appropriate. The standalone world is unnecessary inside a presentation kit.

Check that the start grid and finish seam share the direction of travel, and that the car actually reaches the first bend from the grid. Keep the countdown and approach short enough to replay the core action within the native input budget. Validate a real lap through every checkpoint and a restart from the result screen.

```ts
import type * as THREE from "three";
import { ContactBus, type SplineRoadTrack, type TerrainSampler } from "@pressmake/three-runtime";
import { createWorldPresentation } from "@pressmake/three-runtime/world-presentation";
import { createTerrainSurface } from "@pressmake/three-runtime/terrain-surface";
import { createPathSurface } from "@pressmake/three-runtime/path-surface";
import { createKitbashDressing } from "@pressmake/three-runtime/scene-dressing";
import { KartDriftController, createKartInputState, type KartDriftInput } from "@pressmake/three-runtime/kart-drift-physics";
import {
  cloneHeroAssetForOpponent, createHeroPresentation, createSignatureEffects,
  disposeClonedOpponent, mountSeatedDriver,
} from "@pressmake/three-runtime/hero-presentation";
import { createFollowCamera3C } from "@pressmake/three-runtime/camera";
import { createLayeredAudioEngine } from "@pressmake/three-runtime/vfx-audio";

export function attachCustomKartDriver(heroBody: THREE.Object3D, driverGlb: THREE.Object3D) {
  return mountSeatedDriver(heroBody, driverGlb, { baseLean: 0.08 });
}

export function mountCartoonKartCircuit(
  renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.PerspectiveCamera,
  track: SplineRoadTrack, terrainSampler: TerrainSampler, seed: number,
) {
  const bus = new ContactBus();
  const inputState = createKartInputState();
  const world = createWorldPresentation(renderer, scene, camera, {
    look: "stylized-cel", preset: "alpine-day",
    assets: { hdrUrl: "./assets/art-kit/hdri/alpine-day.hdr" },
  });
  const terrain = createTerrainSurface(scene, { track, lighting: world.lighting });
  const road = createPathSurface(scene, track, {
    look: "stylized-cel", surfaceStyle: "stylized-circuit", lighting: world.lighting,
    kerbs: true, dashedMarkings: true, gantry: true, boostPads: true,
  });
  const dressing = createKitbashDressing(scene, {
    look: "stylized-cel", style: "cartoon-circuit",
    track, sampleHeight: (x, z) => terrain.sampleHeight(x, z), seed, lighting: world.lighting,
  });
  const controller = new KartDriftController({ track, bus, objectId: "player-kart", boostPads: road.boostPads });
  const hero = createHeroPresentation(scene, {
    glbUrl: "./assets/models/hero-kart.glb", contractUrl: "./assets/models/hero-kart.actor.json",
    look: "stylized-cel", lighting: world.lighting, objectId: "player-kart", driver: true,
  });
  world.setHeroObject(hero.root);
  let disposed = false;
  const rivals: Array<{ mesh: THREE.Group; s: number; lateral: number; speed: number }> = [];
  void hero.ready.then(() => {
    if (disposed) return;
    const rivalMesh = cloneHeroAssetForOpponent(hero.root, {
      number: 2, accentColor: 0x2563eb, helmetColor: 0x38bdf8,
      objectId: "rival-1", look: "stylized-cel", lighting: world.lighting, scene,
    });
    const r0 = track.sampleAtS(10, 2.4);
    rivalMesh.position.set(r0.centerX + r0.rightX * 2.4, r0.roadHeight, r0.centerZ + r0.rightZ * 2.4);
    rivalMesh.rotation.y = r0.heading;
    scene.add(rivalMesh);
    rivals.push({ mesh: rivalMesh, s: 10, lateral: 2.4, speed: 24 });
  });
  const fx = createSignatureEffects(scene, bus, { look: "stylized-cel", objectId: "player-kart", heroMount: hero.body, track });
  const follow = createFollowCamera3C(camera, terrainSampler, bus, { framing: "low-three-quarter-drift" });
  const audio = createLayeredAudioEngine(bus, { objectId: "player-kart" });

  return {
    inputState,
    unlockAudio: () => audio.unlock(),
    step(input: KartDriftInput = inputState.consumeInput(), dt = 1 / 60) {
      const kart = controller.step(input, dt);
      const slip = kart.visualSlipAngle;
      hero.root.position.set(kart.x, kart.y, kart.z);
      hero.root.rotation.y = kart.heading;
      hero.setMotion({ speed: kart.speed, steer: kart.steerAngle, slip: kart.slipAngle, brake: input.brake, boost: kart.boost, groundNormal: kart.normal, dt });
      for (const r of rivals) {
        r.s = (r.s + r.speed * dt) % track.totalLength;
        const rs = track.sampleAtS(r.s, r.lateral);
        r.mesh.position.set(rs.centerX + rs.rightX * r.lateral, rs.roadHeight, rs.centerZ + rs.rightZ * r.lateral);
        r.mesh.rotation.y = rs.heading;
      }
      road.update(kart.time);
      follow.update({ x: kart.x, y: kart.y, z: kart.z, heading: kart.heading, speed: kart.speed, carveAngle: kart.carveAngle, slip, boosting: kart.boosting }, dt);
      fx.update(dt, { position: hero.root.position, heading: kart.heading, speed: kart.speed, slip, drifting: kart.drifting, boost: kart.boost, trackS: kart.trackS });
      audio.updateContinuous({ speed: kart.speed, carveIntensity: Math.abs(slip), grounded: kart.grounded, boosting: kart.boosting, surface: kart.surface });
      world.update({ time: kart.time, dt, focus: hero.root.position, actionIntensity: kart.boost, boost: kart.boost, drift: slip });
      world.render(dt);
      return kart;
    },
    dispose() {
      disposed = true;
      for (const r of rivals) disposeClonedOpponent(r.mesh);
      rivals.length = 0;
      audio.dispose(); follow.dispose(); fx.dispose(); hero.dispose();
      dressing.dispose(); road.dispose(); terrain.dispose(); world.dispose();
    },
  };
}
```

## C. Wet-Night Street (`unbound-neon`)

```ts
import type * as THREE from "three";
import type { ContactBus, SplineRoadTrack } from "@pressmake/three-runtime";
import { createWorldPresentation } from "@pressmake/three-runtime/world-presentation";
import { createPathSurface } from "@pressmake/three-runtime/path-surface";
import { createWindowFacadeMaterial } from "@pressmake/three-runtime/facade-material";
import { createKitbashDressing } from "@pressmake/three-runtime/scene-dressing";
import { createHeroPresentation, createSignatureEffects } from "@pressmake/three-runtime/hero-presentation";

export async function mountNightStreet(
  renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.PerspectiveCamera,
  track: SplineRoadTrack, bus: ContactBus, seed: number,
) {
  const world = createWorldPresentation(renderer, scene, camera, {
    look: "unbound-neon", preset: "night-city", assets: { hdrUrl: "./assets/art-kit/hdri/night-city.hdr" },
  });
  const road = createPathSurface(scene, track, {
    look: "unbound-neon",
    maps: {
      albedoUrl: "./assets/art-kit/pbr/asphalt_diff.jpg",
      normalUrl: "./assets/art-kit/pbr/asphalt_nor.jpg",
      roughnessUrl: "./assets/art-kit/pbr/asphalt_rough.jpg",
    },
  });
  // This standalone example receives an actual WebGLRenderer. In a shell pass game.activeBackend.
  const wet = await road.bindWetLayer({ backend: "webgl2", wetness: 0.78 });
  world.environment?.bindWetSurface(wet);
  const facade = createWindowFacadeMaterial({ quality: "near", roomDepth: 0.32 });
  const skyline = createKitbashDressing(scene, {
    look: "unbound-neon", style: "urban-canyon", glbUrl: "./assets/art-kit/models/city_kit.glb", distantSkyline: true, seed, track,
  });
  const hero = createHeroPresentation(scene, {
    glbUrl: "./assets/models/hero-car.glb", contractUrl: "./assets/models/hero-car.actor.json", look: "unbound-neon",
  });
  world.setHeroObject(hero.root);
  const fx = createSignatureEffects(scene, bus, { look: "unbound-neon", heroMount: hero.body, track });
  return { world, road, wet, facade, skyline, hero, fx };
}
```

## Check the chosen interaction

Verify handling, route clearance, collision and restart with actual controls. Reset camera and interpolation history with the simulation. Tune distance and tracking to the intended view. Check legibility on both viewports. Use real slip, contact or other gameplay signals for requested feedback. See `three-runtime-api.md` for observation.

For a wet path, update the effect once per frame and check that the material follows the same banks and crests as the mesh. Inspect the actual loaded detail at the camera distances that matter.

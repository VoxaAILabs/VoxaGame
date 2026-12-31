---
name: driving-presets
description: PBR, -Z, forward-only boost, AI rivals, HUD, lighting. Wheeled GLBs require actor processing, spinning wheels, front steering and normalScale >= 0.9.
triggers: [
  drive, driving, drift, racing, racer, race, kart, car, road, street, circuit, rally, nitro, highway, coastal, neon,
  "\u8d5b\u8f66", "\u6f02\u79fb", "\u5361\u4e01\u8f66", "\u98d9\u8f66", "\u516c\u8def", "\u9a7e\u9a76",
  street-racer-3d, ocean-skiff-3d, unbound-neon, vehicle, vehicles, vehicular, chase, pursuit, karting, karts, cars,
  motorcycle, truck, boat, speedboat, flight, aircraft, airplane, jet, helicopter, spaceship,
  wheeled, buggy, van, trucks, motorcycles, rover, tractor, roadster, stunt driving, offroad, delivery truck
]
---

# three-3d-creator reference — Driving presets

## Vehicle checks for driving and flight

For vehicle briefs only.

- **Assets.** Prefer real PBR vehicles and landmarks over primitive box cars.
  When `voxa3d` is available and authorized, generate shadowless studio references on pure white (`#FFFFFF`), then use `image_to_3d`. Target 100K triangles / 2K textures / Draco for the player hero and 50K triangles / 2K textures / Draco for rivals and landmarks.
  Render each vehicle GLB from front, side and rear. Verify nose and tail, then lock one visual parent's yaw offset so the nose points along local `-Z`. Keep physics unchanged.
- **Boost and nitro.** Add speed along the current steered heading only. Check the boost impulse before collisions for `dot(velocityDelta, forward) > 0` and zero lateral kick. Never steer away from a hazard or objective for the player. Queue `ArcadeCarController.applyForwardBoost` once per surge with optional bounded hazard immunity (`immunitySeconds`, 0–2 s).
- **Competition.** Races, chases and vehicular contests require distinct AI rivals. Vary lines and temperaments (cut inside or play safe outside). Update live pack ranking on overtakes and separate colliding vehicles promptly.
- **Framing and light.** Keep the screen center, flight path and road apex clear of opaque HUD pills. Match the skybox to directional rim light, contact shadows and distance fog. Clamp wet-surface specular highlights so the road never blows out to pure white.

**Required for wheeled vehicles, including rivals**

- Every GLB must pass `processActorGlbInWorkspace` (`vehicle_prop`, new output) for `vehicle-wheel-separation`. Verify independent nodes (e.g. `Wheel_FL`, `Wheel_FR`, `Wheel_RL`, `Wheel_RR`) or actor-local `wheelFit`.
  Never bypass actor processing with `optimizeGlbZeroBlender` alone or drive a raw `loadConfiguredGlb` mesh.
- Mount via `createHeroPresentation` or `mountVehicleWheelRig`. AI-fused arches require a clean wheel-less chassis. Reprocess it, verify the fit and use `createVehicleWheelRigController` with `wheelMode: "pbr-replacement"`. Fused contracts reject replacements.
  For layouts beyond the four-wheel mount, bind each processed hub to its own spin pivot and verify articulation.
- Call `hero.setMotion({ speed, steer, dt })` or `rig.step({ speed, steerAngle: steer, dt })` every frame. Use signed ground speed (m/s) for `wheelSpin += speed * dt / radius` and front-only yaw (rad). Check each axle through turns. Never ship static wheels.
- Report `wheeledVehicle: true`, `speedMps`, `articulated`, `wheelCount` and actual pivot `wheelSpin` in `getSnapshot().metrics`.
- Keep normal maps and `normalScale >= 0.9` in magnitude per axis. Only on rippling decimated panels, use `applyPbrRoughnessFloor` from `await loadThreeRuntimeCraft(THREE)` with targeted `includeNames` and subtle clearcoat/envMap contrast.

## First playable driving

See `three-runtime-api.md` for WebGPU, wet surfaces and spline clearance.

```ts
import type { PerspectiveCamera } from "three";
import { ArcadeCarController, ContactBus, SplineRoadTrack, createFollowCamera3C,
  createRuntimeSession, type ArcadeCarInput, type ArcadeCarState } from "@pressmake/three-runtime";
import { DEFAULT_CIRCUIT_CONTROL_POINTS, createDrivingPhysicsCapability,
  createFollowCamera3CCapability, createDriftFeedbackCapability,
  type DrivingPhysicsState } from "@pressmake/three-runtime/capabilities/action-driving";

export function driving(camera: PerspectiveCamera) {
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

- `ArcadeCarInput` takes `steer` (−1…1), `throttle`, `brake` (0…1) and boolean `drift`, `nitro`. Step once per fixed tick. Present via `session.present(ctx.interpolationAlpha)` each frame and reset via `session.restart()`. Direct path uses `chase.update(car.state, dt)`, `car.reset()` and `chase.reset(car.state)`.
- Read `RoadSample` via `track.sampleAtS(rawS, lateral?)` or `track.projectPoint(x, z, hintS?, y?)`. Use `physics.getControllerState(state)` and `chase.getRigHandle()` for capability access.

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

The fixed line illustrates presentation only. Give competitors independent decisions.

Align grid and finish with travel. Reach the first bend and replay the core action within the input budget. Drive a full lap through every checkpoint and restart from results.

```ts
import type * as THREE from "three";
import { ContactBus, type SplineRoadTrack, type TerrainSampler } from "@pressmake/three-runtime";
import { createWorldPresentation } from "@pressmake/three-runtime/world-presentation";
import { createTerrainSurface } from "@pressmake/three-runtime/terrain-surface";
import { createPathSurface } from "@pressmake/three-runtime/path-surface";
import { createKitbashDressing } from "@pressmake/three-runtime/scene-dressing";
import { KartDriftController, createKartInputState, type KartDriftInput } from "@pressmake/three-runtime/kart-drift-physics";
import { createHeroPresentation, createSignatureEffects, mountSeatedDriver } from "@pressmake/three-runtime/hero-presentation";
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
  const kartAsset = {
    glbUrl: "./assets/models/hero-kart.glb", contractUrl: "./assets/models/hero-kart.actor.json",
    look: "stylized-cel", lighting: world.lighting, driver: true,
  } as const;
  const hero = createHeroPresentation(scene, { ...kartAsset, objectId: "player-kart" });
  const rival = createHeroPresentation(scene, { ...kartAsset, objectId: "rival-1", accentColor: 0x2563eb });
  let rivalS = 10;
  world.setHeroObject(hero.root);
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
      rivalS = (rivalS + 24 * dt) % track.totalLength;
      const rs = track.sampleAtS(rivalS, 2.4);
      rival.root.position.set(rs.centerX + rs.rightX * 2.4, rs.roadHeight, rs.centerZ + rs.rightZ * 2.4);
      rival.root.rotation.y = rs.heading;
      rival.setMotion({ speed: 24, steer: Math.atan(1.6 * rs.curvature), dt });
      road.update(kart.time);
      follow.update({ x: kart.x, y: kart.y, z: kart.z, heading: kart.heading, speed: kart.speed, carveAngle: kart.carveAngle, slip, boosting: kart.boosting }, dt);
      fx.update(dt, { position: hero.root.position, heading: kart.heading, speed: kart.speed, slip, drifting: kart.drifting, boost: kart.boost, trackS: kart.trackS });
      audio.updateContinuous({ speed: kart.speed, carveIntensity: Math.abs(slip), grounded: kart.grounded, boosting: kart.boosting, surface: kart.surface });
      world.update({ time: kart.time, dt, focus: hero.root.position, actionIntensity: kart.boost, boost: kart.boost, drift: slip });
      world.render(dt);
      return kart;
    },
    dispose() {
      rival.dispose();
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

Test handling, clearance, collisions and restart on both viewports. Reset camera and interpolation with simulation. Drive feedback from real slip and contact. Update wet effects each frame and check banks, crests and loaded detail at gameplay distance.

import * as THREE from "three";
import { describe, expect, it } from "vitest";
import {
  WEATHER_ATMOSPHERE_PRESETS,
  createEnvironmentLightingController,
  interpolateWeatherAtmosphereState,
} from "./environment-lighting.js";
import { coerceBoundThreeLookSpec, resolveShellOptionsFromLookSpec } from "./look-spec-adapter.js";
import { createWetAsphaltSurface } from "./wet-surface.js";
import { createWorldPresentation } from "./world-presentation.js";

describe("environment-lighting & look-spec decoupling", () => {
  it("smoothly interpolates clear <-> sunlit-shower <-> rain-night and drives sky, fog, clouds, emissive signs, and wetness", () => {
    const scene = new THREE.Scene();
    const wetSurface = createWetAsphaltSurface({ wetness: 0, puddleCoverage: 0 });
    const signMat = new THREE.MeshStandardMaterial({
      color: 0x111111,
      emissive: 0x00e5ff,
      emissiveIntensity: 1,
    });

    const controller = createEnvironmentLightingController(null, scene, {
      initialState: "clear",
      cloudQuality: "volumetric",
      wetSurface,
    });
    const unregisterSign = controller.registerEmissiveTarget(signMat, 1.0);

    expect(controller.cloudMeshes.length).toBe(3);
    expect(controller.getState().preset).toBe("clear");
    expect(wetSurface.getState().wetness).toBe(0);
    expect(signMat.emissiveIntensity).toBeCloseTo(WEATHER_ATMOSPHERE_PRESETS.clear.windowSignEmissive, 3);

    // Transition clear -> sunlit-shower over 4 seconds
    controller.transitionTo("sunlit-shower", 4);
    expect(controller.isTransitioning()).toBe(true);

    controller.update(2); // midpoint
    const midShower = controller.getState();
    expect(midShower.wetness).toBeGreaterThan(0.2);
    expect(midShower.wetness).toBeLessThan(WEATHER_ATMOSPHERE_PRESETS["sunlit-shower"].wetness);
    expect(midShower.cloudCoverage).toBeGreaterThan(WEATHER_ATMOSPHERE_PRESETS.clear.cloudCoverage);
    expect(wetSurface.getState().wetness).toBeCloseTo(midShower.wetness, 4);

    controller.update(2); // finish sunlit-shower
    expect(controller.isTransitioning()).toBe(false);
    expect(controller.getState().preset).toBe("sunlit-shower");
    expect(controller.getState().wetness).toBeCloseTo(WEATHER_ATMOSPHERE_PRESETS["sunlit-shower"].wetness, 4);

    // Transition sunlit-shower -> rain-night over 4 seconds
    const fogBeforeNight = (scene.fog as THREE.FogExp2).density;
    controller.transitionTo("rain-night", 4);
    controller.update(2);
    const midNight = controller.getState();
    expect(midNight.skyLuminance).toBeLessThan(WEATHER_ATMOSPHERE_PRESETS["sunlit-shower"].skyLuminance);
    expect(midNight.skyLuminance).toBeGreaterThan(WEATHER_ATMOSPHERE_PRESETS["rain-night"].skyLuminance);
    expect(midNight.windowSignEmissive).toBeGreaterThan(WEATHER_ATMOSPHERE_PRESETS["sunlit-shower"].windowSignEmissive);

    controller.update(2);
    expect(controller.getState().preset).toBe("rain-night");
    expect(signMat.emissiveIntensity).toBeCloseTo(WEATHER_ATMOSPHERE_PRESETS["rain-night"].windowSignEmissive, 3);
    expect(wetSurface.getState().puddleCoverage).toBeCloseTo(WEATHER_ATMOSPHERE_PRESETS["rain-night"].puddleCoverage, 4);
    expect((scene.fog as THREE.FogExp2).density).toBeGreaterThan(fogBeforeNight);

    // Transition rain-night -> clear
    controller.transitionTo("clear", 2);
    controller.update(2);
    expect(controller.getState().preset).toBe("clear");
    expect(wetSurface.getState().wetness).toBeCloseTo(0, 4);

    unregisterSign();
    wetSurface.dispose();
    signMat.dispose();
    controller.dispose();
  });

  it("budgets architectural emission separately and hands rain ownership back without mutating signals", () => {
    const scene = new THREE.Scene();
    const weather = createEnvironmentLightingController(null, scene, { initialState: "rain-night" });
    const sign = { emissiveIntensity: 4 }, window = { emissiveIntensity: 3 }, signal = { emissiveIntensity: 1 };
    weather.registerEmissiveTarget(sign, 6, "sign");
    const release = weather.registerEmissiveTarget(window, 6, "window");
    weather.registerEmissiveTarget(signal, 4, "signal");
    let strength = 0;
    const drops = scene.getObjectByName("VoxaRainAndSpray")!;
    weather.setRainRenderer(value => { strength = value; });
    signal.emissiveIntensity = 8;
    weather.update(1 / 60);
    expect(drops.visible).toBe(false);
    expect(strength).toBeGreaterThan(0);
    expect(sign.emissiveIntensity).toBeLessThanOrEqual(1.85);
    expect(window.emissiveIntensity).toBeLessThan(1);
    expect(signal.emissiveIntensity).toBe(8);
    expect(weather.sunLight.intensity).toBeGreaterThan(1);
    expect(weather.hemiLight.intensity).toBeGreaterThan(1);
    weather.setRainRenderer(null);
    weather.update(1 / 60);
    expect(drops.visible).toBe(true);
    release();
    expect(window.emissiveIntensity).toBe(3);
    weather.dispose();
    expect(sign.emissiveIntensity).toBe(4);
    expect(signal.emissiveIntensity).toBe(8);
  });

  it("interpolates azimuth along the shortest angular arc", () => {
    const a = { ...WEATHER_ATMOSPHERE_PRESETS.clear, sunAzimuthDeg: 350 };
    const b = { ...WEATHER_ATMOSPHERE_PRESETS.clear, sunAzimuthDeg: 10 };
    const mid = interpolateWeatherAtmosphereState(a, b, 0.5, false);
    expect(mid.sunAzimuthDeg).toBeCloseTo(360, 4);
  });

  it("breaks the historical standard-pbr => alpine-day / ibl-only hard lock while preserving legacy presets", () => {
    const rainNightLook = coerceBoundThreeLookSpec({
      schemaVersion: 1,
      presetId: "standard-pbr",
      atmosphereIntent: "cyberpunk-rain",
      reflectionStrategy: "planar",
      wetReflections: "planar-coplanar",
      backendPreference: "webgpu",
    });
    expect(rainNightLook.atmosphereIntent).toBe("cyberpunk-rain");
    expect(rainNightLook.reflectionStrategy).toBe("planar");
    expect(rainNightLook.backendPreference).toBe("webgpu");

    const shellOpts = resolveShellOptionsFromLookSpec(rainNightLook);
    expect(shellOpts.look).toBe("standard-pbr");
    expect(shellOpts.preset).toBe("night-city");
    expect(shellOpts.reflectionStrategy).toBe("planar");

    const duskShell = resolveShellOptionsFromLookSpec({
      presetId: "standard-pbr",
      atmosphereIntent: "dusk",
    });
    expect(duskShell.preset).toBe("golden-coast");
    expect((duskShell.sky as { preset?: string })?.preset).toBe("desert-dusk");

    // Legacy standard-pbr without Wave 2 fields (or with strictLegacyLookLock: true) keeps alpine-day default
    const legacyShell = resolveShellOptionsFromLookSpec({
      presetId: "standard-pbr",
    });
    expect(legacyShell.preset).toBe("alpine-day");

    const lockedShell = resolveShellOptionsFromLookSpec({
      presetId: "standard-pbr",
      atmosphereIntent: "cyberpunk-rain",
      strictLegacyLookLock: true,
    });
    expect(lockedShell.preset).toBe("alpine-day");

    // createWorldPresentation respects atmosphereIntent on standard-pbr
    const mockRenderer = {
      toneMapping: THREE.ACESFilmicToneMapping,
      toneMappingExposure: 1,
      outputColorSpace: THREE.SRGBColorSpace,
      shadowMap: { enabled: false, type: THREE.PCFSoftShadowMap },
      render: () => {},
      getSize: (v: THREE.Vector2) => v.set(1280, 720),
      getPixelRatio: () => 1,
      setSize: () => {},
      setPixelRatio: () => {},
    } as unknown as THREE.WebGLRenderer;
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera();
    const world = createWorldPresentation(mockRenderer, scene, camera, {
      look: "standard-pbr",
      atmosphereIntent: "night-rain",
      registerProbe: false,
    });
    expect(world.ibl.preset).toBe("night-city");
    expect(world.sky).toBeNull();
    expect(world.environment?.getState().preset).toBe("rain-night");
    expect(world.environment?.hemiLight.intensity).toBeGreaterThan(1);
    expect(world.environment?.sunLight.intensity).toBeGreaterThan(1);
    expect(scene.environmentIntensity).toBeGreaterThan(0.7);
    const window = { emissiveIntensity: 1 };
    const signal = { emissiveIntensity: 3 };
    world.environment!.registerEmissiveTarget(window, 2, "window");
    world.environment!.registerEmissiveTarget(signal, 3, "signal");
    signal.emissiveIntensity = 5;
    let strength = 0;
    world.environment!.setRainRenderer(v => { strength = v; });
    world.environment!.update(0.01);
    expect(scene.getObjectByName("VoxaRainAndSpray")?.visible).toBe(false);
    expect(strength).toBeGreaterThan(0);
    expect(signal.emissiveIntensity).toBe(5);
    expect(window.emissiveIntensity).toBeLessThan(1);
    world.environment!.setRainRenderer(null);
    world.environment!.update(0);
    expect(world.ibl).toBe(world.environment?.ibl);
    expect(scene.children.filter(o => o instanceof THREE.Light)).toHaveLength(2);
    expect(scene.getObjectByName("VoxaRainAndSpray")?.visible).toBe(true);
    world.environment?.transitionTo("clear", 1);
    world.update({ dt: 1 });
    expect(scene.getObjectByName("VoxaRainAndSpray")?.visible).toBe(false);
    for (const atmosphereIntent of ["dynamic", "cyberpunk-rain"] as const) {
      const opts = resolveShellOptionsFromLookSpec({ presetId: "standard-pbr", iblPreset: "night-city",
        lighting: "daylight", atmosphereIntent, dynamicWeather: true });
      expect(opts.dynamicWeather).toBe(true);
      expect(opts.sky).toMatchObject({ preset: "night-city" });
      expect(opts.atmosphereIntent).toMatch(/night-rain|cyberpunk-rain/);
    }
    world.dispose();
  });
});

it.each([THREE.WebGLCoordinateSystem, THREE.WebGPUCoordinateSystem])("captures local reflections on demand and restores state on failure (%s)", async coordinateSystem => {
  const { createLocalReflectionProbe } = await import("./environment-lighting.js");
  const subject = new THREE.Object3D(), scene = new THREE.Scene();
  const probe = createLocalReflectionProbe({ subject, minIntervalMs: 50, minDistance: 1 });
  let draws = 0, fail = false;
  let bound: unknown = null;
  const renderer = {
    coordinateSystem, xr: { enabled: true }, getActiveCubeFace: () => 0, getActiveMipmapLevel: () => 0,
    getRenderTarget: () => bound, setRenderTarget: (target: unknown) => { bound = target; },
    render() {
      expect(subject.visible).toBe(false);
      if (fail) throw new Error("draw");
      draws++;
    },
  };
  const step = (ms: number) => probe.update(renderer as unknown as THREE.WebGLRenderer, scene, ms);
  expect(step(0)).toBe(true);
  expect(draws).toBe(6);
  expect(step(51)).toBe(false);
  subject.position.x = 2;
  expect(step(52)).toBe(true);
  probe.invalidate();
  expect(step(53)).toBe(false);
  fail = true;
  expect(() => step(104)).toThrow("draw");
  expect(subject.visible).toBe(true);
  expect(bound).toBeNull();
  expect(renderer.xr.enabled).toBe(true);
  fail = false;
  expect(step(105)).toBe(true);
  probe.dispose();
  expect(step(200)).toBe(false);
});

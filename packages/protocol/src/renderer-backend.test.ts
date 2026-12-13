import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  ActiveRendererBackendSchema,
  GpuCapabilityProbeSchema,
  ReflectionStrategySchema,
  RequestedRendererBackendSchema,
  WeatherAtmosphereStateSchema,
  WeatherPresetIdSchema,
} from "./index.js";

describe("renderer-backend protocol contracts", () => {
  it("stays browser-safe with zero node:* imports", async () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const src = await readFile(path.join(dir, "renderer-backend.ts"), "utf8");
    expect(src).not.toMatch(/from\s+["']node:/);
  });

  it("enumerates renderer backends, reflection strategies, and weather presets", () => {
    expect(RequestedRendererBackendSchema.options).toEqual(["auto", "webgpu", "webgl2"]);
    expect(ActiveRendererBackendSchema.options).toEqual([
      "webgpu",
      "webgpu-force-webgl",
      "webgl2",
      "unavailable",
    ]);
    expect(ReflectionStrategySchema.options).toEqual([
      "planar",
      "ssr-probe",
      "probe-only",
      "off",
    ]);
    expect(WeatherPresetIdSchema.options).toEqual([
      "clear",
      "sunlit-shower",
      "rain-night",
      "overcast",
      "custom",
    ]);
  });

  it("validates WeatherAtmosphereStateSchema and GpuCapabilityProbeSchema", () => {
    const atmosphere = WeatherAtmosphereStateSchema.parse({
      preset: "rain-night",
      skyLuminance: 0.35,
      cloudCoverage: 0.85,
      fogDensity: 0.018,
      wetness: 0.92,
      puddleCoverage: 0.55,
      rainIntensity: 0.78,
      windowSignEmissive: 2.4,
      sunElevationDeg: -12,
      sunAzimuthDeg: 215,
      transitionDurationSec: 4.5,
    });
    expect(atmosphere.preset).toBe("rain-night");

    expect(
      WeatherAtmosphereStateSchema.safeParse({
        ...atmosphere,
        wetness: 1.5,
      }).success,
    ).toBe(false);

    const probe = GpuCapabilityProbeSchema.parse({
      isSecureContext: true,
      hasNavigatorGpu: true,
      adapterName: "Apple M3 Max",
      adapterInfoRedacted: false,
      isSoftwareFallback: false,
      confidence: "verified",
      requestedBackend: "auto",
      activeBackend: "webgpu",
      firstFrameMs: 14.2,
      deviceLostCount: 0,
    });
    expect(probe.activeBackend).toBe("webgpu");

    const fallbackProbe = GpuCapabilityProbeSchema.parse({
      isSecureContext: true,
      hasNavigatorGpu: false,
      adapterInfoRedacted: true,
      isSoftwareFallback: true,
      confidence: "unknown",
      requestedBackend: "webgpu",
      activeBackend: "webgl2",
      deviceLostCount: 1,
      fallbackReason: "navigator.gpu unavailable; fell back to WebGL2",
    });
    expect(fallbackProbe.activeBackend).toBe("webgl2");
  });
});

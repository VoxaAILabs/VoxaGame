import { z } from "zod";
import { SafeNonNegativeIntSchema } from "./artifact.js";

export const RequestedRendererBackendSchema = z.enum(["auto", "webgpu", "webgl2"]);
export type RequestedRendererBackend = z.infer<typeof RequestedRendererBackendSchema>;

export const ActiveRendererBackendSchema = z.enum([
  "webgpu",
  "webgpu-force-webgl",
  "webgl2",
  "unavailable",
]);
export type ActiveRendererBackend = z.infer<typeof ActiveRendererBackendSchema>;

export const ReflectionStrategySchema = z.enum([
  "planar",
  "ssr-probe",
  "probe-only",
  "off",
]);
export type ReflectionStrategy = z.infer<typeof ReflectionStrategySchema>;

export const WeatherPresetIdSchema = z.enum([
  "clear",
  "sunlit-shower",
  "rain-night",
  "overcast",
  "custom",
]);
export type WeatherPresetId = z.infer<typeof WeatherPresetIdSchema>;

export const WeatherAtmosphereStateSchema = z
  .object({
    preset: WeatherPresetIdSchema,
    skyLuminance: z.number().finite().min(0).max(10),
    cloudCoverage: z.number().finite().min(0).max(1),
    fogDensity: z.number().finite().min(0).max(1),
    wetness: z.number().finite().min(0).max(1),
    puddleCoverage: z.number().finite().min(0).max(1),
    rainIntensity: z.number().finite().min(0).max(1),
    windowSignEmissive: z.number().finite().min(0).max(10),
    sunElevationDeg: z.number().finite().min(-90).max(90),
    sunAzimuthDeg: z.number().finite().min(-360).max(360),
    transitionDurationSec: z.number().finite().min(0).max(3600),
  })
  .strict();
export type WeatherAtmosphereState = z.infer<typeof WeatherAtmosphereStateSchema>;

export const GpuCapabilityProbeSchema = z
  .object({
    isSecureContext: z.boolean(),
    hasNavigatorGpu: z.boolean(),
    adapterName: z.string().trim().min(1).max(200).optional(),
    adapterInfoRedacted: z.boolean(),
    isSoftwareFallback: z.boolean(),
    confidence: z.enum(["verified", "unknown"]),
    requestedBackend: RequestedRendererBackendSchema,
    activeBackend: ActiveRendererBackendSchema,
    firstFrameMs: z.number().finite().nonnegative().optional(),
    deviceLostCount: SafeNonNegativeIntSchema,
    fallbackReason: z.string().trim().min(1).max(400).optional(),
  })
  .strict();
export type GpuCapabilityProbe = z.infer<typeof GpuCapabilityProbeSchema>;

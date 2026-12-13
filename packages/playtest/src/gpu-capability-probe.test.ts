import { describe, expect, it } from "vitest";
import { GpuCapabilityProbeSchema, PlaytestEvidenceSchema } from "@pressmake/protocol";
import {
  buildGpuCapabilityProbe,
  classifyGpuAdapterCapabilities,
  classifyRenderMode,
  withGameplayCanvasEnvironment,
} from "./assertion-primitives.js";
import { finalizeGatedEvidence } from "./core-assertions.js";

describe("GPU/WebGPU capability probe calibration", () => {
  it("never misclassifies redacted or missing adapter names as verified discrete hardware", () => {
    for (const redacted of ["", "   ", "unknown", "ANGLE", "ANGLE (Google)", "WebGL 2.0", "redacted", "masked"]) {
      const c = classifyGpuAdapterCapabilities({ adapterName: redacted });
      expect(c.adapterInfoRedacted, `adapter="${redacted}"`).toBe(true);
      expect(c.isSoftwareFallback, `adapter="${redacted}"`).toBe(false);
      expect(c.confidence, `adapter="${redacted}"`).toBe("unknown");
      expect(c.renderMode, `adapter="${redacted}"`).toBe("unknown");
      expect(classifyRenderMode(redacted)).toBe("unknown");
    }
  });

  it("identifies SwiftShader, llvmpipe, Microsoft Basic Render Driver, Apple Software, and fallback adapters as software", () => {
    for (const sw of [
      "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader)",
      "llvmpipe (LLVM 15.0.7, 256 bits)",
      "Microsoft Basic Render Driver",
      "Apple Software Renderer",
      "WARP",
    ]) {
      const c = classifyGpuAdapterCapabilities({ adapterName: sw });
      expect(c.isSoftwareFallback, sw).toBe(true);
      expect(c.renderMode, sw).toBe("software");
    }

    const fallback = classifyGpuAdapterCapabilities({ adapterName: "", isFallbackAdapter: true });
    expect(fallback.isSoftwareFallback).toBe(true);
    expect(fallback.renderMode).toBe("software");
  });

  it("recognizes real hardware GPUs and validates WebGPU runtime probe output against Wave 2A schema", () => {
    const probe = buildGpuCapabilityProbe({
      runtimeProbe: {
        webgl2Available: true,
        vendor: "Apple",
        renderer: "Apple M3 Max",
        scrollW: 1280,
        clientW: 1280,
        hasCanvas: true,
        hasHook: true,
        isSecureContext: true,
        hasNavigatorGpu: true,
        runtimeGpuProbe: {
          isSecureContext: true,
          hasNavigatorGpu: true,
          adapterName: "Apple M3 Max",
          adapterInfoRedacted: false,
          isSoftwareFallback: false,
          confidence: "verified",
          requestedBackend: "auto",
          activeBackend: "webgpu",
          firstFrameMs: 14.6,
          deviceLostCount: 0,
        },
      },
      canvasProbe: {
        backend: "webgpu",
        vendor: "Apple",
        renderer: "Apple M3 Max",
        isSecureContext: true,
        hasNavigatorGpu: true,
        firstFrameMs: 14.6,
        deviceLostCount: 0,
      },
    });

    const parsed = GpuCapabilityProbeSchema.parse(probe);
    expect(parsed.activeBackend).toBe("webgpu");
    expect(parsed.isSecureContext).toBe(true);
    expect(parsed.hasNavigatorGpu).toBe(true);
    expect(parsed.confidence).toBe("verified");
    expect(parsed.adapterInfoRedacted).toBe(false);
    expect(parsed.isSoftwareFallback).toBe(false);
    expect(parsed.firstFrameMs).toBe(14.6);
    expect(parsed.deviceLostCount).toBe(0);
  });

  it("records unknown confidence and redacted status when browser hides adapter details on WebGL2", () => {
    const baseEnv = {
      browserName: "chromium",
      browserVersion: "136",
      gpuBackend: "unknown",
      renderMode: "unknown" as const,
      webgl2Available: true,
      viewportId: "desktop" as const,
      viewportWidth: 1280,
      viewportHeight: 720,
    };
    const updatedEnv = withGameplayCanvasEnvironment(baseEnv, {
      backend: "webgl2",
      renderer: "ANGLE (Google)",
      isSecureContext: true,
      hasNavigatorGpu: false,
    });
    expect(updatedEnv.renderMode).toBe("unknown");

    const probe = buildGpuCapabilityProbe({
      env: updatedEnv,
      canvasProbe: {
        backend: "webgl2",
        renderer: "ANGLE (Google)",
        isSecureContext: true,
        hasNavigatorGpu: false,
        firstFrameMs: 22.4,
        deviceLostCount: 1,
      },
      requestedBackend: "webgpu",
    });

    expect(probe.adapterInfoRedacted).toBe(true);
    expect(probe.confidence).toBe("unknown");
    expect(probe.isSoftwareFallback).toBe(false);
    expect(probe.activeBackend).toBe("webgl2");
    expect(probe.deviceLostCount).toBe(1);
    expect(probe.fallbackReason).toBe("webgpu-unavailable-fallback-webgl2");
  });

  it("attaches gpuCapabilityProbe onto PlaytestEvidence via finalizeGatedEvidence", () => {
    const gpuCapabilityProbe = buildGpuCapabilityProbe({
      runtimeProbe: {
        webgl2Available: true,
        renderer: "Apple GPU",
        vendor: "Apple",
        scrollW: 1280,
        clientW: 1280,
        hasCanvas: true,
        hasHook: true,
        isSecureContext: true,
        hasNavigatorGpu: true,
      },
      canvasProbe: {
        backend: "webgl2",
        renderer: "Apple GPU",
        vendor: "Apple",
        isSecureContext: true,
        hasNavigatorGpu: true,
        firstFrameMs: 11.2,
        deviceLostCount: 0,
      },
    });

    const evidence = finalizeGatedEvidence({
      evidenceId: "ev-gpu-probe-test",
      artifactDigestHex: "a".repeat(64),
      suiteVersion: "1.1.0",
      profile: {
        engineId: "three-3d",
        requiresPressMakeHook: true,
        requiresWebGL: true,
        requireHardware3D: false,
        defaultSeed: 42,
        defaultSceneId: "main",
        bootTimeoutMs: 5000,
        mandatoryAssertions: ["boot_no_errors"],
        viewports: [{ id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false }],
      },
      seed: 42,
      startSceneId: "main",
      environments: [
        {
          browserName: "chromium",
          browserVersion: "136",
          gpuBackend: "Apple GPU",
          gpuRenderer: "Apple GPU",
          renderMode: "hardware",
          gameplayCanvasBackend: "webgl2",
          webgl2Available: true,
          viewportId: "desktop",
          viewportWidth: 1280,
          viewportHeight: 720,
        },
      ],
      assertions: [
        {
          id: "boot_no_errors",
          viewportId: "desktop",
          name: "Boot cleanly",
          mandatory: true,
          passed: true,
        },
      ],
      contactSheetPaths: [],
      tracePath: "trace.json",
      consoleErrors: [],
      waivedConsoleErrors: [],
      pageErrors: [],
      allViewportsDetectedHook: true,
      durationMs: 100,
      gpuCapabilityProbe,
    });

    const parsed = PlaytestEvidenceSchema.parse(evidence);
    expect(parsed.gpuCapabilityProbe).toEqual(gpuCapabilityProbe);
  });

  it("P1-1: trusts actual drawn canvas backend over conflicting runtime self-report", () => {
    // Runtime falsely claims webgpu while canvas actually drew with webgl2
    const conflictProbe = buildGpuCapabilityProbe({
      runtimeProbe: {
        webgl2Available: true,
        renderer: "Apple M3 Max",
        vendor: "Apple",
        scrollW: 1280,
        clientW: 1280,
        hasCanvas: true,
        hasHook: true,
        isSecureContext: true,
        hasNavigatorGpu: true,
        runtimeGpuProbe: {
          isSecureContext: true,
          hasNavigatorGpu: true,
          adapterName: "Spoofed WebGPU Adapter",
          adapterInfoRedacted: false,
          isSoftwareFallback: false,
          confidence: "verified",
          requestedBackend: "webgpu",
          activeBackend: "webgpu",
          deviceLostCount: 0,
        },
      },
      canvasProbe: {
        backend: "webgl2",
        renderer: "ANGLE (Apple, Apple M3 Max, OpenGL 4.1)",
        vendor: "Apple",
        isSecureContext: true,
        hasNavigatorGpu: true,
        firstFrameMs: 8.5,
        deviceLostCount: 0,
      },
    });
    expect(conflictProbe.activeBackend).toBe("webgl2");
    expect(conflictProbe.adapterName).toBe("ANGLE (Apple, Apple M3 Max, OpenGL 4.1)");
    expect(conflictProbe.fallbackReason).toContain("runtime-probe-canvas-backend-mismatch");

    // Consistent opt-in webgpu-force-webgl with webgl2 canvas remains valid
    const forceWebGlProbe = buildGpuCapabilityProbe({
      canvasProbe: {
        backend: "webgl2",
        renderer: "Apple M3 Max",
        vendor: "Apple",
        isSecureContext: true,
        hasNavigatorGpu: true,
        runtimeGpuProbe: {
          isSecureContext: true,
          hasNavigatorGpu: true,
          requestedBackend: "auto",
          activeBackend: "webgpu-force-webgl",
          deviceLostCount: 0,
        },
      },
    });
    expect(forceWebGlProbe.activeBackend).toBe("webgpu-force-webgl");
  });
});

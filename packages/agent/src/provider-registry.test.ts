import { describe, expect, it } from "vitest";
import {
  DeepCreationStageIdSchema,
  ProviderStageCapabilitiesSchema,
  StageModelAssignmentSchema,
} from "@pressmake/protocol";
import {
  BUILTIN_PROVIDER_DEFINITIONS,
  resolveProviderStageCapabilities,
  selectBestProviderForStage,
  type ConfiguredStageProviderCandidate,
} from "./provider-registry.js";

describe("Wave 3C — Provider Stage Capabilities Matrix & Stage Selector", () => {
  it("declares schema-valid ProviderStageCapabilities for every built-in provider", () => {
    expect(BUILTIN_PROVIDER_DEFINITIONS.length).toBeGreaterThan(0);
    for (const def of BUILTIN_PROVIDER_DEFINITIONS) {
      const parsed = ProviderStageCapabilitiesSchema.parse(def.stageCapabilities);
      if (def.capabilities.includes("llm")) {
        expect(parsed.coding, def.id).toBe(true);
        expect(parsed.toolCalling, def.id).toBe(true);
      } else {
        expect(parsed, def.id).toEqual({
          coding: false,
          toolCalling: false,
          multimodalVision: false,
          blenderScripting: false,
          supportsShadowScoring: false,
        });
      }
    }
  });

  it("resolves accurate provider & model-level capabilities without falsely claiming vision on text-only models", () => {
    expect(resolveProviderStageCapabilities("openai", "gpt-6.2-sol")).toEqual({
      coding: true,
      toolCalling: true,
      multimodalVision: true,
      blenderScripting: true,
      supportsShadowScoring: true,
    });
    expect(resolveProviderStageCapabilities("google", "gemini-4-hydrogen")).toEqual({
      coding: true,
      toolCalling: true,
      multimodalVision: true,
      blenderScripting: true,
      supportsShadowScoring: true,
    });
    expect(resolveProviderStageCapabilities("anthropic", "claude-sonnet-5-5")).toEqual({
      coding: true,
      toolCalling: true,
      multimodalVision: true,
      blenderScripting: true,
      supportsShadowScoring: true,
    });
    expect(resolveProviderStageCapabilities("deepseek", "deepseek-v4-pro")).toEqual({
      coding: true,
      toolCalling: true,
      multimodalVision: true,
      blenderScripting: true,
      supportsShadowScoring: true,
    });
    // Explicit vision model ID or supportsImages metadata overrides model-level vision accurately
    expect(resolveProviderStageCapabilities("deepseek", "deepseek-vl").multimodalVision).toBe(true);
    expect(resolveProviderStageCapabilities("openrouter", "deepseek/deepseek-v4-pro").multimodalVision).toBe(true);
    expect(resolveProviderStageCapabilities("openrouter", "google/gemini-4-hydrogen").multimodalVision).toBe(true);
    expect(
      resolveProviderStageCapabilities("openai", "gpt-6.2-sol", { supportsImages: false }).multimodalVision,
    ).toBe(false);

    // Media-only providers never claim coding/vision/toolCalling
    expect(resolveProviderStageCapabilities("elevenlabs")).toEqual({
      coding: false,
      toolCalling: false,
      multimodalVision: false,
      blenderScripting: false,
      supportsShadowScoring: false,
    });
    expect(resolveProviderStageCapabilities("voxa3d").coding).toBe(false);

    // Custom providers conservatively default multimodalVision=false unless vision is confirmed
    expect(
      resolveProviderStageCapabilities("my-local-gateway", "qwen-coder-32b", {
        customProvider: { id: "my-local-gateway", capabilities: ["llm"], llmModels: ["qwen-coder-32b"] },
      }),
    ).toMatchObject({
      coding: true,
      toolCalling: true,
      multimodalVision: false,
      blenderScripting: true,
    });
    expect(
      resolveProviderStageCapabilities("my-local-gateway", "qwen2.5-vl-72b", {
        customProvider: { id: "my-local-gateway", capabilities: ["llm"], llmModels: ["qwen2.5-vl-72b"] },
      }).multimodalVision,
    ).toBe(true);
    expect(
      resolveProviderStageCapabilities("my-audio-only", "sfx-1", {
        customProvider: { id: "my-audio-only", capabilities: ["sfx"], llmModels: [] },
      }).coding,
    ).toBe(false);
  });

  it("distinguishes DeepSeek vision models from legacy text models and honors explicit metadata", () => {
    for (const model of ["deepseek-flash", "deepseek-v4", "deepseek-v4.1-flash", "deepseek-vl2"]) {
      expect(resolveProviderStageCapabilities("deepseek", model).multimodalVision).toBe(true);
      expect(resolveProviderStageCapabilities("deepseek", model, { supportsImages: false }).multimodalVision).toBe(false);
    }
    for (const suffix of ["r1", "coder", "v2", "v3.2", "chat", "reasoner", "unknown"]) {
      expect(resolveProviderStageCapabilities("deepseek", "deepseek-" + suffix).multimodalVision).toBe(false);
    }
  });

  it("matches all 5 DeepCreationStageId stages strictly against real configured & available providers", () => {
    const configured: ConfiguredStageProviderCandidate[] = [
      { providerId: "deepseek", modelId: "deepseek-v4-pro", isActiveDefault: true },
      { providerId: "google", modelId: "gemini-4-hydrogen" },
      { providerId: "openai", modelId: "gpt-6.2-sol", enabled: false }, // disabled -> MUST be ignored
      { providerId: "anthropic", modelId: "claude-sonnet-5-5", available: false }, // probe failed -> MUST be ignored
      { providerId: "elevenlabs", modelId: "eleven_v4" }, // media-only -> MUST be ignored
    ];

    const bootstrap = selectBestProviderForStage("bootstrap-playable", configured);
    expect(bootstrap).not.toBeNull();
    expect(StageModelAssignmentSchema.parse(bootstrap)).toMatchObject({
      stage: "bootstrap-playable",
      capabilities: { coding: true, toolCalling: true },
    });
    expect(["deepseek", "google"]).toContain(bootstrap!.providerId);
    expect(bootstrap!.fallbackProviderId).toBeDefined();
    expect(bootstrap!.fallbackModelId).toBeDefined();

    const assetProd = selectBestProviderForStage("asset-production", configured);
    expect(assetProd).not.toBeNull();
    expect(assetProd!.capabilities.blenderScripting).toBe(true);
    expect(["google", "deepseek"]).toContain(assetProd!.providerId);

    // Keep Google first and retain the vision-capable DeepSeek fallback.
    const critic = selectBestProviderForStage("visual-critic", configured);
    expect(critic).toEqual({
      stage: "visual-critic",
      providerId: "google",
      modelId: "gemini-4-hydrogen",
      fallbackProviderId: "deepseek",
      fallbackModelId: "deepseek-v4-pro",
      capabilities: {
        coding: true,
        toolCalling: true,
        multimodalVision: true,
        blenderScripting: true,
        supportsShadowScoring: true,
      },
    });

    const refine = selectBestProviderForStage("targeted-refinement", configured);
    expect(refine).not.toBeNull();
    expect(refine!.capabilities.coding).toBe(true);
    expect(refine!.capabilities.toolCalling).toBe(true);

    const shipGate = selectBestProviderForStage("final-ship-gate", configured);
    expect(shipGate).not.toBeNull();
    expect(["google", "deepseek"]).toContain(shipGate!.providerId);
  });

  it("never fabricates unconfigured providers and returns null for visual-critic when only text-only providers are configured", () => {
    const textOnlyConfigured: ConfiguredStageProviderCandidate[] = [
      { providerId: "deepseek", modelId: "deepseek-reasoner" },
      { providerId: "elevenlabs" },
      { providerId: "voxa3d" },
    ];

    expect(selectBestProviderForStage("visual-critic", textOnlyConfigured)).toBeNull();
    expect(selectBestProviderForStage("bootstrap-playable", textOnlyConfigured)?.providerId).toBe("deepseek");
    expect(selectBestProviderForStage("asset-production", textOnlyConfigured)?.providerId).toBe("deepseek");

    // Empty configured list returns null for every single stage
    for (const stage of DeepCreationStageIdSchema.options) {
      expect(selectBestProviderForStage(stage, [])).toBeNull();
    }
  });
});

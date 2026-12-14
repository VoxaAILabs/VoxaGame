import { expect, it } from "vitest";
import { firstPlayablePolicy, lightingGaps, requiresRealisticLighting } from "./creation-guidance.js";
import type { PlaytestEvidence } from "./playtest.js";

it("targets lighting contradictions in realistic 3D briefs without changing stylized or 2D projects", () => {
  for (const prompt of ["Build a photorealistic aviary", "展馆使用 PBR 材质和动态光影", "A pond with reflections"]) {
    expect(requiresRealisticLighting(prompt)).toBe(true);
    expect(firstPlayablePolicy("deep-aaa", true, prompt).presentation).toContain("lookSpec");
    expect(firstPlayablePolicy("deep-aaa", false, prompt).presentation).toBe("");
  }
  for (const prompt of ["unlit neon art", "像素风，非写实", "cartoon with reflections", "non-realistic landscape"]) {
    expect(requiresRealisticLighting(prompt)).toBe(false);
  }
  const audit = { probeDetected: true, viewportId: "desktop", unlitOpaqueWorldTriangleRatio: 0.8773,
    shadowMapEnabled: false, activeShadowLightCount: 0, environmentActive: false };
  const check = (overrides: object) => lightingGaps({ artifactDigestHex: "a".repeat(64),
    sceneAudit: { probeDetected: true, viewports: [{ ...audit, ...overrides }] } } as PlaytestEvidence);
  expect(check({})[0]).toContain("88%");
  expect(check({ unlitOpaqueWorldTriangleRatio: 0.12, activeLightCount: 2, environmentActive: true,
    roughnessLayers: 3, contactShadowObserved: true })).toEqual([]);
});

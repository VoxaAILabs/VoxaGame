import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { ExperienceProbeSchema, PlayDirectionSchema } from "./creative.js";
import { playDirectionGuidance } from "./play-direction.js";

// Full prompts on origin/main at af51e80a, including the surface-specific action.
it.each([
  ["unified", 875],
  ["legacy", 859],
  ["cloud", 929],
] as const)("keeps %s within the permanent first-turn budget", (surface, baseline) => {
  const prompt = playDirectionGuidance(surface);
  expect(playDirectionGuidance(surface, "cloud-compact-v3")).toHaveLength(baseline);
  expect(prompt.length).toBeLessThanOrEqual(baseline);
  expect(prompt).toContain("chosen: why act now and what trade-off remains");
  expect(prompt).toContain("keyFrame: first focus in normal play view (3s muted), visible shift on input");
  expect(prompt.match(/Patch \{/g)).toHaveLength(1);
});

it("keeps the existing direction and probe fields", () => {
  expect(Object.keys(PlayDirectionSchema.shape)).toEqual([
    "aim", "chosen", "over", "keep", "keyFrame", "implementation", "compare",
  ]);
  expect(Object.keys(ExperienceProbeSchema.shape)).toEqual([
    "action", "expected", "metric", "finalState", "concurrent", "settleMs", "desktop", "mobile", "mobile-landscape",
  ]);
});

it.each([
  ["cloud-compact-v1", "42571d250acf9fb9c349e2d27515cfb6e4f4ef1ad629255e65c14791821fa264"],
  ["cloud-compact-v2", "dc7d6457827e611cd47eca68eed3c84ec1be9b05ceec972647221a01eceec7ca"],
  ["cloud-compact-v3", "f7eca7b74ac5cdc1f9f8f4e626deb1cc3ce39ad02ba7a0c840ae84d97af2f4f0"],
] as const)("preserves the sealed %s creation prompt", (version, expected) => {
  expect(createHash("sha256").update(playDirectionGuidance("cloud", version)).digest("hex")).toBe(expected);
});

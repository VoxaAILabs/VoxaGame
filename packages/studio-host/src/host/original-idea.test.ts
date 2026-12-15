import { expect, it } from "vitest";
import { prepareFastOriginalIdea, prepareOriginalIdea } from "./original-idea.js";

it("honors creator dimensions and exclusions over suggested staging", () => {
  const originalPrompt = "不要 3D。使用 2D，禁止外部生成模型。";
  const prepared = prepareOriginalIdea({
    originalPrompt,
    enhancedPrompt: JSON.stringify({
      expandedPrompt: "Preserve the creator's controls.",
      direction: {
        title: "Example", dimension: "3d", gameplay: "other", playerAction: "press", outcome: "move",
        directorSpec: { openingShot: "Wide view", moduleContract: "Suggested layout" },
      },
    }),
  });
  expect(prepared).toMatchObject({
    engineId: "phaser-2d", originalPrompt,
    direction: { dimension: "2d", directorSpec: {
      openingShot: "Optional framing: Wide view", moduleContract: "Optional approach: Suggested layout",
    } },
  });
});

it("leaves inferred camera numbers and module identifiers in the optional plan", () => {
  const prompt = "  Create a 3D experience with clear feedback.\nUse all six requested elements.  ";
  const { plan, result } = prepareFastOriginalIdea({ prompt, engineId: "three-3d" });
  expect(result.originalPrompt).toBe(prompt);
  expect(result.enhancedPrompt.split(prompt)).toHaveLength(2);
  expect(result.enhancedPrompt).not.toMatch(/fov=|dist=|portraitPullback|Capability Packs|BehaviorModule/);
  expect(plan.threeCameraComposition.opening.fov).toBeGreaterThan(0);
  expect(plan.compactDirectorSpec.moduleContract).toMatch(/^Optional/);
});

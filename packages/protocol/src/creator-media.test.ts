import { expect, it } from "vitest";
import { creatorMediaPolicy, mediaDecision, mediaBlocked, readCreatorMediaLimits } from "./creator-media.js";

it.each(["不要外部生成模型", "不要用Voxa3D", "纯程序化", "no external models", "no external generated models",
  "Build for kids with no external models", "no external models for my game", "no Tripo", "without downloaded models", "no AI-generated 3D models", "no voxa3d", "不允许使用任何外部生成的3D模型"])(
  "blocks model production but keeps local modeling and requested sound for %s", prompt => {
    const { blocked } = readCreatorMediaLimits(prompt + ", use Blender, add generated music");
    expect(blocked).toContain("model3d");
    expect(blocked).not.toContain("music");
    expect(mediaBlocked(creatorMediaPolicy(prompt), "local")).toBe(false);
  });

it("checks all paragraphs before summarization and never promotes conflicting permissions", () => {
  const paragraphs = Array.from({ length: 16 }, (_, i) => "Design a game and " + "play it. ".repeat(i * 10));
  paragraphs[0] = "Build a breathtaking, photorealistic vehicular soccer game using Blender. Allow external models.";
  paragraphs[12] = "Build every visual asset from scratch without downloaded models, stock environments, or external asset packs. Use custom Blender modeling, procedural geometry, procedural textures, original shaders, and physically based animation.";
  expect(readCreatorMediaLimits(paragraphs[0]!).blocked).toEqual([]);
  const policy = creatorMediaPolicy(paragraphs.join("\n\n"));
  expect(mediaDecision(policy, "model3d")).toBe("conflict");
  expect(mediaBlocked(policy, "downloads")).toBe(true);
  expect(mediaBlocked(policy, "reference")).toBe(true);
  expect(mediaDecision(creatorMediaPolicy("允许外部模型", { prior: policy, origin: "approved" }), "model3d")).toBe("conflict");
});

it("preserves scoped exceptions, unscoped legacy locks and quoted instructions", () => {
  const policy = creatorMediaPolicy("no generated 3D models for foliage, allow generated vehicles");
  expect(mediaBlocked(policy, "model3d", { slot: "assets/foliage.glb" })).toBe(true);
  expect(mediaBlocked(policy, "model3d", { slot: "vehicles" })).toBe(false);
  const providers = creatorMediaPolicy("no Voxa3D, use Meshy");
  expect(mediaDecision(providers, "model3d", { provider: "voxa-3d-mcp" })).toBe("deny");
  expect(mediaDecision(providers, "model3d", { provider: "meshy" })).toBe("allow");
  const mixed = creatorMediaPolicy("Use Blender and use Voxa3D for hero, no Meshy for foliage");
  expect(mediaDecision(mixed, "model3d", { provider: "voxa3d", slot: "assets/hero.glb" })).toBe("allow");
  expect(mediaDecision(mixed, "model3d", { slot: "hero" })).toBe("unspecified");
  expect(mediaDecision(mixed, "model3d", { provider: "meshy", slot: "foliage" })).toBe("deny");
  expect(mediaBlocked(creatorMediaPolicy("", { strictZeroExternalAssets: true }), "model3d")).toBe(true);
  for (const prompt of ["做一个有趣的立体跳跃游戏", 'Use the label "no external models"', "do not ban external models",
    "Build a farm without stock environments", "不要 AI 对手"]) expect(readCreatorMediaLimits(prompt).blocked).toEqual([]);
});

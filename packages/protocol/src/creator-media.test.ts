import { describe, expect, it } from "vitest";
import {
  formatCreatorMediaLimits,
  readCreatorMediaLimits,
  resolveCreatorMediaLimits,
} from "./creator-media.js";

describe("creator-media — strict zero external 3D asset prohibition detection", () => {
  it.each([
    "不要外部生成模型，做一个3D赛车游戏",
    "请帮我做一款3D动作游戏，不要外部模型",
    "不使用外部模型，纯本地构建",
    "不使用外部3D模型",
    "不要外部素材",
    "零外部资产，用 Blender 建场馆",
    "纯程序化 3D 赛车",
    "纯手写几何实现所有战车和球场",
    "不要调用Voxa3D",
    "不要用Voxa3D，用本地工具建模",
    "不要用外部生模",
    "Build a 3D racing game with no external assets",
    "Create a 3D arena with no external models",
    "Build a 3D car soccer game with no external generated models",
    "No external 3d please",
    "Zero external assets allowed",
    "Zero external",
    "No third-party models in this project",
    "No cloud 3D generation",
    "No AI-generated 3D models",
    "Pure procedural 3D vehicular soccer",
    "Build this without external models",
    "Do not use Voxa3D for this game",
    "No Voxa3D, build in Blender",
    "No Meshy models",
  ])("detects explicit external 3D model prohibition for: %s", (prompt) => {
    const limits = readCreatorMediaLimits(prompt);
    expect(limits.strictZeroExternalAssets).toBe(true);
    expect(limits.blocked).toContain("model3d");
    // Prohibiting external models must NOT disable local Blender/environment authoring (proceduralArtOnly stays false)
    expect(limits.proceduralArtOnly).toBe(false);

    const formatted = formatCreatorMediaLimits([prompt]);
    expect(formatted).toContain("AI generation is prohibited for:");
    expect(formatted).toContain("run_blender_asset_job");
    expect(formatted).toContain("sandboxed-script");
    expect(formatted).toContain("compile_environment_asset");
    expect(formatted).not.toMatch(/generate_3d_model|Voxa3D|Meshy/i);
  });

  it("does NOT false-positive on normal 3D/Blender/WebGPU prompts like Rocket League", () => {
    const rocketLeaguePrompt =
      "Build a breathtaking, photorealistic AAA-quality 3D vehicular soccer game inspired by Rocket League, using Blender, Three.js, WebGPU, dynamic stadium floodlights, boost pads, and 60fps arcade physics.";
    const limits = readCreatorMediaLimits(rocketLeaguePrompt);
    expect(limits.strictZeroExternalAssets).toBe(false);
    expect(limits.blocked).toEqual([]);
    expect(limits.proceduralArtOnly).toBe(false);
    expect(formatCreatorMediaLimits([rocketLeaguePrompt])).toBe("");

    // Unrelated AI/image exclusions must not falsely prohibit 3D models
    expect(readCreatorMediaLimits("不要 AI 对手；允许用 AI 生图。").strictZeroExternalAssets).toBe(false);
    const imageOnly = readCreatorMediaLimits("不要生图，合法图库可用。");
    expect(imageOnly.blocked).toEqual(["image"]);
    expect(imageOnly.strictZeroExternalAssets).toBe(false);
  });

  it("honors structured designConstraints.strictZeroExternalAssets and lockedRules", () => {
    const fromFlag = resolveCreatorMediaLimits({
      prompts: ["Build a 3D vehicular soccer game"],
      designConstraints: { strictZeroExternalAssets: true },
    });
    expect(fromFlag.strictZeroExternalAssets).toBe(true);
    expect(fromFlag.blocked).toContain("model3d");

    const fromLockedRule = resolveCreatorMediaLimits({
      prompts: ["Polish the arena lighting"],
      designConstraints: {
        lockedRules: [{ statement: "不要外部生成模型，所有 3D 网格必须本地生成" }],
      },
    });
    expect(fromLockedRule.strictZeroExternalAssets).toBe(true);
    expect(fromLockedRule.blocked).toContain("model3d");
  });
});

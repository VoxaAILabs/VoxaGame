import { describe, expect, it } from "vitest";
import {
  CANONICAL_ARTICULATED_VEHICLE_CLAUSE,
  CANONICAL_ARTICULATED_VEHICLE_PRESERVE_WHEELS_CLAUSE,
  CANONICAL_HUMANOID_APOSE_CLAUSE,
  CANONICAL_HUMANOID_TPOSE_CLAUSE,
  composeModel3dPromptForProfile,
  computeModel3dPromptBudget,
  getModel3dUserPromptBudget,
  MAX_VOXA_PROMPT_CHARS,
  MODEL3D_HERO_POLYCOUNT,
  MODEL3D_INTENT_RULE_VERSION,
  MODEL3D_STANDARD_POLYCOUNT,
  resolve3dAssetIntent,
  Resolved3dAssetIntentSchema,
} from "./index.js";

describe("resolve3dAssetIntent · 6 mandatory GPT boundary matrices", () => {
  it("Case 1: preserves pose and stone pedestal for static decorative statues (50k default, 100k when closeup/finely sculpted)", () => {
    const statue = resolve3dAssetIntent({
      prompt: "机器人雕像，双臂抱胸，带石座",
    });
    expect(Resolved3dAssetIntentSchema.parse(statue)).toEqual(statue);
    expect(statue).toMatchObject({
      structure: "static",
      mappedCategory: "prop",
      assetProfile: "static",
      assetTier: "standard",
      targetPolycount: MODEL3D_STANDARD_POLYCOUNT,
      pose: "none",
      preserveBaseOrShape: true,
      wheelPolicy: "none",
      isManualOverride: false,
      needsUserNotice: false,
      ruleVersion: MODEL3D_INTENT_RULE_VERSION,
    });
    expect(statue.reasons.length).toBeGreaterThan(0);

    const heroStatue = resolve3dAssetIntent({
      prompt: "近景精雕机器人雕像，双臂抱胸，带石座，精细雕刻装甲纹路",
    });
    expect(heroStatue).toMatchObject({
      structure: "static",
      mappedCategory: "prop",
      assetProfile: "static",
      assetTier: "hero",
      targetPolycount: MODEL3D_HERO_POLYCOUNT,
      pose: "none",
      preserveBaseOrShape: true,
      wheelPolicy: "none",
      needsUserNotice: false,
    });
  });

  it("Case 2: keeps toy car keychains/charms static and preserves loop + integrated wheels", () => {
    for (const prompt of [
      "玩具车挂件",
      "racing car keychain",
      "精致跑车钥匙扣挂饰",
      "diecast racing car charm pendant",
    ]) {
      const intent = resolve3dAssetIntent({ prompt });
      expect(intent, prompt).toMatchObject({
        structure: "static",
        mappedCategory: "prop",
        assetProfile: "static",
        assetTier: "standard",
        targetPolycount: MODEL3D_STANDARD_POLYCOUNT,
        pose: "none",
        preserveBaseOrShape: true,
        wheelPolicy: "none",
        isManualOverride: false,
        needsUserNotice: false,
      });
    }
  });

  it("Case 3: preserves composite mounted figures without forcing the rider off into a T-pose", () => {
    for (const prompt of [
      "骑马的骑士",
      "knight riding a warhorse",
      "armored knight on horseback",
      "骑龙的魔法少女",
      "girl sitting on a stone bench",
    ]) {
      const intent = resolve3dAssetIntent({ prompt });
      expect(intent, prompt).toMatchObject({
        structure: "static",
        mappedCategory: "prop",
        assetProfile: "static",
        pose: "none",
        preserveBaseOrShape: true,
        wheelPolicy: "none",
        needsUserNotice: false,
      });
    }

    // Counter-check: dismounted knight with negated horse resolves to humanoid-tpose.
    const dismounted = resolve3dAssetIntent({ prompt: "无马的骑士" });
    expect(dismounted).toMatchObject({
      structure: "humanoid-tpose",
      mappedCategory: "character",
      assetProfile: "animated-humanoid",
      pose: "t-pose",
      preserveBaseOrShape: false,
      needsUserNotice: true,
    });
  });

  it("Case 4: keeps reference-image-only requests (empty or placeholder prompt, no slot) static with preserveBaseOrShape=true", () => {
    for (const prompt of [
      undefined,
      "",
      "   ",
      "根据参考图生成 3D 模型",
      "根据参考图生成3D模型",
      "Generate a clean game-ready 3D model matching the reference image",
      "Generate 3D model from reference image, no base, no pedestal, no stand, game-ready clean mid-poly PBR asset",
    ]) {
      const intent = resolve3dAssetIntent({
        prompt,
        hasReferenceImage: true,
      });
      expect(intent, String(prompt)).toMatchObject({
        structure: "static",
        mappedCategory: "prop",
        assetProfile: "static",
        assetTier: "standard",
        targetPolycount: MODEL3D_STANDARD_POLYCOUNT,
        pose: "none",
        preserveBaseOrShape: true,
        wheelPolicy: "none",
        isManualOverride: false,
        needsUserNotice: false,
      });
    }
  });

  it("Case 5: accurately parses mixed CN/EN negations between driverless player kart and vehicleless kart driver", () => {
    const kart = resolve3dAssetIntent({
      prompt: "no driver 的 player kart，车轮可转",
    });
    expect(kart).toMatchObject({
      structure: "articulated-wheels",
      mappedCategory: "vehicle",
      assetProfile: "articulated-vehicle",
      assetTier: "hero",
      targetPolycount: MODEL3D_HERO_POLYCOUNT,
      pose: "none",
      preserveBaseOrShape: false,
      wheelPolicy: "four_detached",
      isManualOverride: false,
      needsUserNotice: true,
    });

    const driver = resolve3dAssetIntent({
      prompt: "kart driver，无车",
    });
    expect(driver).toMatchObject({
      structure: "humanoid-tpose",
      mappedCategory: "character",
      assetProfile: "animated-humanoid",
      assetTier: "hero",
      targetPolycount: MODEL3D_HERO_POLYCOUNT,
      pose: "t-pose",
      preserveBaseOrShape: false,
      wheelPolicy: "none",
      isManualOverride: false,
      needsUserNotice: true,
    });

    // Additional mixed negation symmetry checks
    expect(resolve3dAssetIntent({ prompt: "无人驾驶的玩具卡丁车，空座舱" })).toMatchObject({
      structure: "articulated-wheels",
      wheelPolicy: "four_detached",
      assetTier: "hero",
      needsUserNotice: true,
    });
    expect(resolve3dAssetIntent({ prompt: "no car, chibi racing driver with striped helmet" })).toMatchObject({
      structure: "humanoid-tpose",
      pose: "t-pose",
      assetTier: "hero",
      needsUserNotice: true,
    });
    expect(resolve3dAssetIntent({ prompt: "open-cockpit sports car with visible driver's seat" })).toMatchObject({
      structure: "articulated-wheels",
      wheelPolicy: "four_detached",
    });
  });

  it("Case 6: never forces 4 wheels on spaceships/speedboats or 4-wheel templates on motorcycles/6-wheel vehicles", () => {
    for (const prompt of ["飞船", "快艇", "科幻星际飞船", "racing speedboat", "摩托艇", "水上摩托", "主战坦克"]) {
      const craft = resolve3dAssetIntent({ prompt });
      expect(craft, prompt).toMatchObject({
        structure: "static",
        mappedCategory: "prop",
        assetProfile: "static",
        pose: "none",
        wheelPolicy: "none",
        needsUserNotice: false,
      });
    }
    expect(resolve3dAssetIntent({ prompt: "飞船" }).assetTier).toBe("hero");
    expect(resolve3dAssetIntent({ prompt: "快艇" }).assetTier).toBe("hero");

    for (const prompt of [
      "摩托车",
      "六轮越野车",
      "cyberpunk motorcycle",
      "6x6 heavy off-road truck",
      "八轮装甲车",
      "电动三轮车",
    ]) {
      const nonFour = resolve3dAssetIntent({ prompt });
      expect(nonFour, prompt).toMatchObject({
        structure: "articulated-wheels",
        mappedCategory: "vehicle",
        assetProfile: "articulated-vehicle",
        pose: "none",
        preserveBaseOrShape: false,
        wheelPolicy: "preserve_wheel_count",
        needsUserNotice: true,
      });
    }
  });
});

describe("resolve3dAssetIntent · priority rules, overrides, tiers & modifier disambiguation", () => {
  it("Priority 1: parentCategory and mandatory slot constraints strictly inherit target structure over prompt text", () => {
    const inheritedProp = resolve3dAssetIntent({
      parentCategory: "prop",
      prompt: "chibi hero warrior knight",
    });
    expect(inheritedProp).toMatchObject({
      structure: "static",
      mappedCategory: "prop",
      assetProfile: "static",
      pose: "none",
      wheelPolicy: "none",
      isManualOverride: false,
      needsUserNotice: false,
    });

    const inheritedChar = resolve3dAssetIntent({
      parentCategory: "character",
      prompt: "机器人雕像，双臂抱胸，带石座",
    });
    expect(inheritedChar).toMatchObject({
      structure: "humanoid-tpose",
      mappedCategory: "character",
      assetProfile: "animated-humanoid",
      pose: "t-pose",
      isManualOverride: false,
      needsUserNotice: false,
    });

    const inheritedVehicle = resolve3dAssetIntent({
      parentCategory: "vehicle",
      prompt: "六轮越野车",
    });
    expect(inheritedVehicle).toMatchObject({
      structure: "articulated-wheels",
      mappedCategory: "vehicle",
      assetProfile: "articulated-vehicle",
      wheelPolicy: "preserve_wheel_count",
      isManualOverride: false,
      needsUserNotice: false,
    });

    const slotStatic = resolve3dAssetIntent({
      slotProfile: "static",
      prompt: "racing car with neon decals",
    });
    expect(slotStatic).toMatchObject({
      structure: "static",
      mappedCategory: "prop",
      assetProfile: "static",
      wheelPolicy: "none",
      needsUserNotice: false,
    });

    const slotRoleChar = resolve3dAssetIntent({
      slotRole: "player_character",
      prompt: "armored suit",
    });
    expect(slotRoleChar).toMatchObject({
      structure: "humanoid-tpose",
      assetProfile: "animated-humanoid",
      assetTier: "hero",
      targetPolycount: MODEL3D_HERO_POLYCOUNT,
      needsUserNotice: false,
    });
  });

  it("Priority 2: manualOverride overrides free-creation auto-inference and suppresses auto notice", () => {
    const preserve = resolve3dAssetIntent({
      prompt: "穿着铠甲的英雄战士",
      manualOverride: "preserve_shape",
    });
    expect(preserve).toMatchObject({
      structure: "static",
      mappedCategory: "prop",
      assetProfile: "static",
      pose: "none",
      preserveBaseOrShape: true,
      wheelPolicy: "none",
      isManualOverride: true,
      needsUserNotice: false,
    });

    const forcedTpose = resolve3dAssetIntent({
      prompt: "wooden stylized mannequin totem",
      manualOverride: "humanoid_tpose",
    });
    expect(forcedTpose).toMatchObject({
      structure: "humanoid-tpose",
      mappedCategory: "character",
      assetProfile: "animated-humanoid",
      pose: "t-pose",
      preserveBaseOrShape: false,
      isManualOverride: true,
      needsUserNotice: false,
    });

    const forcedWheels = resolve3dAssetIntent({
      prompt: "六轮科幻月球车",
      manualOverride: "articulated_wheels",
    });
    expect(forcedWheels).toMatchObject({
      structure: "articulated-wheels",
      mappedCategory: "vehicle",
      assetProfile: "articulated-vehicle",
      wheelPolicy: "preserve_wheel_count",
      isManualOverride: true,
      needsUserNotice: false,
    });
  });

  it("distinguishes 50k standard vs 100k hero tiers accurately and respects explicit tier/polycount", () => {
    expect(resolve3dAssetIntent({ prompt: "wooden crate" })).toMatchObject({
      assetTier: "standard",
      targetPolycount: 50_000,
    });
    expect(resolve3dAssetIntent({ prompt: "goblin enemy minion" })).toMatchObject({
      structure: "humanoid-tpose",
      assetTier: "standard",
      targetPolycount: 50_000,
    });
    expect(resolve3dAssetIntent({ prompt: "parked traffic sedan on street" })).toMatchObject({
      structure: "articulated-wheels",
      assetTier: "standard",
      targetPolycount: 50_000,
    });
    expect(resolve3dAssetIntent({ prompt: "wooden crate", explicitTier: "hero" })).toMatchObject({
      assetTier: "hero",
      targetPolycount: 100_000,
    });
    expect(resolve3dAssetIntent({ prompt: "player racing kart", explicitTier: "standard" })).toMatchObject({
      assetTier: "standard",
      targetPolycount: 50_000,
    });
    expect(resolve3dAssetIntent({ prompt: "wooden crate", explicitPolycount: 100_000 })).toMatchObject({
      assetTier: "hero",
      targetPolycount: 100_000,
    });
    expect(resolve3dAssetIntent({ prompt: "player racing kart", explicitPolycount: 50_000 })).toMatchObject({
      assetTier: "standard",
      targetPolycount: 50_000,
    });
  });

  it("does not misclassify hero/player/boss role modifiers on non-humanoid vehicles, crafts, or props as humanoid T-pose", () => {
    expect(resolve3dAssetIntent({ prompt: "主角飞船" })).toMatchObject({
      structure: "static",
      wheelPolicy: "none",
      assetTier: "hero",
    });
    expect(resolve3dAssetIntent({ prompt: "hero spaceship with ion thrusters" })).toMatchObject({
      structure: "static",
      wheelPolicy: "none",
      assetTier: "hero",
    });
    expect(resolve3dAssetIntent({ prompt: "主角跑车" })).toMatchObject({
      structure: "articulated-wheels",
      wheelPolicy: "four_detached",
      assetTier: "hero",
    });
    expect(resolve3dAssetIntent({ prompt: "hero sword with glowing runes" })).toMatchObject({
      structure: "static",
      pose: "none",
      assetTier: "hero",
    });
    expect(resolve3dAssetIntent({ prompt: "扫地机器人" })).toMatchObject({
      structure: "static",
      pose: "none",
      assetTier: "standard",
    });
  });

  it("Item 312: recognizes Chinese vehicle prompts including '优化这个车，让它达到3a游戏中的高品质' without false positives on non-vehicles", () => {
    const ownerPrompt = resolve3dAssetIntent({
      prompt: "优化这个车，让它达到3a游戏中的高品质",
    });
    expect(ownerPrompt).toMatchObject({
      structure: "articulated-wheels",
      mappedCategory: "vehicle",
      assetProfile: "articulated-vehicle",
      assetTier: "hero",
      targetPolycount: MODEL3D_HERO_POLYCOUNT,
      wheelPolicy: "four_detached",
    });

    for (const prompt of [
      "这辆车",
      "一辆车",
      "一台车",
      "改车",
      "新车",
      "车模",
      "战车",
      "飞车",
      "越野车",
      "卡车",
    ]) {
      expect(resolve3dAssetIntent({ prompt }), prompt).toMatchObject({
        structure: "articulated-wheels",
        mappedCategory: "vehicle",
        assetProfile: "articulated-vehicle",
        assetTier: "hero",
        targetPolycount: MODEL3D_HERO_POLYCOUNT,
      });
    }

    expect(resolve3dAssetIntent({ prompt: "摩托" })).toMatchObject({
      structure: "articulated-wheels",
      mappedCategory: "vehicle",
      assetTier: "hero",
      targetPolycount: MODEL3D_HERO_POLYCOUNT,
      wheelPolicy: "preserve_wheel_count",
    });

    // Tracked tanks keep static / wheelPolicy=none (no 4-wheel rig) while getting 100k hero budget.
    for (const prompt of ["主战坦克", "坦克"]) {
      expect(resolve3dAssetIntent({ prompt }), prompt).toMatchObject({
        structure: "static",
        mappedCategory: "prop",
        wheelPolicy: "none",
        assetTier: "hero",
        targetPolycount: MODEL3D_HERO_POLYCOUNT,
      });
    }

    // Counter-examples containing '车' must stay static prop (50k) rather than vehicle.
    for (const prompt of ["风车", "水车", "车库", "车站", "车道", "车棚", "停车牌", "推车道具"]) {
      expect(resolve3dAssetIntent({ prompt }), prompt).toMatchObject({
        structure: "static",
        mappedCategory: "prop",
        assetProfile: "static",
        wheelPolicy: "none",
      });
    }

    // Negated Chinese demonstrative vehicle phrase should not misclassify driver as vehicle.
    expect(resolve3dAssetIntent({ prompt: "不要这个车，只做赛车手" })).toMatchObject({
      structure: "humanoid-tpose",
      mappedCategory: "character",
      wheelPolicy: "none",
    });
  });
});

describe("protocol single-source prompt composition & dynamic net character budget", () => {
  it("deduplicates redundant short frontend T-pose clauses so canonical T-pose is synthesized exactly once", () => {
    const composed = composeModel3dPromptForProfile({
      prompt: "红白条纹赛车手, natural upright T-pose facing forward",
      mode: "text-to-3d",
      assetProfile: "animated-humanoid",
    });
    expect(composed.poseClauseApplied).toBe(true);
    expect(composed.prompt).toContain(CANONICAL_HUMANOID_TPOSE_CLAUSE);
    expect(composed.prompt.toLowerCase()).not.toContain("natural upright t-pose");
    expect(composed.prompt.match(/t-pose/gi)?.length).toBe(1);

    const recomposed = composeModel3dPromptForProfile({
      prompt: composed.prompt,
      mode: "text-to-3d",
      assetProfile: "animated-humanoid",
    });
    expect(recomposed.prompt).toBe(composed.prompt);
  });

  it("never injects conflicting T-pose, four-wheel, or no-base clauses when preserveBaseOrShape=true or wheelPolicy=preserve_wheel_count", () => {
    const statueIntent = resolve3dAssetIntent({ prompt: "机器人雕像，双臂抱胸，带石座" });
    const statueComposed = composeModel3dPromptForProfile({
      prompt: "机器人雕像，双臂抱胸，带石座",
      mode: "text-to-3d",
      assetProfile: "animated-humanoid",
      preserveBaseOrShape: true,
      optionalStylePadding: "no base, no pedestal, no stand",
    });
    expect(statueComposed.poseClauseApplied).toBe(false);
    expect(statueComposed.vehicleClauseApplied).toBe(false);
    expect(statueComposed.prompt).toBe("机器人雕像，双臂抱胸，带石座");
    expect(statueComposed.prompt).not.toMatch(/t-pose|no base|no pedestal|four complete wheels/i);

    const sixWheelerIntent = resolve3dAssetIntent({ prompt: "六轮越野车" });
    const sixWheelerComposed = composeModel3dPromptForProfile({
      prompt: "六轮越野车",
      mode: "text-to-3d",
      includeVehicleClause: true,
      intent: sixWheelerIntent,
    });
    expect(sixWheelerComposed.vehicleClauseApplied).toBe(true);
    expect(sixWheelerComposed.wheelPolicy).toBe("preserve_wheel_count");
    expect(sixWheelerComposed.prompt).not.toContain(CANONICAL_ARTICULATED_VEHICLE_CLAUSE);
    expect(sixWheelerComposed.prompt).not.toMatch(/four\s+complete\s+wheels/i);
    expect(sixWheelerComposed.prompt).toContain(CANONICAL_ARTICULATED_VEHICLE_PRESERVE_WHEELS_CLAUSE);

    const shipIntent = resolve3dAssetIntent({ prompt: "科幻飞船" });
    const shipComposed = composeModel3dPromptForProfile({
      prompt: "科幻飞船",
      mode: "text-to-3d",
      includeVehicleClause: true,
      intent: shipIntent,
    });
    expect(shipComposed.vehicleClauseApplied).toBe(false);
    expect(shipComposed.prompt).toBe("科幻飞船");

    expect(statueIntent.preserveBaseOrShape).toBe(true);
  });

  it("accurately recalculates net character budgets across dynamic intent switches without silently truncating user text", () => {
    const longUserText = "精致风格化角色外观描述与装备细节".repeat(115); // 1840 chars (> humanoid budget, < 2000)
    expect(longUserText.length).toBe(1840);

    const staticBudget = computeModel3dPromptBudget({
      prompt: longUserText,
      intent: resolve3dAssetIntent({ prompt: "机器人雕像，双臂抱胸，带石座" }),
    });
    expect(staticBudget.appliedClauseKind).toBe("none");
    expect(staticBudget.reservedClauseChars).toBe(0);
    expect(staticBudget.userPromptBudget).toBe(MAX_VOXA_PROMPT_CHARS);
    expect(staticBudget.exceedsBudget).toBe(false);
    expect(staticBudget.remainingChars).toBe(MAX_VOXA_PROMPT_CHARS - 1840);

    const humanoidBudget = computeModel3dPromptBudget({
      prompt: longUserText,
      intent: resolve3dAssetIntent({ prompt: "kart driver，无车" }),
    });
    expect(humanoidBudget.appliedClauseKind).toBe("humanoid-tpose");
    expect(humanoidBudget.reservedClauseChars).toBe(CANONICAL_HUMANOID_TPOSE_CLAUSE.length + 1);
    expect(humanoidBudget.userPromptBudget).toBe(MAX_VOXA_PROMPT_CHARS - CANONICAL_HUMANOID_TPOSE_CLAUSE.length - 1);
    expect(humanoidBudget.exceedsBudget).toBe(true);
    expect(humanoidBudget.overBudgetBy).toBe(1840 - humanoidBudget.userPromptBudget);

    const fourWheelBudget = computeModel3dPromptBudget({
      prompt: "player kart",
      intent: resolve3dAssetIntent({ prompt: "no driver 的 player kart，车轮可转" }),
    });
    expect(fourWheelBudget.appliedClauseKind).toBe("vehicle-four-wheels");
    expect(fourWheelBudget.userPromptBudget).toBe(
      MAX_VOXA_PROMPT_CHARS - CANONICAL_ARTICULATED_VEHICLE_CLAUSE.length - 1,
    );

    const sixWheelBudget = computeModel3dPromptBudget({
      prompt: "六轮越野车",
      intent: resolve3dAssetIntent({ prompt: "六轮越野车" }),
    });
    expect(sixWheelBudget.appliedClauseKind).toBe("vehicle-preserve-wheels");
    expect(sixWheelBudget.userPromptBudget).toBe(
      MAX_VOXA_PROMPT_CHARS - CANONICAL_ARTICULATED_VEHICLE_PRESERVE_WHEELS_CLAUSE.length - 1,
    );

    // Backward-compatible getModel3dUserPromptBudget stays aligned with computeModel3dPromptBudget
    expect(
      getModel3dUserPromptBudget({
        assetProfile: "animated-humanoid",
        posePreset: "a-pose",
      }),
    ).toBe(MAX_VOXA_PROMPT_CHARS - CANONICAL_HUMANOID_APOSE_CLAUSE.length - 1);
    expect(
      getModel3dUserPromptBudget({
        assetProfile: "articulated-vehicle",
        includeVehicleClause: true,
        preserveBaseOrShape: true,
      }),
    ).toBe(MAX_VOXA_PROMPT_CHARS);
  });
});

import { describe, expect, it } from "vitest";
import { findStudioTemplate } from "@pressmake/protocol";
import { resolveDisplayedProjectName } from "./template-catalog.js";
import { TEMPLATE_TUNING_SPEC_LABELS, localizeTuningSpecLabel } from "./tuning.js";
import { FIRST_FEATURE, HOME_FEATURES } from "./welcome-remix.js";

describe("Home showcase", () => {
  it("keeps one film separate from four local games and pairs their names with their covers", () => {
    expect(FIRST_FEATURE.game).toEqual({ skeletonId: "citrus-circuit", engineId: "three-3d" });
    expect(HOME_FEATURES.map(item => item.art)).toEqual([
      "circuit", "unbound-nightline", "basalt", "pixel-dash", "reedlight-post",
    ]);
    expect(HOME_FEATURES.filter(item => !item.game).map(item => item.movie)).toEqual(["cove"]);
    for (const item of HOME_FEATURES) {
      expect(item["en-US"].join(" ")).not.toMatch(/[一-龥]/);
      expect(item["zh-CN"].every(text => /[一-龥]/.test(text))).toBe(true);
      if (item.game) {
        expect(findStudioTemplate(item.game.skeletonId)).toMatchObject({
          engineId: item.game.engineId, name: item["en-US"][0], nameZh: item["zh-CN"][0],
          ...(item.poster && { coverImage: item.poster }),
        });
      }
    }
  });

  it("localizes default template project names in topbar/cards while strictly preserving custom names and translating all 10 templates' tuning labels", () => {
    expect(resolveDisplayedProjectName({ name: "Operation Breakwater", skeletonId: "breakwater-ops" }, "zh-CN")).toBe("断潮行动");
    expect(resolveDisplayedProjectName({ name: "断潮行动", skeletonId: "breakwater-ops" }, "en-US")).toBe("Operation Breakwater");
    expect(resolveDisplayedProjectName({ name: "Open-World Racing", skeletonId: "open-world-racing" }, "zh-CN")).toBe("开放世界赛车");
    expect(resolveDisplayedProjectName({ name: "开放世界赛车", skeletonId: "open-world-racing" }, "en-US")).toBe("Open-World Racing");
    expect(resolveDisplayedProjectName({ name: "Brasswind Skyport", skeletonId: "brasswind-skyport" }, "zh-CN")).toBe("铜风浮港");
    expect(resolveDisplayedProjectName({ name: "铜风浮港", skeletonId: "brasswind-skyport" }, "en-US")).toBe("Brasswind Skyport");
    expect(resolveDisplayedProjectName({ name: "Atelier Chronometer", skeletonId: "atelier-chronometer" }, "zh-CN")).toBe("星晷工坊");
    expect(resolveDisplayedProjectName({ name: "星晷工坊", skeletonId: "atelier-chronometer" }, "en-US")).toBe("Atelier Chronometer");
    expect(resolveDisplayedProjectName({ name: "Aegis of Glory", skeletonId: "runespire-vale" }, "zh-CN")).toBe("圣符峡谷");
    expect(resolveDisplayedProjectName({ name: "Runespire Vale", skeletonId: "runespire-vale" }, "zh-CN")).toBe("圣符峡谷");
    expect(resolveDisplayedProjectName({ name: "Runespire Vale", skeletonId: "runespire-vale" }, "en-US")).toBe("Aegis of Glory");
    expect(resolveDisplayedProjectName({ name: "圣符峡谷", skeletonId: "runespire-vale" }, "en-US")).toBe("Aegis of Glory");
    expect(resolveDisplayedProjectName({ name: "Alpine Drift", skeletonId: "alpine-drift" }, "zh-CN")).toBe("极雪御行");
    expect(resolveDisplayedProjectName({ name: "极雪御行", skeletonId: "alpine-drift" }, "en-US")).toBe("Alpine Drift");
    expect(resolveDisplayedProjectName({ name: "霓虹雨夜", skeletonId: "unbound-nightline" }, "zh-CN")).toBe("午夜赛线");
    expect(resolveDisplayedProjectName({ name: "午夜赛线", skeletonId: "unbound-nightline" }, "en-US")).toBe("Unbound Nightline");
    expect(resolveDisplayedProjectName({ name: "My Custom Ski Run", skeletonId: "alpine-drift" }, "zh-CN")).toBe("My Custom Ski Run");
    expect(resolveDisplayedProjectName({ name: "我的极雪二创", skeletonId: "alpine-drift" }, "en-US")).toBe("我的极雪二创");

    for (const [key, pair] of Object.entries(TEMPLATE_TUNING_SPEC_LABELS)) {
      const enLabel = localizeTuningSpecLabel({ key, label: pair.zh }, "en-US");
      expect(enLabel).toBe(pair.en);
      expect(enLabel).not.toMatch(/[\u4e00-\u9fff]/);
      const zhLabel = localizeTuningSpecLabel({ key, label: pair.en }, "zh-CN");
      expect(zhLabel).toBe(pair.zh);
      expect(zhLabel).toMatch(/[\u4e00-\u9fff]/);
    }
  });
});

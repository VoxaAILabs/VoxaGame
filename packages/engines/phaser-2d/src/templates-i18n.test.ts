import { afterEach, describe, expect, it, vi } from "vitest";
import {
  detectGameLocale as detectPixelDashLocale,
  getPixelDashCopy,
  subscribeLocaleChanges as subscribePixelDashLocale,
} from "../templates/pixel-dash/src/game/i18n.js";
import {
  detectGameLocale as detectGateRushLocale,
  getGameCopy as getGateRushCopy,
  subscribeLocaleChanges as subscribeGateRushLocale,
} from "../templates/gate-rush/src/game/i18n.js";
import { formatGateDisplay } from "../templates/gate-rush/src/game/sim.js";

function stubBrowserEnv(opts: {
  search?: string;
  globalLocale?: unknown;
  navigatorLanguage?: string;
}): EventTarget {
  const target = new EventTarget();
  const win = Object.assign(target, {
    location: { search: opts.search ?? "" },
    __PRESSMAKE_LOCALE__: opts.globalLocale,
  });
  vi.stubGlobal("window", win);
  vi.stubGlobal("navigator", { language: opts.navigatorLanguage ?? "en-US" });
  return target;
}

describe("2D Flagship Templates unified runtime locale contract (pixel-dash & gate-rush)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("enforces exact locale priority order: ?lang= > window.__PRESSMAKE_LOCALE__ > navigator.language", () => {
    for (const detect of [detectPixelDashLocale, detectGateRushLocale]) {
      stubBrowserEnv({ search: "?lang=en", globalLocale: "zh-CN", navigatorLanguage: "zh-CN" });
      expect(detect()).toBe("en");

      stubBrowserEnv({ search: "?lang=zh-CN", globalLocale: "en", navigatorLanguage: "en-US" });
      expect(detect()).toBe("zh-CN");

      stubBrowserEnv({ search: "?lang=fr", globalLocale: "zh-CN", navigatorLanguage: "zh-CN" });
      expect(detect()).toBe("en");

      stubBrowserEnv({ search: "", globalLocale: "zh-TW", navigatorLanguage: "en-US" });
      expect(detect()).toBe("zh-CN");

      stubBrowserEnv({ search: "", globalLocale: "en-US", navigatorLanguage: "zh-CN" });
      expect(detect()).toBe("en");

      stubBrowserEnv({ search: "", globalLocale: undefined, navigatorLanguage: "zh-Hans-CN" });
      expect(detect()).toBe("zh-CN");

      stubBrowserEnv({ search: "", globalLocale: undefined, navigatorLanguage: "en-US" });
      expect(detect()).toBe("en");
    }
  });

  it("listens for live pressmake:set-locale postMessage events without error", () => {
    for (const subscribe of [subscribePixelDashLocale, subscribeGateRushLocale]) {
      const target = stubBrowserEnv({ search: "?lang=zh-CN" });
      const received: string[] = [];
      const unsubscribe = subscribe((next) => received.push(next));

      target.dispatchEvent(
        Object.assign(new Event("message"), {
          data: { type: "pressmake:set-locale", locale: "en" },
        }),
      );
      target.dispatchEvent(
        Object.assign(new Event("message"), {
          data: { type: "pressmake:set-locale", locale: "zh-CN" },
        }),
      );
      target.dispatchEvent(
        Object.assign(new Event("message"), {
          data: { type: "unrelated:message", locale: "en" },
        }),
      );

      expect(received).toEqual(["en", "zh-CN"]);
      unsubscribe();
    }
  });

  it("provides pure Chinese in zh-CN and pure English (zero CJK) in en for Pixel Dash and Gatefront Legion", () => {
    const pdZh = getPixelDashCopy("zh-CN");
    const pdEn = getPixelDashCopy("en");
    expect(pdZh.menuTitle).toBe("像素跃迁");
    expect(pdZh.dashLabel).toBe("冲刺");
    expect(pdZh.comboText(3)).toBe("×3 连击");
    expect(pdZh.menuEyebrow).not.toMatch(/PIXEL DASH|NEON ROOFTOP/i);
    expect(pdZh.clearedEyebrow).not.toMatch(/PORTAL BREACHED|SPEEDRUN/i);

    const pdEnStrings = [
      pdEn.docTitle,
      pdEn.menuEyebrow,
      pdEn.menuTitle,
      pdEn.menuLead,
      pdEn.startCta,
      pdEn.hintMove,
      pdEn.hintJump,
      pdEn.hintDash,
      pdEn.hintRestart,
      pdEn.dashLabel,
      pdEn.comboText(4),
      pdEn.upgradeEyebrow,
      pdEn.upgradeTitle,
      pdEn.clearedEyebrow,
      pdEn.clearedTitle,
      pdEn.clearedStats(1200, "S"),
      pdEn.failedEyebrow,
      pdEn.failedTitle,
      pdEn.failedStats(400, 3, 18),
      pdEn.restartCta,
      pdEn.touchHint,
      pdEn.toastCrystal,
      pdEn.toastCheckpoint,
      ...Object.values(pdEn.upgrades).flatMap((u) => [u.title, u.desc]),
      ...Object.values(pdEn.objectLabels),
    ];
    for (const s of pdEnStrings) {
      expect(s).not.toMatch(/[\u4e00-\u9fff]/);
    }

    const grZh = getGateRushCopy("zh-CN");
    const grEn = getGateRushCopy("en");
    expect(grZh.gameTitle).toBe("星门战团");
    expect(grZh.eyebrow).not.toMatch(/GATEFRONT|SKYBRIDGE/i);
    expect(grZh.stageBanner(1, 3, "云海前哨")).toBe("第 1/3 关 · 云海前哨");
    expect(grZh.scoreLabel(1250)).toBe("1,250 分");
    expect(grZh.weaponLabel(0, "脉冲步枪")).toBe("1阶 · 脉冲步枪");
    expect(grZh.victoryEyebrow).not.toMatch(/CITADEL|CAMPAIGN/i);
    expect(grZh.defeatEyebrow).not.toMatch(/LEGION FALLEN/i);
    expect(grZh.calloutLabel("boss_defeat", "objective_hit")).toBe("巨神击破!!");

    const grEnStrings = [
      grEn.docTitle,
      grEn.eyebrow,
      grEn.gameTitle,
      grEn.gameLead,
      grEn.deployCta,
      grEn.controlsHintDesktop,
      grEn.controlsHintMobile,
      grEn.dragHintMobile,
      grEn.dragHintDesktop,
      grEn.skillVolley,
      grEn.skillOrbital,
      grEn.skillAegis,
      grEn.upgradeTitle,
      grEn.upgradeSubtitle,
      grEn.upgradeHint,
      grEn.stageBanner(1, 3, "Cloudsea Outpost"),
      grEn.scoreLabel(1250),
      grEn.weaponLabel(0, "Pulse Rifle"),
      grEn.victoryEyebrow,
      grEn.victoryTitle,
      grEn.defeatEyebrow,
      grEn.defeatTitle,
      grEn.victorySummary("Hyper Beam", 4, 6, 3),
      grEn.defeatSummary,
      grEn.retryStageCta,
      grEn.restartCampaignCta,
    ];
    for (const s of grEnStrings) {
      expect(s).not.toMatch(/[\u4e00-\u9fff]/);
    }

    const weaponGate = { op: "+" as const, val: 1, category: "weapon" as const, locked: false, lockHp: 0 };
    expect(formatGateDisplay(weaponGate, "zh-CN")).toBe("武器进化");
    expect(formatGateDisplay(weaponGate, "en")).toBe("EVOLVE");
    expect(formatGateDisplay({ ...weaponGate, val: 2 }, "en")).toBe("EVOLVE +2");
  });
});

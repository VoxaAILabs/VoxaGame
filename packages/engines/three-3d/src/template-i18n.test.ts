import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  getReedlightCopy,
  normalizeLocale as normalizeReedlightLocale,
} from "../templates/reedlight-post/src/game/locale.js";
import {
  getAlpineCopy,
  normalizeLocale as normalizeAlpineLocale,
} from "../templates/alpine-drift/src/game/locale.js";
import {
  getWarehouseCopy,
  normalizeLocale as normalizeWarehouseLocale,
} from "../templates/toy-warehouse-night-race/src/locale.js";
import {
  getNightlineCopy,
  normalizeLocale as normalizeNightlineLocale,
} from "../templates/unbound-nightline/src/locale.js";
import {
  getUiStrings as getRunespireCopy,
  normalizeLocale as normalizeRunespireLocale,
} from "../templates/runespire-vale/src/i18n.js";
import {
  getStrings as getBrasswindCopy,
  normalizeLocale as normalizeBrasswindLocale,
} from "../templates/brasswind-skyport/src/locale.js";
import {
  getStrings as getAtelierCopy,
  normalizeLocale as normalizeAtelierLocale,
} from "../templates/atelier-chronometer/src/locale.js";
import {
  getStrings as getBreakwaterCopy,
  normalizeLocale as normalizeBreakwaterLocale,
} from "../templates/breakwater-ops/src/locale.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const templatesRoot = path.resolve(__dirname, "../templates");
const CJK_RE = /[\u4e00-\u9fff]/;

function collectStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out);
  } else if (value && typeof value === "object") {
    for (const entry of Object.values(value)) collectStrings(entry, out);
  }
  return out;
}

describe("3D flagship templates — unified bilingual runtime locale contract", () => {
  it("normalizes locale values consistently across all 8 flagship templates", () => {
    const normalizers = [
      normalizeReedlightLocale,
      normalizeAlpineLocale,
      normalizeWarehouseLocale,
      normalizeNightlineLocale,
      normalizeRunespireLocale,
      normalizeBrasswindLocale,
      normalizeAtelierLocale,
      normalizeBreakwaterLocale,
    ];
    for (const normalize of normalizers) {
      expect(normalize("zh")).toBe("zh-CN");
      expect(normalize("zh-CN")).toBe("zh-CN");
      expect(normalize("ZH-TW")).toBe("zh-CN");
      expect(normalize("  zh-Hans ")).toBe("zh-CN");
      expect(normalize("en")).toBe("en");
      expect(normalize("en-US")).toBe("en");
      expect(normalize("ja-JP")).toBe("en");
      expect(normalize("")).toBeNull();
      expect(normalize("   ")).toBeNull();
      expect(normalize(null)).toBeNull();
      expect(normalize(undefined)).toBeNull();
    }
  });

  it("ensures zero stray CJK characters in English copy and natural Chinese titles in zh-CN copy", () => {
    const enCopies = [
      { id: "reedlight-post", copy: getReedlightCopy("en"), expectedTitle: "Reedlight Post" },
      { id: "alpine-drift", copy: getAlpineCopy("en"), expectedTitle: "Alpine Drift" },
      { id: "toy-warehouse-night-race", copy: getWarehouseCopy("en"), expectedTitle: "Toy Warehouse Night Race" },
      { id: "unbound-nightline", copy: getNightlineCopy("en"), expectedTitle: "Unbound Nightline" },
      { id: "runespire-vale", copy: { ...getRunespireCopy("en"), docTitle: getRunespireCopy("en").meta.docTitle }, expectedTitle: "Runespire Vale" },
      { id: "brasswind-skyport", copy: getBrasswindCopy("en"), expectedTitle: "Brasswind Skyport" },
      {
        id: "atelier-chronometer",
        // `langToggleLabel` intentionally displays "中文" as the switch-to-Chinese control button in en mode
        copy: { ...getAtelierCopy("en"), langToggleLabel: "ZH" },
        expectedTitle: "Atelier Chronometer",
      },
      { id: "breakwater-ops", copy: getBreakwaterCopy("en"), expectedTitle: "Operation Breakwater" },
    ];
    for (const { id, copy, expectedTitle } of enCopies) {
      expect(copy.docTitle, id).toBe(expectedTitle);
      const strings = collectStrings(copy);
      const strayCjk = strings.filter((s) => CJK_RE.test(s));
      expect(strayCjk, `${id} English copy has stray CJK`).toEqual([]);
    }

    expect(getReedlightCopy("zh-CN").docTitle).toBe("苇灯邮航");
    expect(getAlpineCopy("zh-CN").docTitle).toBe("极雪御行");
    expect(getWarehouseCopy("zh-CN").docTitle).toBe("玩具仓库夜赛");
    expect(getNightlineCopy("zh-CN").docTitle).toBe("午夜赛线");
    expect(getRunespireCopy("zh-CN").meta.docTitle).toBe("圣符峡谷");
    expect(getBrasswindCopy("zh-CN").docTitle).toBe("铜风浮港");
    expect(getBrasswindCopy("zh-CN").camTight).toBe("跟拍");
    expect(getAtelierCopy("zh-CN").docTitle).toBe("星晷工坊");
    expect(getAtelierCopy("en").langToggleLabel).toBe("中文");
    expect(getAtelierCopy("en").trialLockedSub).toContain("128-tine steel comb");
    expect(getBreakwaterCopy("zh-CN").docTitle).toBe("断潮行动");
    expect(getBreakwaterCopy("zh-CN").startBtn).toContain("开始行动");

    const rsEn = getRunespireCopy("en");
    for (const str of [
      rsEn.hud.respawnIn(12),
      rsEn.hud.recallChanneling("4.5"),
      rsEn.shop.purchasedToast("Sunblade"),
      rsEn.shop.soldToast("Sunblade", 650),
      rsEn.announcements.firstBlood("Elara", "Bastian"),
      rsEn.announcements.towerDestroyed("Order Spire"),
      rsEn.announcements.bossSlain("Order Spire"),
    ]) {
      expect(str).not.toMatch(CJK_RE);
    }

    // Verify dynamic formatters have zero CJK in English
    const rlEn = getReedlightCopy("en");
    for (const str of [
      rlEn.countText(3, 8),
      rlEn.rescueLabel("Chestnut"),
      rlEn.clearedTitle(8),
      rlEn.clearedDesc("1:23.4"),
      rlEn.toastBoarded("Mochi"),
      rlEn.toastRescued("Mochi"),
    ]) {
      expect(str).not.toMatch(CJK_RE);
    }

    const whEn = getWarehouseCopy("en");
    for (const str of [
      whEn.rankOrdinal(1).badgeText,
      whEn.lapClock("00:25.10"),
      whEn.activeNitro("1.8"),
      whEn.activeShield("4.2"),
      whEn.nitroSlots(2),
      whEn.releaseDriftHint(3),
      whEn.finalLapBanner(2, "00:24.10", true).title,
      whEn.finalLapBanner(2, "00:24.10", true).sub,
      whEn.nextLapBanner(2, 3, 1, "00:26.00", false).title,
      whEn.itemReadyToast("Nitro Canister"),
      whEn.pulseHitTitle("Mint", false),
      whEn.resultTitle(1),
      whEn.recordFirst(),
      whEn.recordNewBest("0.85"),
      whEn.recordHistory("01:12.40"),
      whEn.lapSplit(1, "00:24.00"),
    ]) {
      expect(str).not.toMatch(CJK_RE);
    }

    const nlZh = getNightlineCopy("zh-CN");
    expect(nlZh.localizeBanner("TRACK RECOVERY")).toBe("赛道复位");
    expect(nlZh.localizeBanner("DRIFT BOOST // +35% NITRO")).toBe("漂移小喷 // +35% 氮气");
    expect(nlZh.localizeBanner("FINAL LAP // LAP 2/2")).toBe("最后一圈 // 第 2/2 圈");
    expect(nlZh.localizeBanner("SECTOR 01 // APEX BAY")).toBe("第 1 赛段 // 弯心海湾");
    expect(nlZh.gantryTitle).toBe("午夜赛线");
    expect(nlZh.gantrySubtitle(2)).toBe("起点  •  终点  •  2 圈");

    const bwEn = getBrasswindCopy("en");
    for (const str of [
      bwEn.relayBadgeText("bike", "bike"),
      bwEn.relayBadgeText("skiff", "train"),
      bwEn.bannerBellCheer(3),
      bwEn.bannerRelayGrandSlam(2, 1200),
      bwEn.bannerTrainCruiseOn,
      bwEn.bannerTrainCruiseOff,
      bwEn.bannerTrainDelivery("Sun-Arch Viaduct", 650),
      bwEn.bannerScenicVista("Astrolabe Terrace", 450),
      bwEn.waypointText("Drydock Wharf", 84),
      bwEn.resultsSummary(2400, 5, 4),
    ]) {
      expect(str).not.toMatch(CJK_RE);
    }

    const acEn = getAtelierCopy("en");
    for (const str of [
      acEn.trialProgress(2, 4),
      acEn.trialLockedTitle("II"),
      acEn.toastClutch("tempo", "3:2 Fifth"),
      acEn.toastClutch("harmony", "3:2 Syncopated"),
      acEn.toastClutch("tourbillon", "Retrograde CCW"),
      acEn.toastMicrometer("Trim 0 Zero"),
      acEn.toastDrumPin(3, true),
      acEn.toastDrumPin(3, false),
      acEn.toastMelody("Baroque Fugue"),
      acEn.toastResonanceUnlocked("IV"),
    ]) {
      expect(str).not.toMatch(CJK_RE);
    }

    const bwOpsEn = getBreakwaterCopy("en");
    for (const str of [
      bwOpsEn.hostilesRemaining(3),
      bwOpsEn.dialogStageTag(4),
      bwOpsEn.dialogStats(bwOpsEn.clearedLead, 9, 62),
      bwOpsEn.retryBtn("paused"),
      bwOpsEn.retryBtn("cleared"),
      bwOpsEn.retryBtn("checkpoint"),
      bwOpsEn.retryBtn("failed"),
      bwOpsEn.outcomeSummary(9),
    ]) {
      expect(str).not.toMatch(CJK_RE);
    }
  });

  it("wires pressmake:set-locale live postMessage listener in all 8 templates (including alpine-drift play.js)", async () => {
    const files = [
      "reedlight-post/src/game/locale.ts",
      "alpine-drift/src/game/locale.ts",
      "alpine-drift/assets/fb/play.js",
      "toy-warehouse-night-race/src/locale.ts",
      "unbound-nightline/src/locale.ts",
      "runespire-vale/src/i18n.ts",
      "brasswind-skyport/src/locale.ts",
      "atelier-chronometer/src/locale.ts",
      "breakwater-ops/src/locale.ts",
    ];
    for (const rel of files) {
      const content = await readFile(path.join(templatesRoot, rel), "utf8");
      expect(content, rel).toContain("pressmake:set-locale");
      expect(content, rel).toContain("__PRESSMAKE_LOCALE__");
    }
  });
});

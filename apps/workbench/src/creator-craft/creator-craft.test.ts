import { readFile } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import { setActiveWorkbenchLocale } from "../i18n/runtime-locale.js";
import { readWorkbenchTheme, rememberManualTheme } from "../state.js";
import { progressMatchesRevisionArtifact, traceMetrics } from "./turn-history.js";
import {
  computeStageMorePopoverLayout,
  createCraftEmptyStreamIntro,
  createCraftVerifyIcon,
  resolveStageHudDensity,
  resolveTimelineToneClass,
  STAGE_HUD_COMPACT_BREAKPOINT_PX,
  type CraftDomDocument,
} from "./index.js";

class FakeDomNode {
  readonly tagName: string;
  readonly namespaceURI: string | null;
  className = "";
  textContent: string | null = "";
  readonly attributes = new Map<string, string>();
  readonly children: FakeDomNode[] = [];

  constructor(tagName: string, namespaceURI: string | null = null) {
    this.tagName = tagName;
    this.namespaceURI = namespaceURI;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  appendChild<T extends FakeDomNode>(child: T): T {
    this.children.push(child);
    return child;
  }
}

function createFakeDoc(): CraftDomDocument {
  return {
    createElement(tagName: string) {
      return new FakeDomNode(tagName) as unknown as HTMLElement;
    },
    createElementNS(ns: string, qualifiedName: string) {
      return new FakeDomNode(qualifiedName, ns) as unknown as Element;
    },
  };
}

describe("Wave 1B creator-craft pure-DOM helpers & stylesheet contract", () => {
  it("defaults to dark even on a light system and only persists an explicit selection", () => {
    const values = new Map<string, string>();
    const getItem = vi.fn((key: string) => values.get(key) ?? null);
    const setItem = vi.fn((key: string, value: string) => values.set(key, value));
    vi.stubGlobal("window", { localStorage: { getItem, setItem }, matchMedia: () => ({ matches: true }) });
    try {
      expect(readWorkbenchTheme()).toBe("dark");
      values.set("pressmake.theme", "system");
      expect(readWorkbenchTheme()).toBe("dark");
      expect(setItem).not.toHaveBeenCalled();
      rememberManualTheme("light");
      expect(readWorkbenchTheme()).toBe("light");
      rememberManualTheme("dark");
      expect(readWorkbenchTheme()).toBe("dark");
      getItem.mockImplementation(() => { throw new Error("unavailable"); });
      expect(readWorkbenchTheme()).toBe("dark");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("formats live and settled usage without inventing a zero or pluralizing a single step", () => {
    try {
      setActiveWorkbenchLocale("en-US");
      expect(traceMetrics(408, true, 42, 1_200_000)).toBe("06:48 · 42 steps · 1.2M tokens");
      expect(traceMetrics(408, true, 1, 0)).toBe("06:48 · 1 step");
      expect(traceMetrics(825, false, 0, 8_742_160)).toBe("13m 45s · 8.7M tokens");
      setActiveWorkbenchLocale("zh-CN");
      expect(traceMetrics(408, true, 12)).toBe("06:48 · 12 步");
      expect(traceMetrics(1928, false, 126, 13_600_000)).toBe("用时 32 分 8 秒 · 126 步 · 13.6M tokens");
      expect(traceMetrics(825, false, 0, 8_742_160)).toBe("用时 13 分 45 秒 · 8.7M tokens");
      expect(traceMetrics(0, false, 0, undefined)).toBe("");

      const d1 = "1".repeat(64);
      const d2 = "2".repeat(64);
      const d9 = "9".repeat(64);
      expect(progressMatchesRevisionArtifact({ stageReceipts: [] }, d9)).toBe(true);
      expect(
        progressMatchesRevisionArtifact(
          { stageReceipts: [{ artifactDigestHex: d1 } as never, { artifactDigestHex: d2.toUpperCase() } as never] },
          d2,
        ),
      ).toBe(true);
      expect(
        progressMatchesRevisionArtifact(
          { stageReceipts: [{ artifactDigestHex: d1 } as never, { artifactDigestHex: d2 } as never] },
          d9,
        ),
      ).toBe(false);
    } finally {
      setActiveWorkbenchLocale(null);
    }
  });

  it("builds pure-DOM SVG verification icons with zero innerHTML for all statuses", () => {
    const doc = createFakeDoc();
    for (const [status, expectedPath] of [
      ["passed", "M5.3 8.2l1.8 1.8 3.6-3.8"],
      ["legacy", "M5.3 8.2l1.8 1.8 3.6-3.8"],
      ["pending_visual", "M8 4.8v3.4l2.2 1.4"],
      ["needs_refinement", "M8 4.8v3.6M8 10.9h.01"],
      ["failed", "M5.8 5.8l4.4 4.4M10.2 5.8l-4.4 4.4"],
      ["unchecked", "M5.6 8h4.8"],
    ] as const) {
      const icon = createCraftVerifyIcon(status, doc) as unknown as FakeDomNode;
      expect(icon.tagName).toBe("span");
      expect(icon.className).toContain("turn-verify-icon");
      expect(icon.className).toContain(`is-${status}`);
      expect(icon.getAttribute("aria-hidden")).toBe("true");
      expect(icon.children).toHaveLength(1);
      const svg = icon.children[0]!;
      expect(svg.tagName).toBe("svg");
      expect(svg.namespaceURI).toBe("http://www.w3.org/2000/svg");
      expect(svg.children.map((c) => c.tagName)).toEqual(["circle", "path"]);
      expect(svg.children[1]!.getAttribute("d")).toBe(expectedPath);
    }
  });

  it("builds empty stream intro via pure textContent without innerHTML", () => {
    const doc = createFakeDoc();
    const intro = createCraftEmptyStreamIntro("安静的创作流欢迎提示", doc) as unknown as FakeDomNode;
    expect(intro.className).toContain("msg-agent");
    expect(intro.children).toHaveLength(1);
    expect(intro.children[0]!.className).toBe("agent-prose");
    expect(intro.children[0]!.textContent).toBe("安静的创作流欢迎提示");
  });

  it("maps timeline overall statuses to semantic craft tone classes", () => {
    expect(resolveTimelineToneClass("running")).toBe("is-running");
    expect(resolveTimelineToneClass("done")).toBe("is-done");
    expect(resolveTimelineToneClass("error")).toBe("is-error");
    expect(resolveTimelineToneClass("cancelled")).toBe("is-cancelled");
    expect(resolveTimelineToneClass("limit_reached")).toBe("is-limit-reached");
  });

  it("computes viewport-clamped stage More popover placement above bottom HUD at 960x720 and 1440x900", () => {
    const bottomAnchor = { top: 682, bottom: 708, left: 880, right: 946, width: 66, height: 26 };
    const layout960 = computeStageMorePopoverLayout(
      bottomAnchor,
      { width: 184, height: 190 },
      { width: 960, height: 720 },
    );
    expect(layout960.placement).toBe("above");
    expect(layout960.top).toBe(682 - 190 - 8);
    expect(layout960.right).toBe(14);
    expect(layout960.top).toBeGreaterThanOrEqual(10);

    const topAnchor = { top: 44, bottom: 70, left: 1350, right: 1420, width: 70, height: 26 };
    const layoutTop = computeStageMorePopoverLayout(
      topAnchor,
      { width: 184, height: 190 },
      { width: 1440, height: 900 },
    );
    expect(layoutTop.placement).toBe("below");
    expect(layoutTop.top).toBe(78);
    expect(layoutTop.right).toBe(20);

    // Clamps right edge cleanly even on ultra-narrow viewports
    const narrowLayout = computeStageMorePopoverLayout(
      { top: 600, bottom: 626, left: 20, right: 80, width: 60, height: 26 },
      { width: 184, height: 180 },
      { width: 320, height: 680 },
    );
    expect(narrowLayout.right).toBeLessThanOrEqual(320 - 184 - 10);
    expect(narrowLayout.top).toBeGreaterThanOrEqual(10);
  });

  it("resolves stage HUD compact density below the narrow-stage threshold", () => {
    expect(resolveStageHudDensity(STAGE_HUD_COMPACT_BREAKPOINT_PX + 80)).toBe("regular");
    expect(resolveStageHudDensity(STAGE_HUD_COMPACT_BREAKPOINT_PX)).toBe("compact");
    expect(resolveStageHudDensity(540)).toBe("compact");
    expect(resolveStageHudDensity(0)).toBe("regular");
  });

  it("keeps the More trigger tied to expansion and gives menu actions a common disabled treatment", async () => {
    const css = await readFile(new URL("./creator-craft.css", import.meta.url), "utf8");
    expect(css).toMatch(/#btn-stage-more\[aria-expanded="true"\]\s*\{[^}]*background: var\(--pm-craft-tonal-btn-active\)/);
    expect(css).toMatch(/#btn-stage-more\[aria-expanded="false"\]\s*\{[^}]*background: transparent/);
    expect(css).toMatch(/\.stage-more-popover button:not\(\.is-confirming\)\s*\{[^}]*color: var\(--pm-text\)/);
    expect(css).toMatch(/\.stage-more-popover button:disabled\s*\{[^}]*opacity: 0\.42;[^}]*cursor: default/);
  });

  it("keeps the light runtime count and error label readable on the open More surface", async () => {
    const css = await readFile(new URL("./creator-craft.css", import.meta.url), "utf8");
    const foreground = css.match(/\[data-theme="light"\] \.console-badge\.err,\s*\[data-theme="light"\] \.console-entry\.level-error \.console-level-tag\s*\{\s*color: #(\w{6});/)?.[1];
    expect(foreground).toBeDefined();
    const luminance = (hex: string) => [0.2126, 0.7152, 0.0722].reduce((sum, weight, i) => {
      const channel = parseInt(hex.slice(i * 2, i * 2 + 2), 16) / 255;
      return sum + weight * (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
    }, 0);
    for (const surface of ["d6d7d7", "f5f5f4"]) {
      expect((luminance(surface) + 0.05) / (luminance(foreground!) + 0.05)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("declares Apple Craft dark elevation tokens, frosted glass bars, and light theme parity in creator-craft.css", async () => {
    const css = await readFile(new URL("./creator-craft.css", import.meta.url), "utf8");
    expect(css).toContain("--pm-app: #0b0c0f;");
    expect(css).toContain("--pm-pane: #101217;");
    expect(css).toContain("--pm-stage-bg: #090a0d;");
    expect(css).toContain("rgba(255, 255, 255, 0.065)");
    expect(css).toContain("rgba(255, 255, 255, 0.075)");
    expect(css).toContain("rgba(255, 255, 255, 0.035)");
    expect(css).toContain("rgba(255, 255, 255, 0.045)");
    expect(css).toContain("rgba(255, 255, 255, 0.16)");
    expect(css).toContain("rgba(16, 18, 23, 0.78)");
    expect(css).toContain("backdrop-filter: blur(18px)");
    expect(css).toContain('[data-theme="light"]');
    expect(css).toContain("tabular-nums");
    // Apple Craft verify pill restraint: strictly neutral monochrome surface + hairline, never neon green pill
    expect(css).toContain(".turn-verify-pill.is-verify-pending_visual");
    expect(css).toContain(".turn-verify-pill.is-verify-needs_refinement");
    expect(css).toContain(".turn-verify-pill.is-verify-legacy");
    expect(css).toContain(".proof-critic-disclosure");
    expect(css).not.toMatch(/\.turn-verify-pill[^}]*var\(--pm-mint\)/);
    expect(css).not.toMatch(/\.proof-critic-disclosure[^}]*var\(--pm-mint\)/);

    // Wave 3D Deep Creation control bar: strictly neutral Apple Craft, zero colored/swamp-green capsules or 1px red-border buttons
    expect(css).toContain(".pm-deep-stage-bar");
    expect(css).toContain(".pm-deep-stage-btn");
    expect(css).toContain(".pm-deep-stage-stop-btn");
    expect(css).not.toMatch(/\.pm-deep-stage-[^{]*\{[^}]*var\(--pm-mint\)/);
    expect(css).not.toMatch(/\.pm-deep-stage-stop-btn[^{]*\{[^}]*border:\s*1px\s+solid/i);

    const streamTs = await readFile(new URL("../stream-view.ts", import.meta.url), "utf8");
    expect(streamTs).not.toMatch(/\.innerHTML\s*=/);
  });
});

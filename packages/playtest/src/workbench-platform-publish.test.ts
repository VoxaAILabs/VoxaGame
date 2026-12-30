import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { chromium, type Browser, type Locator } from "playwright-core";
import { afterAll, beforeAll, expect, it } from "vitest";
import { resolveChromiumBinary } from "./browser.js";
import { createBuiltWorkbenchDistLoader, createWorkbenchContextOptions, DESKTOP_PREVIEW_ORIGIN } from "./workbench-dist-fixture.js";

const dist = createBuiltWorkbenchDistLoader();
const origin = "https://workbench.fixture";
const evidence = process.env.VOXA_PLATFORM_EVIDENCE;
interface Fixture extends Window {
  __PM_WORKBENCH_TEST__: { waitForInit(): Promise<void>; syncFromHost(): Promise<void> };
  publishing: { revision: number; calls: string[] };
}
let browser: Browser;
beforeAll(async () => {
  const { executablePath } = await resolveChromiumBinary();
  browser = await chromium.launch({ headless: true, chromiumSandbox: true, ...(executablePath ? { executablePath } : {}) });
  if (evidence) await mkdir(evidence, { recursive: true });
});
afterAll(async () => { await browser?.close(); });

async function checkDisclosure(trigger: Locator, keyboard: boolean) {
  const metrics = await trigger.evaluate(summary => {
    const panel = summary.closest(".platform-publish")!;
    const outer = summary.parentElement === panel;
    const style = getComputedStyle(summary);
    const bounds = summary.getBoundingClientRect();
    const ring = style.outlineStyle === "none" ? 0 : parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
    const above = outer ? panel.getBoundingClientRect().top + parseFloat(getComputedStyle(panel).borderTopWidth)
      : panel.querySelector('[data-pp-action="download"]')!.getBoundingClientRect().bottom;
    const below = panel.querySelector(outer ? ".pp-targets" : ".pp-data > :first-child")!.getBoundingClientRect().top;
    return {
      focused: document.activeElement === summary, visible: summary.matches(":focus-visible"),
      outline: style.outlineStyle, ring, radius: style.borderRadius, inset: parseFloat(style.paddingLeft),
      width: bounds.width, height: bounds.height, trackWidth: panel.clientWidth,
      gapAbove: bounds.top - ring - above, gapBelow: below - bounds.bottom - ring,
    };
  });
  expect(metrics).toMatchObject({ focused: true, visible: keyboard, outline: keyboard ? "solid" : "none",
    ring: keyboard ? 4 : 0, radius: "8px" });
  expect(metrics.inset).toBeGreaterThanOrEqual(8);
  expect(metrics.width).toBeLessThan(metrics.trackWidth / 2);
  expect(metrics.height).toBeLessThanOrEqual(32);
  expect(Math.min(metrics.gapAbove, metrics.gapBelow)).toBeGreaterThanOrEqual(8);
  return metrics;
}

for (const locale of ["en-US", "zh-CN"] as const) for (const theme of ["dark", "light"]) {
  for (const viewport of [{ width: 1280, height: 800 }, { width: 1024, height: 768 }]) {
    const id = [locale, theme, viewport.width + "x" + viewport.height].join("-");
    it("exports only the selected playable revision without cloud login " + id, async () => {
      const page = await browser.newPage(createWorkbenchContextOptions({ viewport, locale, reducedMotion: "reduce" }));
      page.setDefaultTimeout(5000);
      const errors: string[] = [];
      const requests: string[] = [];
      const consoleLog: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      page.on("console", msg => consoleLog.push(msg.text()));
      await page.route("**/*", route => {
        const url = new URL(route.request().url());
        requests.push(url.href);
        if (url.origin === DESKTOP_PREVIEW_ORIGIN) return route.fulfill({ contentType: "text/html",
          body: '<body style="background:linear-gradient(#698b99,#d1a678 63%,#324c5d 63%);margin:0">' });
        return url.origin === origin ? dist.fulfillRoute(route, url.pathname) : route.abort();
      });
      await page.addInitScript(({ theme, locale, play }) => {
        if (window !== window.top) return;
        localStorage.setItem("pressmake.theme", theme);
        localStorage.setItem("pressmake.locale", locale);
        const publishing = { revision: 7, calls: [] as string[] };
        const project = { projectId: "sunlit", name: "Sunlit Cove", engineId: "phaser-2d", skeletonId: "sunlit-cove" };
        const projectSessionId = "session";
        const snapshot = () => ({
          project, projectSessionId, workspaceDir: "/fixture/game",
          pointers: { previewRev: publishing.revision, casVersion: publishing.revision, updatedAt: new Date().toISOString() },
          syncState: { syncedCasVersion: publishing.revision, pendingSyncSourceRev: null },
          bootstrapState: "ready", config: null, assetsManifest: null, constraints: null, preview: null,
          revisions: [{ projectId: project.projectId, revision: publishing.revision, summary: "Sunlit Cove",
            sourceRev: "c".repeat(64), artifactDigestHex: "a".repeat(64), artifactDigestLabel: "a".repeat(12), evidenceId: "proof", createdAt: new Date().toISOString() }],
          busyByOtherProcess: false, needsRepair: false, activeTurn: null,
          costSummary: { totalInputTokens: 0, totalOutputTokens: 0, imageGenerations: 0, totalCostUsd: 0 },
        });
        Object.assign(window, { publishing, pressmakeDesktop: {
          setWindowTheme: async () => ({ ok: true, theme }), onStudioEvent() {},
          getDesktopInfo: async () => ({ isPackaged: true, platform: "darwin", arch: "arm64" }),
          getAiSettings: async () => ({
            activeEngine: "pi-byok", byok: { presetId: "openai", providerId: "openai", modelId: "gpt-4.1" },
            codex: { enabled: false, imageGenerationEnabled: false, projectPermissions: {} }, claudeCode: { enabled: false },
          }),
          getByokPresets: async () => [], listConfiguredProviders: async () => [], listEngineCatalog: async () => [],
          listManagedProjects: async () => [{ ...project, workspaceDir: "/fixture/game" }],
          getProjectStorageStats: async () => null, listWorkspaceFiles: async () => [], getProjectState: async () => snapshot(),
          getChatHistory: async () => ({ items: [], revision: 1 }),
          startPreview: async () => ({ projectSessionId, baseUrl: play + "/", origin: play, bridgeNonce: "",
            artifactDigestHex: "a".repeat(64), artifactDigestLabel: "a".repeat(12), revision: publishing.revision, seed: 1, sceneId: "main" }),
          platformPublish: async (req: { action: string; target: string; revision: number }) => {
            const { action, target } = req;
            publishing.calls.push(action + "/" + target + "/" + req.revision);
            const over = target === "wechat-minigame";
            const plan = { ...req, planId: "e".repeat(64), readiness: over ? "needs_changes" : "exportable",
              budgets: over ? [{ name: "main", bytes: 5701234, limit: 4194304 }] : [{ name: "zip", bytes: 345678 }],
              issues: over ? [{ code: "OVER_MAIN", fixKey: "platform.reduceBytes", blocks: ["export"] },
                { code: "LARGE_FILE", relativePath: "assets/background.webp", actual: 3201234, blocks: [] }] : [] };
            const installed = target === "douyin-minigame";
            const capabilities = { folder: true, portal: true, tool: installed ? "available" : "missing",
              openTool: installed, upload: false, preview: false };
            return { action, ok: true, plan, capabilities, config: {},
              ...(action === "export" ? { receiptId: "release", bytes: 867530, fileCount: 12 } : {}) };
          },
        } });
      }, { theme, locale, play: DESKTOP_PREVIEW_ORIGIN });
      const trace: Record<string, unknown> = {};
      const disclosures: Record<string, unknown> = {};
      try {
        await page.goto(origin);
        await page.evaluate(() => (window as unknown as Fixture).__PM_WORKBENCH_TEST__.waitForInit());
        await page.locator("#btn-export-zip").click();
        const panel = page.locator(".platform-publish");
        const action = (value: string) => panel.locator('[data-pp-action="' + value + '"]');
        const calls = () => page.evaluate(() => (window as unknown as Fixture).publishing.calls);
        expect(await panel.count()).toBe(0);
        expect(await page.locator("html").getAttribute("lang")).toMatch(locale === "en-US" ? /^en/ : /^zh/);
        await page.locator('[data-cloud-mode="self-host"]').click();
        expect(await page.locator(".pm-pub-export-item").count()).toBe(2);
        expect(await calls()).toEqual([]);
        expect(await page.locator("#appWindow").getAttribute("data-theme")).toBe(theme);
        const title = panel.locator(":scope > summary");
        const details = panel.locator(".pp-more summary").first();
        await title.click();
        const capture = async (name: string, status: string) => {
          await panel.locator('[data-state="' + status + '"]').waitFor();
          await page.mouse.move(5, 5);
          await panel.scrollIntoViewIfNeeded();
          const check = await panel.evaluate(node => {
            const rect = node.getBoundingClientRect();
            const clipped = Array.from(node.querySelectorAll("summary,button,span,strong,p")).filter(item =>
              item.clientWidth && (item.scrollWidth > item.clientWidth + 1 ||
              item.getBoundingClientRect().right > rect.right + 1 || item.getBoundingClientRect().left < rect.left - 1));
            // Composite the actual translucent layers between the glyph and the opaque dialog.
            const rgb = (value: string) => (value.match(/[\d.]+/g) ?? []).map(Number);
            const luma = (color: number[]) => color.slice(0, 3).map(c => c / 255)
              .reduce((sum, c, i) => sum + [0.2126, 0.7152, 0.0722][i]! *
                (c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4), 0);
            const ratios = Array.from(node.querySelectorAll("strong,span,summary,p,button:enabled"))
              .filter(item => item.clientWidth && item.textContent).map(item => {
                let bg = [255, 255, 255];
                const parents = [];
                for (let p: Element | null = item; p; p = p.parentElement) parents.unshift(p);
                for (const p of parents) {
                  const color = rgb(getComputedStyle(p).backgroundColor), alpha = color[3] ?? 1;
                  bg = bg.map((channel, i) => channel * (1 - alpha) + alpha * color[i]!);
                }
                const a = luma(rgb(getComputedStyle(item).color)), b = luma(bg);
                return (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
              });
            const widths = Array.from(node.querySelectorAll(".pp-targets button"), item => item.getBoundingClientRect().width);
            return { clipped: clipped.map(item => item.textContent), top: rect.top, bottom: rect.bottom, widths,
              minContrast: Math.min(...ratios) };
          });
          trace[name] = check;
          expect(check.clipped).toEqual([]);
          expect(check.widths).toHaveLength(3);
          expect(Math.max(...check.widths) - Math.min(...check.widths)).toBeLessThan(0.1);
          expect(check.minContrast).toBeGreaterThanOrEqual(4.5);
          expect(check.top).toBeGreaterThan(0);
          expect(check.bottom).toBeLessThan(viewport.height);
          expect(await panel.innerText()).not.toMatch(/\d+\s*%/);
          if (evidence) await page.screenshot({ path: path.join(evidence, id + "-" + name + ".png"), animations: "disabled" });
        };
        await capture("taptap", "ready");
        disclosures.titleClick = await checkDisclosure(title, false);
        await page.keyboard.press("Tab");
        await page.keyboard.press("Shift+Tab");
        disclosures.titleKeyboard = await checkDisclosure(title, true);
        await action("taptap-h5").press("ArrowRight");
        expect(await action("wechat-minigame").evaluate(node => document.activeElement === node)).toBe(true);
        await details.click();
        expect(await action("export").isDisabled()).toBe(true);
        await action("download").waitFor();
        expect(await panel.innerText()).toContain("assets/background.webp");
        await capture("wechat", "needs");
        disclosures.detailsClick = await checkDisclosure(details, false);
        await page.keyboard.press("Tab");
        await page.keyboard.press("Shift+Tab");
        disclosures.detailsKeyboard = await checkDisclosure(details, true);
        await page.keyboard.press("Enter");
        expect(await panel.locator(".pp-data").isVisible()).toBe(false);
        await page.keyboard.press("Enter");
        expect(await panel.locator(".pp-data").isVisible()).toBe(true);
        await action("douyin-minigame").click();
        expect(await calls()).toEqual(["inspect/taptap-h5/7", "inspect/wechat-minigame/7", "inspect/douyin-minigame/7"]);
        await action("export").click();
        await action("reveal").waitFor();
        await action("developer").waitFor();
        await action("open").waitFor();
        await capture("douyin", "device");
        await page.evaluate(async () => {
          const fixture = window as unknown as Fixture;
          fixture.publishing.revision++;
          await fixture.__PM_WORKBENCH_TEST__.syncFromHost();
        });
        await action("retry").waitFor();
        expect(await action("reveal").count()).toBe(0);
        await capture("stale", "needs");
        expect((await calls()).slice(3)).toEqual(["export/douyin-minigame/7"]);
        expect(errors).toEqual([]);
        expect(requests.filter(url => ![origin, DESKTOP_PREVIEW_ORIGIN].includes(new URL(url).origin))).toEqual([]);
      } finally {
        if (evidence) await writeFile(path.join(evidence, id + ".json"), JSON.stringify({
          errors, consoleLog, requests, trace, disclosures, view: await page.locator("#cloud-publish-modal").innerText(),
          calls: await page.evaluate(() => (window as unknown as Fixture).publishing?.calls),
        }, null, 2));
        await page.close();
      }
    }, 25_000);
  }
}

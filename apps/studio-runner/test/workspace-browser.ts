import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";
import { createCreateTranslator } from "../../web/src/create/i18n.js";
import { analyzePngVisualMetrics } from "@pressmake/playtest/kernel";
import { owner, portal, type harness } from "../../pressmake-cloud/test/studio/harness.js";

// Exercise the built portal, real grant and local Worker. No network fallback.
export async function auditWorkspace(h: Awaited<ReturnType<typeof harness>>, projectId: string,
  state: "review" | "keep" | "preview" | "cover") {
  const output = process.env.VOXA_WAVE_B_SCREENSHOTS;
  if (!output) return false;
  const { chromium } = await import("playwright-core");
  await mkdir(output, { recursive: true });
  const root = new URL("../../web/dist/", import.meta.url);
  await h.bucket.put("studio/portal/index.html", await readFile(new URL("index.html", root)));
  const stage = await mkdtemp(join(tmpdir(), "voxa-covers-"));
  try {
    execFileSync(process.execPath, [fileURLToPath(new URL("../../../scripts/web-studio/template-covers.mjs", import.meta.url)), stage]);
    for (const [prefix, path] of [["studio-assets", join(fileURLToPath(root), "studio-assets")],
      ["template-covers", join(stage, "template-covers")]] as const) {
      for (const file of await readdir(path)) await h.bucket.put("studio/portal/" + prefix + "/" + file, await readFile(join(path, file)));
    }
  } finally { await rm(stage, { recursive: true, force: true }); }
  const browser = await chromium.launch({headless: true, executablePath: process.env.VOXA_WEB_SMOKE});
  try {
    const { t } = createCreateTranslator("zh-CN");
    for (const mobile of state === "cover" ? [false] : [false, true]) {
      const viewport = mobile ? {width: 390, height: 844} : {width: 1440, height: 900};
      const page = await browser.newPage({viewport, isMobile: mobile, hasTouch: mobile, locale: state === "cover" ? "en-US" : "zh-CN"});
      const errors: string[] = [];
      page.setDefaultTimeout(5000);
      page.on("pageerror", error => errors.push(error.message));
      page.on("console", message => {
        if (message.type() === "error" || /content security policy/i.test(message.text())) errors.push(message.text());
      });
      await page.addInitScript(() => {
        document.addEventListener("securitypolicyviolation", e => console.error("CSP", e.violatedDirective));
      });
      await page.route("**/*", async route => {
        const request = route.request();
        const headers = request.headers();
        if (new URL(request.url()).origin === portal) headers.authorization = "Bearer " + owner;
        const response = await h.fetch(request.url(), {
          method: request.method(), headers, body: request.postDataBuffer(),
        });
        await route.fulfill({status: response.status, headers: Object.fromEntries(response.headers),
          body: Buffer.from(await response.arrayBuffer())});
      });
      const capture = async (name: string) => {
        expect(await page.locator("html").getAttribute("lang")).toBe("zh-CN");
        expect(await page.locator(".vs-shell").getAttribute("data-locale")).toBe("zh-CN");
        expect(new URL(page.url()).searchParams.has("lang")).toBe(false);
        expect((await page.context().cookies()).some(c => c.name === "vg_lang")).toBe(false);
        expect(await page.locator("body").innerText()).not.toMatch(/\b(?:private|best|CAS|reconciliation|digest|lease|device_diagnostic)\b/i);
        const file = (mobile ? "mobile-" : "desktop-") + name + ".png";
        await page.screenshot({path: join(output, file), animations: "disabled"});
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
        console.log({file, viewport, overflow, errors});
        expect(overflow).toBe(0);
        expect(errors).toEqual([]);
      };
      if (state === "preview") {
        await page.goto(portal + "/create");
        await page.locator(".vs-grid img").first().evaluate(image => (image as HTMLImageElement).decode());
        if (!mobile) {
          const thumbnail = page.locator(".vs-open img").first();
          await thumbnail.evaluate(image => (image as HTMLImageElement).decode());
          expect(await thumbnail.isVisible()).toBe(true);
        }
        await capture("home");
      }
      await page.goto(portal + "/create/" + projectId);
      if (mobile) {
        await page.frameLocator(".vs-stage-iframe").locator("#btn-start").waitFor({state: "attached"});
        // The game may finish booting while its tab is still hidden.
        const size = await page.frameLocator(".vs-stage-iframe").locator("#btn-start").evaluate(() => [innerWidth, innerHeight]);
        expect(size[0]).toBe(viewport.width);
        expect(size[1]).toBeGreaterThan(500);
        await page.locator(".vs-tabs button").nth(2).click();
      }
      await page.locator(".vs-stage-status").waitFor();
      const status = await page.locator(".vs-stage-status").textContent();
      expect(await page.locator(".vs-shell").getAttribute("data-locale")).toBe("zh-CN");
      if (state !== "cover") {
        expect(status).toBe(t(state === "preview" ? "stage.draftPreview" : state === "review" ? "progress.review" :
          "compare.candidate", {rev: 2}));
      }
      await page.frameLocator(".vs-stage-iframe").locator("#btn-start").waitFor();
      const child = page.frames().find(frame => new URL(frame.url()).hostname.endsWith(".preview.example"));
      if (!child) throw Error("Missing private preview");
      await child.waitForFunction(() => {
        const game = (window as unknown as {__PRESSMAKE__?: {
          isReady(): boolean; getSnapshot(): {metrics: {heroTextureLoaded: boolean}};
        }}).__PRESSMAKE__;
        return game?.isReady() && game.getSnapshot().metrics.heroTextureLoaded;
      });
      // The title DOM and texture loader can both precede the canvas compositor.
      const box = await page.locator(".vs-stage-iframe").boundingBox();
      if (!box) throw Error("Hidden preview");
      const clip = {x: box.x + box.width / 2 - 90, y: box.y + box.height / 2 - 90, width: 180, height: 180};
      await expect.poll(async () => analyzePngVisualMetrics(await page.screenshot({clip})).distinctColorBins,
        {timeout: 5000}).toBeGreaterThan(12);
      const publish = page.getByTestId("publish-btn");
      if (state === "cover") {
        // Use the game SDK and real v2 cover publication against the local test Worker.
        await child.locator("#btn-start").click();
        await child.waitForFunction(() => (window as unknown as {
          __PRESSMAKE__: {getSnapshot(): {tick: number}};
        }).__PRESSMAKE__.getSnapshot().tick > 30);
        await publish.click();
        const response = page.waitForResponse(res => res.url().endsWith("/projects/" + projectId + "/publish"));
        await page.getByTestId("publish-confirm-btn").click();
        const result = await response;
        expect(result.status()).toBe(200);
        expect(await result.json()).toMatchObject({data: {state: "published", revision: 1}});
        expect(errors).toEqual([]);
        await page.close();
        continue;
      }
      const send = page.getByTestId("composer-submit");
      expect(await send.isDisabled()).toBe(true);
      expect(await publish.isDisabled()).toBe(state !== "keep");
      if (mobile) {
        const pill = await publish.evaluate(el => {
          const style = getComputedStyle(el);
          return {background: style.backgroundColor, radius: parseFloat(style.borderRadius), opacity: Number(style.opacity)};
        });
        expect(pill.background).not.toBe("rgba(0, 0, 0, 0)");
        expect(pill.radius).toBeGreaterThanOrEqual(16);
        expect(pill.opacity < 1).toBe(state !== "keep");
      }
      if (!mobile) {
        const input = page.getByTestId("composer-input");
        await input.fill("    ");
        expect(await send.isDisabled()).toBe(true);
        await input.fill("Continue");
        expect(await send.isDisabled()).toBe(state !== "keep");
        await input.fill("");
        await input.blur();
        expect(await send.isDisabled()).toBe(true);
        if (state !== "preview") {
          const cards = page.locator(".vs-version img");
          await expect.poll(() => cards.count()).toBe(2);
          const urls = await cards.evaluateAll(async nodes => Promise.all(nodes.map(async n => {
            const img = n as HTMLImageElement;
            await img.decode();
            if (!img.naturalWidth || getComputedStyle(img).objectFit !== "cover") throw Error("Invalid thumbnail");
            return img.src;
          })));
          expect(urls[0]).toContain("/cover?digest=");
          expect(urls[1]).toMatch(/^blob:/);
          expect(await page.locator(".vs-stream").innerText()).toContain(t("stage.changedOne", {rev: 2}));
        }
      }
      const dock = page.locator(".vs-compare");
      const use = dock.getByRole("button", {name: t("compare.keepCandidate", {rev: 2}), exact: true});
      if (state === "keep") {
        await page.locator(".vs-dock").getByText(t("stage.compareNow"), {exact: false}).click();
        await use.waitFor();
        const controls = await dock.locator("button").evaluateAll(items => items.map(item => {
          const box = item.getBoundingClientRect();
          return {x: box.x, top: box.y, right: box.right, pressed: item.getAttribute("aria-pressed"),
            background: getComputedStyle(item).backgroundColor, color: getComputedStyle(item).color};
        }));
        expect(controls).toHaveLength(5);
        expect(new Set(controls.map(item => item.top)).size).toBe(1);
        expect(controls[0]).toMatchObject({pressed: "false", color: "rgba(255, 255, 255, 0.62)"});
        expect(controls[1]).toMatchObject({pressed: "true", background: "rgba(255, 255, 255, 0.18)"});
        const gap = controls[3]!.x - controls[2]!.right;
        expect(gap).toBeGreaterThanOrEqual(6);
        expect(gap).toBeLessThanOrEqual(8);
        expect(controls[0]!.x).toBeGreaterThanOrEqual(0);
        expect(controls[4]!.right).toBeLessThanOrEqual(viewport.width);
        console.log({mobile, gap, rowWidth: controls[4]!.right - controls[0]!.x});
        if (!mobile) expect(await page.locator(".vs-suggestion-label").textContent()).toBe(t("stage.suggestion"));
      }
      // A clean thumbnail must never leave the game's title or start button hidden.
      await child.locator("#btn-start").waitFor({state: "visible"});
      await page.mouse.move(0, 0);
      await capture(state);
      if (state === "keep" && !mobile) {
        // Selection follows an actual mount. Changing languages preserves the comparison.
        for (const rev of [1, 2]) {
          await dock.getByRole("button", {name: "v" + rev, exact: true}).click();
          await dock.locator('[data-preview-revision="' + rev + '"][aria-pressed="true"]').waitFor();
          expect(await dock.locator('[aria-pressed="true"]').count()).toBe(1);
          await page.frameLocator(".vs-stage-iframe").locator("#btn-start").waitFor();
        }
        await page.locator(".vg-locale").click();
        await dock.getByRole("button", {name: "Use v2"}).waitFor();
        expect(await page.locator(".vs-stage-status").textContent()).toBe("New version · v2");
        expect(await page.locator(".vs-stream").innerText()).toContain("Updated 1 file for v2.");
      }
      if (mobile && state === "keep") {
        const request = page.waitForRequest(req => req.method() === "PATCH" && req.postDataJSON()?.op === "keep");
        await use.click();
        expect((await request).postDataJSON().guard).toMatchObject({expectedBest: 1, generation: expect.any(Number),
          candidateDigest: expect.stringMatching(/^[0-9a-f]{64}$/)});
        await page.locator(".vs-stage-status", {hasText: t("revision.best", {rev: 2})}).waitFor();
        expect(await page.locator(".vs-dock button").nth(1).evaluate(el =>
          getComputedStyle(el).backgroundColor)).toBe("rgba(0, 0, 0, 0)");
        await capture("kept");
      }
      expect(errors).toEqual([]);
      await page.close();
    }
  } finally { await browser.close(); }
  return true;
}

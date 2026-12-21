import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";
import { analyzePngVisualMetrics } from "@pressmake/playtest/kernel";
import { owner, portal, type harness } from "../../pressmake-cloud/test/studio/harness.js";

// Exercise the built portal, real grant and local Worker. No network fallback.
export async function auditWorkspace(h: Awaited<ReturnType<typeof harness>>, projectId: string,
  state: "review" | "keep" | "preview") {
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
    for (const mobile of [false, true]) {
      const viewport = mobile ? {width: 390, height: 844} : {width: 1440, height: 900};
      const page = await browser.newPage({viewport, isMobile: mobile, hasTouch: mobile, locale: "en-US"});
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
      expect(status).toContain(state === "preview" ? "Draft preview" : state === "review" ? "Private visual review" : "Candidate");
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
      if (state === "keep") {
        await page.locator(".vs-dock").getByText("Compare", {exact: false}).click();
        await page.locator(".vs-compare").getByText("Keep v2").waitFor();
      }
      await capture(state);
      if (mobile && state === "keep") {
        const request = page.waitForRequest(req => req.method() === "PATCH" && req.postDataJSON()?.op === "keep");
        await page.locator(".vs-compare").getByText("Keep v2").click();
        expect((await request).postDataJSON().guard).toMatchObject({expectedBest: 1, generation: expect.any(Number),
          candidateDigest: expect.stringMatching(/^[0-9a-f]{64}$/)});
        await page.locator(".vs-stage-status", {hasText: "Best v2"}).waitFor();
        await capture("kept");
      }
      expect(errors).toEqual([]);
      await page.close();
    }
  } finally { await browser.close(); }
  return true;
}

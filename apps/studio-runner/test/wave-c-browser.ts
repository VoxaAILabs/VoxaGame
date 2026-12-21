import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { devices, type Browser } from "playwright-core";
import { expect } from "vitest";
import { WEB_FLAGSHIP_TEMPLATES } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { portal, type harness } from "../../pressmake-cloud/test/studio/harness.js";
import { templateCovers } from "../../web/src/create/templates.js";

export async function auditWaveC(h: Awaited<ReturnType<typeof harness>>, browser: Browser, releaseId: string, output: string) {
  await mkdir(output, {recursive: true});
  for (const route of ["create", "play"] as const) for (const mobile of [true, false]) {
    const viewport = mobile ? {width: 390, height: 844} :
      route === "create" ? {width: 1440, height: 900} : {width: 1280, height: 720};
    const kind = mobile ? "mobile" : "desktop";
    const name = route + "-" + kind + (route === "create" ? "-7templates.png" : "-auto.png");
    const profile = mobile ? "touch_portrait" : "desktop_pointer";
    const page = await browser.newPage({viewport, locale: "zh-CN", isMobile: mobile, hasTouch: mobile,
      ...(mobile ? {userAgent: devices["Pixel 7"]!.userAgent} : {})});
    const errors: string[] = [];
    const feeds: URL[] = [];
    const mounts: URL[] = [];
    page.setDefaultTimeout(8000);
    page.on("pageerror", error => errors.push(error.message));
    page.on("console", m => {
      if (m.type() === "error" || /content security policy/i.test(m.text())) errors.push(m.text());
    });
    await page.addInitScript(() => {
      document.addEventListener("securitypolicyviolation", e => console.error("CSP", e.violatedDirective));
    });
    await page.route("**/*", async r => {
      const req = r.request();
      const url = new URL(req.url());
      if (url.pathname.endsWith("/play/feed")) feeds.push(url);
      if (url.pathname.startsWith("/play/mount/")) mounts.push(url);
      const response = await h.fetch(req.url(), {
        method: req.method(), headers: await req.allHeaders(), body: req.postDataBuffer(),
      });
      if (!response.ok) errors.push(response.status + " " + url.pathname);
      await r.fulfill({status: response.status, headers: Object.fromEntries(response.headers),
        body: Buffer.from(await response.arrayBuffer())});
    });
    try {
      const response = await page.goto(portal + "/" + route);
      expect(await page.locator("html").getAttribute("lang")).toBe("zh-CN");
      expect(new URL(page.url()).search).toBe("");
      if (route === "create") {
        await page.locator(".vs-grid img").nth(6).waitFor();
        if (mobile) await page.locator(".vs-gallery").evaluate(el => el.scrollIntoView({block: "start"}));
        const cards = await page.locator(".vs-grid .vs-tile").evaluateAll(async tiles =>
          Promise.all(tiles.map(async tile => {
            const img = tile.querySelector("img")!;
            await img.decode();
            const rect = tile.getBoundingClientRect();
            return {id: tile.getAttribute("data-testid"), path: img.getAttribute("src"),
              width: img.naturalWidth, height: img.naturalHeight,
              ratio: img.clientWidth / img.clientHeight, fit: getComputedStyle(img).objectFit,
              top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right};
          })));
        console.log(name, cards);
        expect(cards).toHaveLength(WEB_FLAGSHIP_TEMPLATES.length);
        for (const id of WEB_FLAGSHIP_TEMPLATES) {
          const card = cards.find(c => c.id === "template-card-" + id)!;
          expect(card).toMatchObject({path: "/studio-assets/covers/" + templateCovers[id] + ".webp",
            width: 1280, height: 720, fit: "cover"});
          expect(card.ratio).toBeCloseTo(16 / 9, 1);
          expect(card.top).toBeGreaterThanOrEqual(52);
          expect(card.bottom).toBeLessThanOrEqual(viewport.height);
          expect(card.left).toBeGreaterThanOrEqual(0);
          expect(card.right).toBeLessThanOrEqual(viewport.width);
        }
      } else {
        expect(await response!.text()).toContain('data-profile="' + profile + '"');
        const play = page.locator('.voxa-play-shell[data-cold="true"] [data-action="play"]');
        await play.waitFor();
        expect(await page.locator("iframe").count()).toBe(0);
        await play.click();
        await page.locator('iframe[data-release-id="' + releaseId + '"][data-revealed="true"]').waitFor();
        await page.locator('.voxa-play-shell[data-mode="play"]').waitFor();
        const game = page.frames().find(f => f.url().startsWith("https://g-" + releaseId + "."))!;
        await game.locator("#btn-start").click();
        await game.waitForFunction(() => window.__PRESSMAKE__.getSnapshot().tick > 90);
        expect(mounts).toHaveLength(1);
        expect(mounts[0]!.searchParams.get("profile")).toBe(profile);
        expect(feeds.every(url => url.searchParams.get("profile") === profile)).toBe(true);
        console.log(name, profile, releaseId, await game.evaluate(() => window.__PRESSMAKE__.getSnapshot().tick));
      }
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      const hash = sha256Hex(await page.screenshot({path: join(output, name)}));
      console.log({name, viewport, overflow, errors, hash});
      expect(overflow).toBe(0);
      expect(errors).toEqual([]);
    } catch (error) {
      await page.screenshot({path: join(output, "failure-" + name)});
      console.log(name, errors, feeds.map(f => f.search), await page.locator("body").innerText());
      throw error;
    } finally { await page.close(); }
  }
}

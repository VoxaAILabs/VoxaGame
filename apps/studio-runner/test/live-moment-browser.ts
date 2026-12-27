import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import type { SourceManifest } from "@pressmake/cloud-contract";
import { PreviewMomentSchema, type PreviewMoment } from "@pressmake/protocol/studio";
import { sha256Hex } from "@pressmake/protocol/node";
import { owner, portal, type harness } from "../../pressmake-cloud/test/studio/harness.js";
import { createCreateTranslator } from "../../web/src/create/i18n.js";

// Give the private fixture a non-scoring, stationary interaction. Its initial
// source is sealed before the worker receives any user request.
export async function prepareLamp(dir: string, manifest: SourceManifest) {
  for (const path of ["src/main.ts", "design-constraints.json"]) {
    const original = await readFile(join(dir, path), "utf8");
    const step = {type: "tap", at: {target: "lamp"}, holdMs: 240};
    const source = path === "src/main.ts" ? original.replace("metrics: {\n        score: s.score,",
      "metrics: {\n        lit, typed: 'private-words', invented: 390, score: s.score,") + `
let lit = false;
const lamp = document.createElement("button");
lamp.id = "lamp";
lamp.dataset.pmControl = "lamp";
lamp.style.cssText = "position:absolute;top:47%;left:50%;transform:translate(-50%,-50%);z-index:30;width:150px;height:60px;font-size:27px;background:#131822;color:#ffc966;border:1px solid #ffd888;border-radius:32px;pointer-events:auto";
lamp.textContent = "○ ○ ○";
lamp.onclick = () => {
  lit = !lit;
  lamp.textContent = lit ? "● ○ ○" : "○ ○ ○";
};
document.getElementById("overlay-menu")!.appendChild(lamp);
` : JSON.stringify({...JSON.parse(original),
      playDirection: {aim: "Reward timing",
        chosen: "Hold to light a lamp", over: "A short tap", keep: "The bright lamp", compare: "quick"},
      experienceProbe: {action: "Switch on the lamp", expected: "The lamp lights up",
        desktop: [step], mobile: [step], metric: {name: "lit", equals: true}}});
    await writeFile(join(dir, path), source);
    Object.assign(manifest.files.find(f => f.path === path)!, {
      bytes: Buffer.byteLength(source), digest: sha256Hex(source),
    });
  }
}

type MarkedEdit = {commandId: string; change: {moment: PreviewMoment; prompt: string}};

export async function auditMoment(h: Awaited<ReturnType<typeof harness>>, projectId: string, mobile: boolean,
  author: (prompt: string, command: MarkedEdit) => Promise<void>, restore: () => Promise<void>) {
  const { chromium } = await import("playwright-core");
  const output = process.env.VOXA_MOMENT_SCREENSHOTS!;
  const portalFiles = new URL("../../web/dist/", import.meta.url);
  await mkdir(output, {recursive: true});
  await h.bucket.put("studio/portal/index.html", await readFile(new URL("index.html", portalFiles)));
  for (const file of await readdir(new URL("studio-assets/", portalFiles))) {
    const name = "studio-assets/" + file;
    await h.bucket.put("studio/portal/" + name, await readFile(new URL(name, portalFiles)));
  }
  if (mobile) Object.assign(h.env, {PREVIEW_DOMAIN: "bigsmart.cc", PREVIEW_ALLOW_SAME_SITE: "1", PREVIEW_HOST_PREFIX: "px7m4k"});
  const browser = await chromium.launch({headless: true, executablePath: process.env.VOXA_WEB_SMOKE});
  const locale = mobile ? "zh-CN" : "en-US";
  const {t} = createCreateTranslator(locale);
  const viewport = mobile ? {width: 390, height: 844} : {width: 1440, height: 900};
  const page = await browser.newPage({locale, viewport, isMobile: mobile, hasTouch: mobile});
  const save = (name: string) => page.screenshot({path: join(output, locale + "-" + name + ".png")});
  const issues: string[] = [];
  const edits: MarkedEdit[] = [];
  page.setDefaultTimeout(10000);
  page.on("pageerror", e => issues.push(e.message));
  try {
    await page.route("**/*", async route => {
      const request = route.request(), headers = request.headers(), url = new URL(request.url());
      if (url.origin === portal) headers.authorization = "Bearer " + owner;
      if (request.method() === "POST" && /\/(covers|frames)$/.test(url.pathname)) issues.push("Unexpected image upload");
      if (request.method() === "POST" && url.pathname.endsWith("/commands")) edits.push(request.postDataJSON());
      const res = await h.fetch(request.url(), {method: request.method(), headers, body: request.postDataBuffer()});
      // The Worker committed the edit. Lose the reply on touch and make
      // the real composer recover the exact command by its authenticated ID.
      if (mobile && res.ok && request.method() === "POST" && url.pathname.endsWith("/commands"))
        return route.abort("connectionreset");
      if (res.status >= 400 && !url.pathname.includes("/covers/")) issues.push(url.pathname.split("/").at(-1) + " " + res.status);
      await route.fulfill({status: res.status, headers: Object.fromEntries(res.headers), body: Buffer.from(await res.arrayBuffer())});
    });
    const play = async () => { if (mobile) await page.locator(".vs-tabs button").nth(2).tap(); };
    const frame = page.frameLocator(".vs-stage-iframe");
    const game = mobile ? frame.frameLocator("iframe") : frame;
    const lamp = game.locator("#lamp");
    const here = page.getByTestId("mark-moment");
    const chip = page.locator(".vs-moment");
    const activate = async (el: typeof lamp) => { if (mobile) await el.tap(); else await el.click(); };
    const checkLamp = async (text: string) => {
      await expect.poll(() => lamp.textContent()).toBe("○ ○ ○");
      await activate(lamp);
      await expect.poll(() => lamp.textContent()).toBe(text);
    };
    await page.goto(portal + "/create/" + projectId + "?lang=" + locale);
    await play();
    await here.waitFor();
    await activate(here);
    const layer = page.locator(".vs-moment-layer");
    await layer.waitFor();
    await activate(layer);
    await chip.waitFor();
    expect(await chip.textContent()).toContain(t("moment.point", {to: t("moment.center.middle")}));
    if (!mobile) {
      await page.getByTestId("composer-input").fill("Only this version");
      await page.reload();
      await chip.waitFor();
      expect(await page.getByTestId("composer-input").inputValue()).toBe("Only this version");
      expect(await chip.textContent()).toContain(t("moment.stale", {rev: 1}));
      expect(await page.getByTestId("composer-submit").isDisabled()).toBe(true);
      await here.waitFor();
    }
    await activate(page.getByTestId("remove-moment"));
    expect(await chip.isVisible()).toBe(false);
    expect(edits).toHaveLength(0);
    await play();
    if (!mobile) {
      const rect = (await lamp.boundingBox())!;
      await page.mouse.move(rect.x - 70, rect.y);
      await page.mouse.down();
      await page.mouse.move(rect.x - 10, rect.y + 20, {steps: 4});
      await page.mouse.up();
      await activate(here);
      await chip.waitFor();
      expect(await chip.textContent()).toContain(t("moment.short", {from: t("moment.center.middle"), direction: t("moment.right")}));
      await activate(page.getByTestId("remove-moment"));
      const stage = (await page.locator(".vs-stage-iframe").boundingBox())!;
      for (const [extent, end] of [["short", .385], ["long", .68]] as const) {
        await page.mouse.move(stage.x + stage.width * .28, stage.y + stage.height * .5);
        await page.mouse.down();
        await page.mouse.move(stage.x + stage.width * end, stage.y + stage.height * .5, {steps: 8});
        await page.mouse.up();
        await activate(here);
        await chip.waitFor();
        expect(await chip.textContent()).toContain(t(`moment.${extent}`, {from: t("moment.center.left"), direction: t("moment.right")}));
        await save(extent);
        await activate(page.getByTestId("remove-moment"));
      }
    }
    await checkLamp("● ○ ○");
    await page.waitForTimeout(280);
    await save("v1");
    await activate(here);
    await chip.waitFor();
    expect(await chip.textContent()).toContain(t("moment.outcome"));
    expect(await chip.textContent()).toContain(t("moment.tap", {to: t("moment.center.middle")}));
    expect(await chip.textContent()).not.toContain("%");
    const prompt = mobile ? "刚才这里，按一下点亮三盏灯。" : "Light all three lamps with this tap.";
    await page.getByTestId("composer-input").fill(prompt);
    if (!mobile) await page.locator(".vs-mark").waitFor();
    await page.waitForTimeout(300); // let the touch highlight fade before capture
    await save("marked");
    expect(edits).toHaveLength(0);
    expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain("declared");
    await activate(page.getByTestId("composer-submit"));
    await expect.poll(() => edits.length).toBe(1);
    await expect.poll(() => page.getByTestId("composer-input").inputValue()).toBe("");
    const cmd = edits[0]!;
    PreviewMomentSchema.parse(cmd.change.moment);
    expect(cmd.change).toMatchObject({kind: "prompt", prompt, moment: {revision: 1,
      observation: {action: "tap", pointer: mobile ? "touch" : "mouse", before: {declared: [false]}, after: {declared: [true]}}}});
    expect(JSON.stringify(cmd)).not.toMatch(/private-words|invented|typed|image\/|challenge/);
    await author(prompt, cmd);
    const compare = page.getByText(t("moment.compare"), {exact: true});
    await compare.waitFor();
    await activate(compare);
    await page.locator('[data-preview-revision="2"][aria-pressed="true"]').waitFor();
    await page.locator(".vs-mark").waitFor();
    await checkLamp("● ● ●");
    await save("v2");
    await activate(page.locator('[data-preview-revision="1"]'));
    await page.locator('[data-preview-revision="1"][aria-pressed="true"]').waitFor();
    await page.locator(".vs-mark").waitFor();
    await checkLamp("● ○ ○");
    await save("original");
    if (!mobile) {
      await page.getByTestId("composer-input").fill("This belongs to the old revision");
      expect(await page.getByTestId("composer-submit").isDisabled()).toBe(true);
      expect(await page.getByTestId("return-to-draft").isVisible()).toBe(true);
      await page.getByTestId("composer-input").fill("");
    }
    await activate(page.locator(".vs-compare").getByText(t("stage.restore", {rev: 1}), {exact: true}));
    await expect.poll(() => h.db.sqlite.prepare("SELECT current_revision AS rev FROM studio_projects WHERE project_id=?")
      .get(projectId)?.rev).toBe(3);
    await restore();
    await page.reload();
    await play();
    await here.waitFor();
    await checkLamp("● ○ ○");
    await save("restored");
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
    expect(edits).toHaveLength(1);
    expect(issues).toEqual([]);
    console.log(JSON.stringify({locale, viewport, gesture: cmd.change.moment.observation,
      lostResponse: mobile, edits: edits.length, lamps: [1, 3, 1, 1]}));
  } catch (e) {
    await save("error");
    console.error(issues, (await page.locator("body").innerText()).slice(-450));
    throw e;
  } finally { await browser.close(); }
}

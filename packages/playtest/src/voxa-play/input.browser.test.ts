import { afterAll, beforeAll, expect, it } from "vitest";
import type { Browser } from "playwright-core";
import { chromium, chromiumPlatformArgs, resolveChromiumBinary } from "../browser.js";
import { deliver } from "./input.js";
import { installObservers } from "./observe.js";
import { checkCapabilities, checkPolicies, type ProbeAction, type ProbeInput } from "./policy.js";

let browser: Browser;
beforeAll(async () => {
  const { executablePath } = await resolveChromiumBinary();
  browser = await chromium.launch({
    headless: true, ...(executablePath ? { executablePath } : {}), args: chromiumPlatformArgs(),
  });
});
afterAll(async () => browser?.close());

const declarations: ProbeInput["declarations"] = {
  viewportMode: "responsive", minViewport: { width: 320, height: 360 }, safeArea: true, fit: "contain",
  inputCapabilities: [{ devices: ["touch"], touchPoints: 2, gestures: ["tap", "drag"] }],
  audio: { required: false, supportsMute: true }, graphics: { backend: "canvas2d", memoryRisk: "low" },
  lifecycle: { version: 1, pause: true, resume: true, teardown: true, timeoutMs: 1000 },
  replay: { mode: "cold_restart" }, requiredFeatures: [],
  experience: { start: "Start", coreAction: "Turn and boost", observableResult: "Accelerate", restart: "Restart" },
};
const stick = { x: 0.2, y: 0.7, control: "stick" };
const boost = { x: 0.8, y: 0.7, control: "boost" };
const end = { x: 0.32, y: 0.6 };

for (const policy of ["feed_portrait", "feed_landscape"] as const) {
  it(`binds split controls independently in either order and rejects blocked fingers on ${policy}`, async () => {
    const { deviceProfile, width, height } = checkPolicies[policy];
    const page = await browser.newPage({ viewport: { width, height }, hasTouch: true, isMobile: true });
    try {
      await page.clock.install();
      await page.setContent('<meta name="viewport" content="width=device-width,initial-scale=1"><body style="margin:0"><iframe style="border:none;width:100vw;height:100vh"></iframe>');
      const child = page.frames()[1]!;
      await child.setContent(`<style>
        * { touch-action:none } canvas { position:absolute; inset:0; width:100%; height:100% }
        #boost,#stick { position:absolute; top:50%; width:30%; height:40% }
        #boost { left:65% } #stick { left:10% }
      </style><canvas></canvas><button id="boost" data-voxa-action="boost">Boost</button>
      <div id="stick" data-pm-gesture-zone="stick"></div><output></output>`);
      await child.evaluate(() => {
        window.addEventListener("pointerup", e => {
          if (document.body.hasAttribute("data-drop") && (e.target as Element).id === "boost") e.stopImmediatePropagation();
        }, true);
      });
      await child.evaluate(installObservers);
      await child.evaluate(() => {
        for (const type of ["pointerdown", "pointermove", "pointerup"]) {
          window.addEventListener(type, e => {
            if (e.isTrusted) document.querySelector("output")!.textContent += (e.target as Element).id + ":" + type + " ";
          });
        }
      });
      const exercise = async (action: ProbeAction, act = true) => {
        const input = {
          declarations, policy, deviceProfile, policyVersion: "test", action,
          artifactDigest: "a".repeat(64), challenge: "b".repeat(32), releaseId: "release00001",
        };
        checkCapabilities(input);
        return deliver(page, child, input, "action", act);
      };
      const primary = { ...stick, dragTo: end, second: boost };
      const secondary = { ...boost, second: stick, secondTo: end };
      await exercise(primary, false);
      expect(await child.evaluate(() => window.__voxaObserver.input())).toMatchObject({ touch: 0, released: 0, moved: 0 });
      for (const action of [
        primary, secondary,
        { x: stick.x, y: stick.y, dragTo: end, second: { x: boost.x, y: boost.y } },
        { x: boost.x, y: boost.y, second: { x: stick.x, y: stick.y }, secondTo: end },
      ]) {
        await child.evaluate(() => { document.querySelector("output")!.textContent = ""; });
        expect(await exercise(action)).toEqual({ hitTarget: true, inputObserved: true });
        const events = await child.locator("output").textContent();
        for (const id of ["boost", "stick"]) {
          expect(events).toContain(id + ":pointerdown");
          expect(events).toContain(id + ":pointerup");
        }
        expect(events).toContain("stick:pointermove");
        expect(events).not.toContain("boost:pointermove");
      }
      await expect(exercise({ ...stick, dragTo: end })).rejects.toThrow("UNSUPPORTED_INPUT_PATH");
      await expect(exercise({ ...secondary, second: boost })).rejects.toThrow("BLOCKED_INPUT");
      await expect(exercise({ ...primary, control: "boost" })).rejects.toThrow("BLOCKED_INPUT");
      await expect(exercise({ ...primary, dragTo: boost })).rejects.toThrow("BLOCKED_INPUT");
      await expect(exercise({ ...secondary, secondTo: { x: -0.1, y: 0.7 } })).rejects.toThrow("BLOCKED_INPUT");
      await child.evaluate(() => { document.body.setAttribute("data-drop", ""); });
      expect((await exercise(secondary)).inputObserved).toBe(false);
      await child.evaluate(() => {
        document.body.removeAttribute("data-drop");
        window.addEventListener("pointerdown", () => {
          setTimeout(() => {
            document.body.insertAdjacentHTML("beforeend", '<div style="position:fixed;inset:50% 0 0 60%"></div>');
          }, 150);
        }, { once: true });
      });
      await expect(exercise(primary)).rejects.toThrow("BLOCKED_INPUT");
      await expect(exercise(secondary)).rejects.toThrow("BLOCKED_INPUT");
      await expect(exercise({ x: stick.x, y: stick.y, dragTo: end, second: { x: boost.x, y: boost.y } }))
        .rejects.toThrow("BLOCKED_INPUT");
    } finally {
      await page.close();
    }
  });
}

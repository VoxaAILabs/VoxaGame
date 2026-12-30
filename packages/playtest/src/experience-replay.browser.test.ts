import { expect, it } from "vitest";
import { ExperienceProbeSchema } from "@pressmake/protocol";
import { chromium, chromiumPlatformArgs, resolveChromiumBinary } from "./browser.js";
import { replayExperience } from "./experience-replay.js";

it("binds a trusted tap to the hit label inside a button and rejects replacement during capture", async () => {
  const { executablePath } = await resolveChromiumBinary();
  const browser = await chromium.launch({
    headless: true, ...(executablePath ? { executablePath } : {}), args: chromiumPlatformArgs(),
  });
  try {
    const view = { id: "mobile", width: 390, height: 844, hasTouch: true, isMobile: true } as const;
    const page = await browser.newPage({ viewport: view, hasTouch: true, isMobile: true });
    const cdp = await page.context().newCDPSession(page);
    // At the gap between fractional line boxes Chromium can report the button
    // first in elementsFromPoint but target a label for both pointer events.
    await page.setContent(`<meta name="viewport" content="width=device-width,initial-scale=1">
      <style>
        button { position:absolute; top:694px; left:20px; width:110px; height:54px; border:0; padding:0;
          display:flex; flex-direction:column; gap:2px; align-items:center; justify-content:center }
        span { font-size:13px; line-height:1.15 }
      </style>
      <button data-pm-action="rotate"><span>Rotate</span><span>Key one</span></button>`);
    const tap = { type: "tap", at: { target: "rotate" } };
    const probe = ExperienceProbeSchema.parse({
      action: "Press Rotate", expected: "Gear rotates", desktop: [tap], mobile: [tap],
    });
    const replay = () => replayExperience(probe, view, {
      send: (method, args) => cdp.send(method, args),
      evaluate: script => page.evaluate(script),
      pause: ms => page.waitForTimeout(ms),
      readSnapshot: async () => ({
        schemaVersion: 1, phase: "playing", sceneId: "game", tick: 1, seed: 42, metrics: {}, recentEvents: [], objects: [],
      }),
    }, []);
    await expect(replay()).resolves.toContain("Inputs delivered");
    await page.locator("button").evaluate(button => {
      button.addEventListener("pointerdown", () => button.replaceWith(button.cloneNode(true)), { once: true });
    });
    await expect(replay()).rejects.toThrow(/Missing trusted input or release/);
  } finally {
    await browser.close();
  }
});

it("accepts button self-blur but latches a real window blur even after focus returns", async () => {
  const { executablePath } = await resolveChromiumBinary();
  const browser = await chromium.launch({
    headless: true, ...(executablePath ? { executablePath } : {}), args: chromiumPlatformArgs(),
  });
  try {
    const view = { id: "desktop", width: 640, height: 480, hasTouch: false, isMobile: false } as const;
    const page = await browser.newPage({ viewport: view });
    const cdp = await page.context().newCDPSession(page);
    await page.setContent(`<button data-voxa-action="boost">Boost</button><iframe></iframe>
      <script>
        const button = document.querySelector("button");
        window.addEventListener("blur", e => {
          if (e.isTrusted) document.body.dataset.blurred = "window";
        });
        button.addEventListener("blur", e => {
          if (e.isTrusted) button.dataset.blurred = "button";
        });
        button.addEventListener("click", () => {
          button.blur();
          if (button.dataset.switch) {
            document.querySelector("iframe").contentWindow.focus();
            window.focus();
            button.focus();
          }
        });
      </script>`);
    const tap = { type: "tap", at: { target: "boost" } };
    const probe = ExperienceProbeSchema.parse({
      action: "Press the boost button", expected: "Boost activates", desktop: [tap], mobile: [tap],
    });
    const replay = () => replayExperience(probe, view, {
      send: (method, args) => cdp.send(method, args),
      evaluate: script => page.evaluate(script),
      pause: ms => page.waitForTimeout(ms),
      readSnapshot: async () => ({
        schemaVersion: 1, phase: "playing", sceneId: "game", tick: 1, seed: 42, metrics: {}, recentEvents: [], objects: [],
      }),
    }, []);
    await expect(replay()).resolves.toContain("Inputs delivered");
    expect(await page.locator("button").getAttribute("data-blurred")).toBe("button");
    expect(await page.locator("body").getAttribute("data-blurred")).toBeNull();
    await page.locator("button").evaluate(el => el.setAttribute("data-switch", "1"));
    await expect(replay()).rejects.toThrow(/Missing trusted input or release/);
    expect(await page.locator("body").getAttribute("data-blurred")).toBe("window");
    expect(await page.evaluate(() => document.hasFocus())).toBe(true);
  } finally {
    await browser.close();
  }
});

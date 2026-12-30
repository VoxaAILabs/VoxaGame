import { expect, it } from "vitest";
import { ExperienceProbeSchema } from "@pressmake/protocol";
import { chromium, chromiumPlatformArgs, resolveChromiumBinary } from "./browser.js";
import { replayExperience } from "./experience-replay.js";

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

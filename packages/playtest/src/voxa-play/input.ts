import type { Frame, Page } from "playwright-core";
import { checkPolicies, requireProbe, type ProbeInput } from "./policy.js";

export async function deliver(page: Page, child: Frame, input: ProbeInput, step: "start" | "action") {
  const { width, height, deviceProfile } = checkPolicies[input.policy];
  const mobile = deviceProfile !== "desktop_pointer";
  const target = input[step];
  const before = await child.evaluate(() => window.__voxaObserver.input());
  if (step === "action" && input.action?.key) {
    await page.keyboard.press(input.action.key);
    const after = await child.evaluate(() => window.__voxaObserver.input());
    return { hitTarget: await child.evaluate(() => document.hasFocus()), inputObserved: after.key === before.key + 1 };
  }
  const point = await child.evaluate(({ step, target }) => {
    const zone = document.querySelector("[data-voxa-" + step + "]") ??
      (step === "start" ? document.querySelector('[data-pressmake-start="true"],[data-pm-control="start"]') : null);
    const button = step === "start" ? Array.from(document.querySelectorAll("button,[role=button]"))
      .find(el => /^(start|play|begin)\b/i.test((el.getAttribute("aria-label") || el.textContent || "").trim())) : null;
    const surface = zone ?? button ?? document.querySelector("canvas");
    const rect = surface?.getBoundingClientRect();
    if (!rect || !surface || surface.matches(":disabled,[aria-disabled=true]") || !surface.checkVisibility({
      checkOpacity: true, checkVisibilityCSS: true,
    })) return null;
    const x = Math.floor(target ? innerWidth * target.x : rect.x + rect.width / 2);
    const y = Math.floor(target ? innerHeight * target.y : rect.y + rect.height / 2);
    const hit = document.elementFromPoint(x, y);
    return hit && surface.contains(hit) ? { x, y } : null;
  }, { step, target });
  requireProbe(point && point.x >= 0 && point.x < width && point.y >= 0 && point.y < height, "BLOCKED_INPUT");
  const drag = step === "action" ? input.action?.dragTo : undefined;
  const second = step === "action" ? input.action?.second : undefined;
  if (drag || second) {
    const end = drag ? { x: Math.floor(drag.x * width), y: Math.floor(drag.y * height) } : point;
    if (mobile) {
      const held = second ? [{ x: Math.floor(second.x * width), y: Math.floor(second.y * height), id: 2 }] : [];
      const session = await page.context().newCDPSession(page);
      try {
        await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ ...point, id: 1 }, ...held] });
        if (drag) await session.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ ...end, id: 1 }, ...held] });
        await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      } finally {
        await session.detach();
      }
    } else {
      await page.mouse.move(point.x, point.y);
      await page.mouse.down();
      await page.mouse.move(end.x, end.y, { steps: 4 });
      await page.mouse.up();
    }
  } else if (mobile) {
    await page.touchscreen.tap(point.x, point.y);
  } else {
    await page.mouse.click(point.x, point.y);
  }
  const after = await child.evaluate(() => window.__voxaObserver.input());
  const kind = mobile ? "touch" : "mouse";
  return { hitTarget: true, inputObserved: after[kind] === before[kind] + (second ? 2 : 1) };
}

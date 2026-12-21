import type { Frame, Page } from "playwright-core";
import { checkPolicies, requireProbe, type ProbeInput, type ProbeTarget } from "./policy.js";
import { probePlan, type Contact, type Stroke } from "./plans.js";
import { renderTimeout, withDeadline } from "./mount.js";

async function resolvePoint(child: Frame, start: boolean, contact: Contact, absolute?: ProbeTarget) {
  return child.evaluate(
    ({ start, contact, absolute }) => {
      const visible = (el: Element) => {
        const rect = el.getBoundingClientRect();
        return (
          rect.width > 0 &&
          rect.height > 0 &&
          rect.right > 0 &&
          rect.bottom > 0 &&
          rect.left < innerWidth &&
          rect.top < innerHeight &&
          el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
        );
      };
      const find = (selector: string) => Array.from(document.querySelectorAll(selector)).find(visible);
      const markers = ["[data-voxa-start]", "[data-pressmake-start]", '[data-pm-control="start"]'];
      const explicit = start && markers.some((selector) => document.querySelector(selector));
      const zone = explicit
        ? markers.map(find).find(Boolean)
        : start
          ? Array.from(document.querySelectorAll("button,[role=button]")).find(
              (el) =>
                visible(el) &&
                /^(start|play|begin)\b/i.test((el.getAttribute("aria-label") || el.textContent || "").trim()),
            )
          : find(contact.control ? '[data-voxa-action="' + contact.control + '"]' : "[data-voxa-action]");
      const surface = zone ?? (contact.control || explicit ? null : find("canvas"));
      if (!surface || surface.matches(":disabled,[aria-disabled=true]")) return null;
      const rect = surface.getBoundingClientRect();
      let x = contact.from ? innerWidth * contact.from.x : rect.x + rect.width / 2;
      let y = contact.from ? innerHeight * contact.from.y : rect.y + rect.height / 2;
      if (absolute) ({ x, y } = absolute);
      else if (contact.projection) {
        type Hook = { getInteractiveScreenTargets(): Array<{ id: string; visible: boolean; x: number; y: number }> };
        const hook = (window as Window & { __PRESSMAKE__?: Hook }).__PRESSMAKE__;
        const projected = hook?.getInteractiveScreenTargets().find((p) => p.id === contact.projection && p.visible);
        if (!projected) return null;
        ({ x, y } = projected);
      }
      x = Math.floor(x);
      y = Math.floor(y);
      const hit = document.elementFromPoint(x, y);
      return hit && surface.contains(hit) ? { x, y } : null;
    },
    { start, contact, absolute },
  );
}

export async function waitForStart(page: Page, child: Frame, input: ProbeInput) {
  const wait = async () => {
    let advanced = 0;
    while (!(await resolvePoint(child, true, { from: input.start }))) {
      advanced += 16;
      requireProbe(advanced <= input.declarations.lifecycle.timeoutMs, "BLOCKED_INPUT");
      await page.clock.runFor(16);
      await page.waitForTimeout(16);
    }
  };
  await withDeadline(wait(), renderTimeout(input), "BLOCKED_INPUT");
}

export async function deliver(
  page: Page,
  child: Frame,
  input: ProbeInput,
  step: "start" | "action" | "setup",
  act: boolean,
) {
  const { width, height, deviceProfile } = checkPolicies[input.policy];
  const mobile = deviceProfile !== "desktop_pointer";
  const start = step === "start";
  const strokes: Stroke[] = start
    ? [{ primary: { from: input.start }, ms: 0 }]
    : step === "setup"
      ? (probePlan(input).setup ?? [])
      : probePlan(input).strokes;
  const before = await child.evaluate(() => window.__voxaObserver.input());
  let pointers = 0;
  let dual = 0;
  let moved = 0;
  let keys = 0;
  for (const stroke of strokes) {
    const contacts = [stroke.primary, stroke.second].filter((c): c is Contact => !!c);
    const moves = contacts.some((c) => c.offset || c.to) ? 4 : 0;
    const advance = (i: number) =>
      page.clock.runFor(Math.floor((stroke.ms * (i + 1)) / (moves + 1)) - Math.floor((stroke.ms * i) / (moves + 1)));
    if (!act) {
      if (stroke.ms) for (let i = 0; i <= moves; i++) await advance(i);
      continue;
    }
    const origins: ProbeTarget[] = [];
    async function positions(i: number) {
      const points = [];
      for (const [index, contact] of contacts.entries()) {
        const origin = origins[index];
        const point = await resolvePoint(
          child,
          start,
          contact,
          origin && {
            x: origin.x + ((contact.to ? width * contact.to.x - origin.x : (contact.offset?.x ?? 0)) * i) / moves,
            y: origin.y + ((contact.to ? height * contact.to.y - origin.y : (contact.offset?.y ?? 0)) * i) / moves,
          },
        );
        requireProbe(point && point.x >= 0 && point.x < width && point.y >= 0 && point.y < height, "BLOCKED_INPUT");
        if (!origin) origins.push(point);
        points.push({ ...point, id: index + 1 });
      }
      return points;
    }
    const initial = await positions(0);
    const first = initial[0];
    pointers += contacts.length;
    if (contacts.length === 2) {
      requireProbe(initial[0]!.x !== initial[1]!.x || initial[0]!.y !== initial[1]!.y, "BLOCKED_INPUT");
      dual++;
    }
    moved += contacts.filter((contact) => contact.to || contact.offset).length;
    const pressed: string[] = [];
    const session = mobile && first ? await page.context().newCDPSession(page) : undefined;
    try {
      if (session) await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: initial });
      else if (first) {
        await page.mouse.move(first.x, first.y);
        await page.mouse.down();
      }
      for (const key of stroke.keys ?? []) {
        requireProbe(await child.evaluate(() => document.hasFocus()), "BLOCKED_INPUT");
        await page.keyboard.down(key);
        pressed.push(key);
        keys++;
      }
      if (stroke.ms) await advance(0);
      for (let i = 1; i <= moves; i++) {
        const points = await positions(i);
        if (session) await session.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: points });
        else await page.mouse.move(points[0]!.x, points[0]!.y);
        if (stroke.ms) await advance(i);
      }
    } finally {
      for (const key of pressed.reverse()) await page.keyboard.up(key);
      if (session) {
        try {
          await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        } finally {
          await session.detach();
        }
      } else if (first) await page.mouse.up();
    }
  }
  const after = await child.evaluate(() => window.__voxaObserver.input());
  const kind = mobile ? "touch" : "mouse";
  return {
    hitTarget: act,
    inputObserved:
      act &&
      after[kind] === before[kind] + pointers &&
      after.released === before.released + pointers &&
      after.dual === before.dual + dual &&
      after.moved >= before.moved + moved &&
      after.key === before.key + keys &&
      after.keyUp === before.keyUp + keys,
  };
}

import type { CDPSession, Frame, Page } from "playwright-core";
import { checkPolicies, requireProbe, type ProbeInput, type ProbeTarget } from "./policy.js";
import { probePlan, type Contact, type Stroke } from "./plans.js";
import { renderTimeout, withDeadline } from "./mount.js";

// Keep the actual element alive across samples. A drag cannot silently switch
// to another zone, even if a replacement has the same marker.
async function bindContact(child: Frame, start: boolean, contact: Contact) {
  return child.evaluateHandle(
    ({ start, contact }) => {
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
      const actions = "[data-voxa-action],[data-pm-gesture-zone]";
      const origin = contact.from && {
        x: Math.floor(innerWidth * contact.from.x), y: Math.floor(innerHeight * contact.from.y),
      };
      const action = () => {
        if (contact.control !== undefined) {
          const matches = Array.from(document.querySelectorAll(actions)).filter(el =>
            visible(el) && (el.getAttribute("data-voxa-action") === contact.control ||
              el.getAttribute("data-pm-gesture-zone") === contact.control));
          return matches.length === 1 ? matches[0] : null;
        }
        // Coordinate-only jobs use the marker under this finger, never the
        // first action on the page or a canvas behind an unrelated control.
        if (origin && document.querySelector(actions)) return document.elementFromPoint(origin.x, origin.y)?.closest(actions);
        return find("[data-voxa-action]") ?? find("[data-pm-gesture-zone]") ?? find("canvas");
      };
      const surface = !start ? action() : explicit
        ? markers.map(find).find(Boolean)
        : Array.from(document.querySelectorAll("button,[role=button]")).find(
            (el) =>
              visible(el) &&
              /^(start|play|begin)\b/i.test((el.getAttribute("aria-label") || el.textContent || "").trim()),
          ) ?? find("canvas");
      if (!surface || !visible(surface)) return null;
      const rect = surface.getBoundingClientRect();
      let x = origin?.x ?? rect.x + rect.width / 2;
      let y = origin?.y ?? rect.y + rect.height / 2;
      if (contact.projection) {
        type Hook = { getInteractiveScreenTargets(): Array<{ id: string; visible: boolean; x: number; y: number }> };
        const hook = (window as Window & { __PRESSMAKE__?: Hook }).__PRESSMAKE__;
        const projected = hook?.getInteractiveScreenTargets().find((p) => p.id === contact.projection && p.visible);
        if (!projected) return null;
        ({ x, y } = projected);
      }
      return (absolute?: ProbeTarget) => {
        const px = Math.floor(absolute?.x ?? x);
        const py = Math.floor(absolute?.y ?? y);
        const bounds = surface.getBoundingClientRect();
        if (!visible(surface) || !(px >= bounds.left && px < bounds.right && py >= bounds.top && py < bounds.bottom)) return null;
        const hit = document.elementFromPoint(px, py);
        if (!hit || !surface.contains(hit) || hit.closest(":disabled,[aria-disabled=true],[inert]")) return null;
        if (!start && surface.matches(actions) && hit.closest(actions) !== surface) return null;
        return { x: px, y: py };
      };
    },
    { start, contact },
  );
}

export async function waitForStart(page: Page, child: Frame, input: ProbeInput) {
  const wait = async () => {
    let advanced = 0;
    while (true) {
      const target = await bindContact(child, true, { from: input.start });
      try {
        if (await target.evaluate(resolve => resolve?.())) return;
      } finally {
        await target.dispose();
      }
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
    const targets = await Promise.all(contacts.map(contact => bindContact(child, start, contact)));
    const origins: ProbeTarget[] = [];
    async function positions(i: number) {
      const points = [];
      for (const [index, contact] of contacts.entries()) {
        const origin = origins[index];
        const point = await targets[index]!.evaluate(
          (resolve, position) => resolve?.(position),
          origin && moves ? {
            x: origin.x + ((contact.to ? width * contact.to.x - origin.x : (contact.offset?.x ?? 0)) * i) / moves,
            y: origin.y + ((contact.to ? height * contact.to.y - origin.y : (contact.offset?.y ?? 0)) * i) / moves,
          } : origin,
        );
        requireProbe(point && point.x >= 0 && point.x < width && point.y >= 0 && point.y < height, "BLOCKED_INPUT");
        if (!origin) origins.push(point);
        points.push({ ...point, id: index + 1 });
      }
      return points;
    }
    let first: ProbeTarget | undefined;
    let session: CDPSession | undefined;
    const pressed: string[] = [];
    try {
      const initial = await positions(0);
      first = initial[0];
      pointers += contacts.length;
      if (contacts.length === 2) {
        requireProbe(initial[0]!.x !== initial[1]!.x || initial[0]!.y !== initial[1]!.y, "BLOCKED_INPUT");
        dual++;
      }
      moved += contacts.filter((contact) => contact.to || contact.offset).length;
      session = mobile && first ? await page.context().newCDPSession(page) : undefined;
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
      // Implicit touch capture can still deliver pointerup through a late overlay.
      if (contacts.length === 2) await positions(moves);
    } finally {
      for (const key of pressed.reverse()) await page.keyboard.up(key);
      if (session) {
        try {
          await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        } finally {
          await session.detach();
        }
      } else if (!mobile && first) await page.mouse.up();
      await Promise.all(targets.map(target => target.dispose()));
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
      after.cancelled === before.cancelled &&
      after.dual === before.dual + dual &&
      after.moved >= before.moved + moved &&
      after.key === before.key + keys &&
      after.keyUp === before.keyUp + keys,
  };
}

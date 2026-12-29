import type { Frame, Page } from "playwright-core";
import { decodeStandardPngRgba, sha256Hex } from "@pressmake/protocol/node";
import {
  checkPolicies, requireProbe, Unverifiable, type InputEvidence, type ProbeInput, type Simulation,
} from "./policy.js";

interface Observer {
  input(): {
    touch: number; mouse: number; key: number; keyUp: number;
    released: number; cancelled: number; moved: number; dual: number;
  };
  media(): { audible: boolean; playing: boolean };
}

declare global {
  interface Window { readonly __voxaObserver: Observer }
}

// Install before the first game script. No privileged bridge, event injection or
// simulation writes. Fix only the ambient PRNG for same-seed paired comparisons.
export function installObservers() {
  if (window === window.parent) return;
  let seed = 0x12345678;
  Math.random = () => ((seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 4294967296);
  const count = { touch: 0, mouse: 0, key: 0, keyUp: 0, released: 0, cancelled: 0, moved: 0, dual: 0 };
  const held = new Map<number, boolean>();
  addEventListener("pointerdown", event => {
    if (!event.isTrusted) return;
    if (event.pointerType === "touch") count.touch++;
    if (event.pointerType === "mouse") count.mouse++;
    held.set(event.pointerId, false);
    if (event.pointerType === "touch" && held.size === 2) count.dual++;
  }, true);
  addEventListener("pointermove", event => {
    if (!event.isTrusted || held.get(event.pointerId) !== false) return;
    held.set(event.pointerId, true);
    count.moved++;
  }, true);
  addEventListener("pointercancel", event => {
    if (event.isTrusted && held.delete(event.pointerId)) count.cancelled++;
  }, true);
  addEventListener("pointerup", event => {
    if (event.isTrusted && held.delete(event.pointerId)) count.released++;
  }, true);
  addEventListener("keyup", event => {
    if (event.isTrusted) count.keyUp++;
  }, true);
  addEventListener("keydown", event => {
    if (event.isTrusted && !event.repeat) count.key++;
  }, true);

  // Also cover detached new Audio() elements. Latch short bursts between samples.
  const media = new Set<HTMLMediaElement>();
  let leak = false;
  const sample = () => {
    let playing = false;
    for (const item of media) {
      if (item.paused || item.ended) continue;
      playing = true;
      if (!item.muted && item.volume > 0) leak = true;
    }
    return { audible: leak, playing };
  };
  const track = (item: HTMLMediaElement) => {
    if (media.has(item)) return;
    media.add(item);
    for (const name of ["playing", "volumechange", "pause"]) item.addEventListener(name, sample);
  };
  document.addEventListener("play", event => {
    if (event.target instanceof HTMLMediaElement) track(event.target);
    sample();
  }, true);
  const play = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () {
    track(this);
    const promise = play.call(this);
    sample();
    return promise;
  };
  Object.defineProperty(window, "__voxaObserver", {
    value: Object.freeze({ input: () => ({ ...count }), media: sample }),
  });
  for (const name of ["RTCPeerConnection", "webkitRTCPeerConnection"]) {
    Object.defineProperty(window, name, { value: undefined });
  }
}

// CDP observes contexts independently of SDK reports. A running audio graph
// with unknown gain is not proof of silence. Require suspension while paused.
export async function monitorBrowser(page: Page, onPolicyViolation: () => void) {
  const cdp = await page.context().newCDPSession(page);
  // A CSP denial can occur before Playwright sees a network request.
  cdp.on("Audits.issueAdded", ({ issue }) => {
    if (issue.code === "ContentSecurityPolicyIssue") onPolicyViolation();
  });
  await cdp.send("Audits.enable");
  const active = new Map<string, string>();
  let monitoring = false;
  let leak = false;
  const update = ({ context }: { context: { contextId: string; contextType: string; contextState: string } }) => {
    if (context.contextType !== "realtime") return;
    if (context.contextState === "closed") active.delete(context.contextId);
    else active.set(context.contextId, context.contextState);
    if (monitoring && context.contextState === "running") leak = true;
  };
  cdp.on("WebAudio.contextCreated", update);
  cdp.on("WebAudio.contextChanged", update);
  cdp.on("WebAudio.contextWillBeDestroyed", event => active.delete(event.contextId));
  await cdp.send("WebAudio.enable");
  return {
    observe() {
      monitoring = true;
      if ([...active.values()].includes("running")) leak = true;
    },
    async sample(child: Frame) {
      const media = await child.evaluate(() => window.__voxaObserver.media());
      return { audible: media.audible || leak, disposed: !media.playing && active.size === 0 };
    },
  };
}

export async function capture(page: Page, child: Frame, input: ProbeInput) {
  const { width, height } = checkPolicies[input.policy];
  const box = await page.locator("iframe").boundingBox();
  const viewport = await child.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  requireProbe(box && box.x === 0 && box.y === 0 && box.width === width && box.height === height
    && viewport.width === width && viewport.height === height, "VIEWPORT_MISMATCH");
  const png = await page.screenshot({ scale: "css" });
  const { pixels, channels, ...size } = decodeStandardPngRgba(png);
  requireProbe(size.width === width && size.height === height, "CAPTURE_SIZE_MISMATCH");
  let lit = 0;
  let varied = 0;
  for (let i = 0; i < pixels.length; i += channels) {
    if (Math.max(pixels[i]!, pixels[i + 1]!, pixels[i + 2]!) > 16) lit++;
    if (Math.abs(pixels[i]! - pixels[0]!) + Math.abs(pixels[i + 1]! - pixels[1]!)
      + Math.abs(pixels[i + 2]! - pixels[2]!) > 24) varied++;
  }
  requireProbe(lit > width * height * 0.001 && varied > 64, "BLANK_FRAME");
  return { viewport, digest: sha256Hex(pixels), pngDigest: sha256Hex(png), pixels, channels };
}

export type Capture = Awaited<ReturnType<typeof capture>>;
export type Step = { before: Capture; after: Capture; inputObserved: boolean; hitTarget: boolean };

// Count by RGB pixel, ignoring alpha and low-bit raster noise. For input
// evidence keep the stronger original contrast requirement as well.
function difference(a: Capture, b: Capture, input = false) {
  const { width, height } = a.viewport;
  const { pixels, channels } = a;
  const reference = b.pixels;
  requireProbe(width === b.viewport.width && height === b.viewport.height
    && channels === b.channels && reference.length === pixels.length
    && pixels.length === width * height * channels, "CAPTURE_SIZE_MISMATCH");
  if (a.digest === b.digest) return null;
  // A small, solid HUD update can fit below the sparse-noise budget.
  // Track consecutive rows with an eight-pixel horizontal run at each x.
  const rows = new Uint16Array(width);
  let run = 0, solidPatch = false;
  let left = width, top = height, right = -1, bottom = -1, count = 0;
  for (let i = 0, pixel = 0; i < pixels.length; i += channels, pixel++) {
    const r = Math.abs(pixels[i]! - reference[i]!);
    const g = Math.abs(pixels[i + 1]! - reference[i + 1]!);
    const blue = Math.abs(pixels[i + 2]! - reference[i + 2]!);
    const strong = r + g + blue > 32;
    const x = pixel % width;
    if (!input && !solidPatch) {
      run = strong ? (x === 0 ? 1 : run + 1) : 0;
      rows[x] = run >= 8 ? rows[x]! + 1 : 0;
      solidPatch = rows[x]! >= 8;
    }
    if (input ? !strong : Math.max(r, g, blue) <= 4) continue;
    const y = Math.floor(pixel / width);
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x);
    bottom = Math.max(bottom, y);
    count++;
  }
  return count ? { left, top, right, bottom, count, solidPatch } : null;
}

export function diffBox(a: Capture, b: Capture) {
  return difference(a, b);
}

export function compare(step: Step, control: Step): InputEvidence {
  return {
    before: step.before.digest, controlBefore: control.before.digest,
    after: step.after.digest, controlAfter: control.after.digest,
    hitTarget: step.hitTarget, inputObserved: step.inputObserved,
    baselinePixels: diffBox(step.before, control.before)?.count ?? 0,
    changedPixels: difference(step.after, control.after, true)?.count ?? 0,
    motionPixels: difference(step.before, step.after, true)?.count ?? 0,
  };
}

export async function simulation(child: Frame): Promise<Simulation> {
  const sample = await child.evaluate(async () => {
    type State = { tick?: number; score?: number; dtMs?: number; metrics?: { score?: number; dtMs?: number } };
    const hook = (window as Window & { __PRESSMAKE__?: { getSnapshot(): State } }).__PRESSMAKE__;
    const state = await hook?.getSnapshot();
    return {
      tick: state?.tick, score: state?.metrics?.score ?? state?.score ?? null,
      dtMs: state?.dtMs ?? state?.metrics?.dtMs ?? null,
    };
  });
  if (sample.tick === undefined || !Number.isSafeInteger(sample.tick) || sample.tick < 0
    || (sample.score !== null && !Number.isFinite(sample.score))
    || (sample.dtMs !== null && (!Number.isFinite(sample.dtMs) || sample.dtMs < 0))) {
    throw new Unverifiable("MISSING_SIMULATION_CLOCK");
  }
  return { ...sample, tick: sample.tick };
}

export async function setHidden(child: Frame, hidden: boolean) {
  // Chromium does not propagate CSS iframe visibility to the Page Visibility
  // API. Exercise background handlers explicitly as well as hiding the frame.
  await child.evaluate(value => {
    for (const key of ["hidden", "visibilityState"]) Reflect.deleteProperty(document, key);
    if (value) Object.defineProperties(document, {
      hidden: { value: true, configurable: true },
      visibilityState: { value: "hidden", configurable: true },
    });
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);
}

// Local diagnostics only. Never serialized into a checker output or receipt.
export function describeFrame(child: Frame) {
  return child.evaluate(() => {
    const name = (el: Element) => el.tagName + "#" + el.id + "." + el.getAttribute("class");
    return {
      now: performance.now(),
      visible: Array.from(document.querySelectorAll("body *"))
        .filter(el => el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }))
        .map(el => ({ name: name(el), rect: el.getBoundingClientRect().toJSON() })),
      animations: document.getAnimations().map(a => ({
        name: a instanceof CSSAnimation ? a.animationName : a instanceof CSSTransition ? a.transitionProperty : a.id,
        target: a.effect instanceof KeyframeEffect && a.effect.target ? name(a.effect.target) : null,
        state: a.playState, time: String(a.currentTime), pending: a.pending,
      })),
    };
  });
}

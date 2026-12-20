import type { Frame, Page } from "playwright-core";
import { decodeStandardPngRgba, sha256Hex } from "@pressmake/protocol/node";
import {
  checkPolicies, requireProbe, Unverifiable, type InputEvidence, type ProbeInput, type Simulation,
} from "./policy.js";

interface Observer {
  input(): { touch: number; mouse: number; key: number };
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
  const count = { touch: 0, mouse: 0, key: 0 };
  addEventListener("pointerdown", event => {
    if (!event.isTrusted) return;
    if (event.pointerType === "touch") count.touch++;
    if (event.pointerType === "mouse") count.mouse++;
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
  const { pixels, channels, ...size } = decodeStandardPngRgba(await page.screenshot({ scale: "css" }));
  requireProbe(size.width === width && size.height === height, "CAPTURE_SIZE_MISMATCH");
  let lit = 0;
  let varied = 0;
  for (let i = 0; i < pixels.length; i += channels) {
    if (Math.max(pixels[i]!, pixels[i + 1]!, pixels[i + 2]!) > 16) lit++;
    if (Math.abs(pixels[i]! - pixels[0]!) + Math.abs(pixels[i + 1]! - pixels[1]!)
      + Math.abs(pixels[i + 2]! - pixels[2]!) > 24) varied++;
  }
  requireProbe(lit > width * height * 0.001 && varied > 64, "BLANK_FRAME");
  return { viewport, digest: sha256Hex(pixels), pixels, channels };
}

export type Capture = Awaited<ReturnType<typeof capture>>;
export type Step = { before: Capture; after: Capture; inputObserved: boolean; hitTarget: boolean };

export function compare(step: Step, control: Step): InputEvidence {
  const { pixels, channels } = step.after;
  const reference = control.after.pixels;
  requireProbe(reference.length === pixels.length && channels === control.after.channels, "CAPTURE_SIZE_MISMATCH");
  let changedPixels = 0;
  for (let i = 0; i < pixels.length; i += channels) {
    if (Math.abs(pixels[i]! - reference[i]!) + Math.abs(pixels[i + 1]! - reference[i + 1]!)
      + Math.abs(pixels[i + 2]! - reference[i + 2]!) > 32) changedPixels++;
  }
  return {
    before: step.before.digest, controlBefore: control.before.digest,
    after: step.after.digest, controlAfter: control.after.digest,
    hitTarget: step.hitTarget, inputObserved: step.inputObserved, changedPixels,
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

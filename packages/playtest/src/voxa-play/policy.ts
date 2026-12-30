import { probePlan } from "./plans.js";
import type { PlayDeclarations } from "@pressmake/protocol/play";

export const checkPolicies = {
  publish_boot: { purpose: "boot", deviceProfile: "desktop_pointer", width: 1280, height: 720 },
  feed_desktop: { purpose: "play", deviceProfile: "desktop_pointer", width: 1280, height: 720 },
  feed_portrait: { purpose: "play", deviceProfile: "touch_portrait", width: 390, height: 844 },
  feed_landscape: { purpose: "play", deviceProfile: "touch_landscape", width: 844, height: 390 },
} as const;
export type CheckPolicy = keyof typeof checkPolicies;
export type ProbeTarget = { x: number; y: number };
// Marker values, never arbitrary CSS or instructions from the game.
type ProbeContact = ProbeTarget & { control?: string };
export type ProbeAction = ProbeContact & {
  dragTo?: ProbeTarget | undefined;
  second?: ProbeContact | undefined;
  secondTo?: ProbeTarget | undefined;
  holdMs?: number | undefined;
  key?: string | undefined;
};

export interface PlayCheckInput {
  readonly artifactDigest: string;
  readonly challenge: string;
  readonly policyVersion: string;
  readonly deviceProfile: string;
  readonly declarations: PlayDeclarations;
}

export interface ProbeInput extends PlayCheckInput {
  readonly policy: CheckPolicy;
  readonly releaseId: string;
  // Supplied only by the checker after inspecting the browser, never by the game.
  readonly softwareRendering?: boolean;
  // Normalized targets are trusted test instructions. Never execute manifest prose.
  readonly start?: ProbeTarget;
  readonly action?: ProbeAction;
}

export class ProbeFailure extends Error {}
export class Unverifiable extends Error {}

export function requireProbe(condition: unknown, code: string): asserts condition {
  if (!condition) throw new ProbeFailure(code);
}

export function checkCapabilities(input: ProbeInput) {
  const profile = checkPolicies[input.policy];
  requireProbe(profile.deviceProfile === input.deviceProfile, "PROFILE_MISMATCH");
  if (profile.purpose === "boot") return;
  const { declarations: d } = input;
  requireProbe(d.audio.supportsMute && d.lifecycle.pause && d.lifecycle.resume && d.lifecycle.teardown,
    "MISSING_LIFECYCLE");
  requireProbe(d.minViewport.width <= profile.width && d.minViewport.height <= profile.height
    && (d.viewportMode === "responsive" || d.viewportMode === (profile.width < profile.height ? "portrait" : "landscape")),
  "INCOMPATIBLE_VIEWPORT");
  const mobile = profile.deviceProfile !== "desktop_pointer";
  const groups = d.inputCapabilities.filter(g => g.devices.every(device =>
    mobile ? device === "touch" : device === "pointer" || device === "keyboard"));
  requireProbe(groups.length, "INCOMPATIBLE_INPUT");
  const { strokes } = probePlan(input);
  const dual = strokes.some(s => s.second);
  const keyboard = strokes.some(s => s.keys?.length);
  const drag = strokes.some(s => [s.primary, s.second].some(c => c?.offset ||
    (c?.from && c.to && (c.from.x !== c.to.x || c.from.y !== c.to.y))));
  const hold = strokes.some(s => s.primary && s.ms >= 160);
  const pinch = strokes.some(({ primary: a, second: b }) => {
    if (!a?.from || !b?.from || !a.to || !b.to) return false;
    const distance = (u: ProbeTarget, v: ProbeTarget) =>
      Math.hypot((u.x - v.x) * profile.width, (u.y - v.y) * profile.height);
    return Math.abs(distance(a.from, b.from) - distance(a.to, b.to)) >= 16;
  });
  // START always uses a real primary contact, including hybrid desktop paths.
  if (!groups.some(g => mobile
    ? g.touchPoints === (dual ? 2 : 1) && !keyboard
      && g.gestures.every(value => value === "tap" || (value === "drag" && drag)
        || (value === "hold" && hold) || (value === "pinch" && pinch))
    : g.devices.includes("pointer") && g.devices.includes("keyboard") === keyboard && !dual)) {
    throw new Unverifiable("UNSUPPORTED_INPUT_PATH");
  }
}

export interface BootEvidence {
  viewport: { width: number; height: number };
  reported: { width: number; height: number };
  frameDigest: string;
  nonBlank: boolean;
}

export interface InputEvidence {
  hitTarget: boolean;
  inputObserved: boolean;
  before: string;
  controlBefore: string;
  after: string;
  controlAfter: string;
  baselinePixels: number;
  changedPixels: number;
  motionPixels: number;
}

export interface Simulation {
  tick: number;
  score: number | null;
  dtMs: number | null;
}

export interface FeedEvidence {
  start: InputEvidence;
  action: InputEvidence;
  audioState: "muted" | "none" | "audible" | "blocked";
  hidden: boolean;
  audible: boolean;
  paused: Simulation;
  held: Simulation;
  resumed: Simulation;
  pauseFrame: string;
  heldFrame: string;
  pauseChangedPixels: number;
  pauseSolidPatch: boolean;
  disposed: boolean;
}

export interface ProbeEvidence {
  boot: BootEvidence;
  feed?: FeedEvidence | undefined;
  pageErrors: number;
  missingAssets: number;
  blockedRequests: number;
}

// Re-evaluated in the trusted outer process after parsing the supervisor output.
export function verifyEvidence(input: ProbeInput, evidence: ProbeEvidence) {
  checkCapabilities(input);
  const { boot, feed } = evidence;
  const profile = checkPolicies[input.policy];
  requireProbe([boot.viewport, boot.reported].every(v => v.width === profile.width && v.height === profile.height),
    "VIEWPORT_MISMATCH");
  requireProbe(boot.nonBlank && boot.frameDigest, "BLANK_FRAME");
  requireProbe(evidence.pageErrors === 0 && evidence.missingAssets === 0 && evidence.blockedRequests === 0,
    "PAGE_OR_RESOURCE_ERROR");
  if (profile.purpose === "boot") return;
  requireProbe(feed, "MISSING_FEED_PROBES");
  const area = profile.width * profile.height;
  const validCount = (n: number) => Number.isSafeInteger(n) && n >= 0 && n <= area;
  for (const step of [feed.start, feed.action]) {
    requireProbe(step.hitTarget && step.inputObserved, "BLOCKED_INPUT");
    const baseline = step.baselinePixels;
    if (!validCount(baseline) || baseline * 200 >= area || (step.before === step.controlBefore && baseline !== 0)) {
      throw new Unverifiable("UNMATCHED_CONTROL");
    }
    // Both the paired delta and the treatment's own motion must clear the
    // measured noise floor. A movie can move without responding to input.
    const minimum = Math.max(baseline + 16, baseline * 2);
    requireProbe(step.after !== step.controlAfter && step.before !== step.after
      && validCount(step.changedPixels) && step.changedPixels >= minimum
      && validCount(step.motionPixels) && step.motionPixels >= minimum,
      "NO_INPUT_DELTA");
  }
  requireProbe(feed.hidden && !feed.audible && (feed.audioState === "muted"
    || (feed.audioState === "none" && !input.declarations.audio.required)), "AUDIO_LEAK");
  requireProbe(feed.paused.tick === feed.held.tick && feed.paused.score === feed.held.score
    && feed.pauseSolidPatch === false && validCount(feed.pauseChangedPixels) && feed.pauseChangedPixels * 400 < area
    && (feed.pauseFrame !== feed.heldFrame || feed.pauseChangedPixels === 0), "PAUSE_DRIFT");
  // Run exactly 64 ms after resuming. Allow up to 240 Hz plus one display frame.
  const ticks = feed.resumed.tick - feed.held.tick;
  requireProbe(ticks > 0 && ticks <= 17 && (feed.resumed.dtMs === null || feed.resumed.dtMs <= 64),
    "RESUME_DRIFT");
  requireProbe(feed.disposed, "TEARDOWN_FAILED");
}

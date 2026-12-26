import type { BuiltArtifact } from "@pressmake/protocol";
import type { Browser, Frame, Page } from "playwright-core";
import { startSealedArtifactServer } from "../server.js";
import { probePlan } from "./plans.js";
import { deliver, waitForStart } from "./input.js";
import { mount, prepareContext, renderTimeout, withDeadline, type Mount } from "./mount.js";
import { capture, compare, describeFrame, diffBox, installObservers, monitorBrowser, setHidden, simulation, type Step } from "./observe.js";
import {
  checkCapabilities, checkPolicies, requireProbe, verifyEvidence,
  type FeedEvidence, type ProbeEvidence, type ProbeInput,
} from "./policy.js";

export * from "./policy.js";
export { flagshipDigests } from "./plans.js";

// Chromium's partial tile raster can round antialiased HUD edges differently
// after an iframe is revealed. Rasterize whole tiles for exact pixel evidence.
// This leaves the GPU, WebGL, page clocks and every comparison enabled.
export const voxaPlayChromiumArgs = ["--disable-partial-raster"] as const;

async function exercise(page: Page, game: Mount, input: ProbeInput, which: "start" | "action", act: boolean): Promise<Step> {
  if (which === "start") await waitForStart(page, game.child, input);
  else {
    const { setup, countdown } = probePlan(input);
    if (setup) {
      const prepared = await deliver(page, game.child, input, "setup", true);
      requireProbe(prepared.hitTarget && prepared.inputObserved, "BLOCKED_INPUT");
    }
    if (countdown) await page.clock.runFor(countdown);
  }
  // CSS transitions use the compositor clock, independently of page.clock.
  // Wait only for finite entry transitions. Never alter animations or pause time.
  await withDeadline(game.child.evaluate(async () => {
    await document.fonts.ready;
    const transitions = document.getAnimations().filter(a =>
      a.playState === "running" && Number(a.effect?.getComputedTiming().endTime) <= 1000);
    await Promise.allSettled(transitions.map(a => a.finished));
  }), renderTimeout(input), "TIMEOUT_TRANSITION");
  const before = await capture(page, game.child, input);
  const request = which === "start" ? await game.send("START", { mode: "title" }) : undefined;
  // Let START grant ownership without synthesizing a click or dismissing the title.
  await page.clock.runFor(32);
  const delivery = await deliver(page, game.child, input, which, act);
  await page.clock.runFor(128);
  if (request && act) await game.receive("STARTED", request);
  const after = await capture(page, game.child, input);
  return { before, after, ...delivery };
}

type Diagnostics = (data: unknown) => Promise<void>;

async function lifecycle(page: Page, game: Mount, input: ProbeInput, audio: Awaited<ReturnType<typeof monitorBrowser>>, diagnostics?: Diagnostics) {
  const child = game.child;
  const state = await game.receive("AUDIO_STATE", await game.send("SET_MUTED", { muted: true }));
  audio.observe();
  await game.receive("PAUSED", await game.send("PAUSE", {}));
  const snapshot = () => withDeadline(simulation(child), renderTimeout(input), "TIMEOUT_SNAPSHOT");
  const paused = await snapshot();
  const initial = await capture(page, child, input);
  const pauseFrame = initial.digest;
  const samples: unknown[] = [];
  const record = async (phase: string, state: typeof paused, frame: typeof initial) => {
    samples.push({ phase, ...state, frameSha256: frame.digest, pngSha256: frame.pngDigest, diff: diffBox(initial, frame), ...await describeFrame(child) });
  };
  if (diagnostics) await record("paused", paused, initial);
  // Leave JS and clocks running. Freezing the browser would mask a broken PAUSE.
  await page.clock.runFor(256);
  if (diagnostics) await record("pause-only", await snapshot(), await capture(page, child, input));
  const hidden = await page.locator("iframe").evaluate(element => {
    element.style.visibility = "hidden";
    return !element.checkVisibility({ checkVisibilityCSS: true });
  });
  await setHidden(child, true);
  await page.clock.runFor(768);
  await page.waitForTimeout(100);
  const silence = await audio.sample(child);
  await page.locator("iframe").evaluate(element => { element.style.visibility = "visible"; });
  await setHidden(child, false);
  const held = await snapshot();
  const heldCapture = await capture(page, child, input);
  const heldFrame = heldCapture.digest;
  const pauseDiff = diffBox(initial, heldCapture);
  if (diagnostics) await record("pause+hidden", held, heldCapture);
  await game.receive("RESUMED", await game.send("RESUME", {}));
  await page.clock.runFor(64);
  const resumed = await snapshot();
  // Drain the resumed software frame before measuring TEARDOWN. Otherwise
  // queued GPU work can consume the entire disposal deadline.
  if (input.softwareRendering && !diagnostics) await capture(page, child, input);
  if (diagnostics) {
    await record("resume", resumed, await capture(page, child, input));
    await diagnostics(samples);
  }
  await game.receive("DISPOSED", await game.send("TEARDOWN", {}));
  const retained = await child.evaluate(() => "__PRESSMAKE__" in window);
  const stopped = retained ? await snapshot() : undefined;
  await page.clock.runFor(128);
  const final = await audio.sample(child);
  const later = retained ? await snapshot() : undefined;
  return {
    audioState: state.payload.state, hidden, audible: silence.audible || final.audible,
    paused, held, resumed, pauseFrame, heldFrame,
    pauseChangedPixels: pauseDiff?.count ?? 0, pauseSolidPatch: pauseDiff?.solidPatch ?? false,
    disposed: final.disposed && stopped?.tick === later?.tick && stopped?.score === later?.score,
  };
}

type Visit = <T>(run: (page: Page, game: Mount, audio: Awaited<ReturnType<typeof monitorBrowser>>) => Promise<T>) => Promise<T>;

async function withVisits<T>(browser: Browser, artifact: BuiltArtifact, input: ProbeInput,
  inspectRenderer: (() => Promise<void>) | undefined, run: (visit: Visit) => Promise<T>) {
  checkCapabilities(input);
  requireProbe(input.artifactDigest === artifact.artifactDigestHex, "ARTIFACT_MISMATCH");
  const { width, height, deviceProfile } = checkPolicies[input.policy];
  const mobile = deviceProfile !== "desktop_pointer";
  const faults = { pageErrors: 0, missingAssets: 0, blockedRequests: 0 };
  const server = await startSealedArtifactServer(artifact, { mode: "playtest", bindHost: "127.0.0.1", trackArtifactChanges: true });
  const parent = "http://127.0.0.1:" + (server.port === 18080 ? 18081 : 18080);
  const entry = server.baseUrl + "/" + artifact.manifest.entry;

  async function visit<T>(run: (page: Page, game: Mount, audio: Awaited<ReturnType<typeof monitorBrowser>>) => Promise<T>) {
    const context = await browser.newContext({
      viewport: { width, height }, screen: { width, height }, isMobile: mobile,
      deviceScaleFactor: 1, hasTouch: mobile, serviceWorkers: "block", acceptDownloads: false,
    });
    try {
      await prepareContext(context, parent, entry, faults);
      const page = await context.newPage();
      const audio = await monitorBrowser(page, () => faults.blockedRequests++);
      await page.addInitScript(installObservers);
      const game = await mount(page, input, parent, entry, artifact.manifest.files.length > 1);
      await inspectRenderer?.();
      requireProbe(game.reported.width === width && game.reported.height === height, "VIEWPORT_MISMATCH");
      const result = await run(page, game, audio);
      await game.close();
      return result;
    } catch (error) {
      requireProbe(!faults.pageErrors && !(error instanceof Error && error.message.startsWith("clock.runFor:")),
        "PAGE_OR_RESOURCE_ERROR");
      throw error;
    } finally {
      await context.close();
    }
  }

  try {
    const result = await run(visit);
    faults.blockedRequests += server.getBlockedEgress().length;
    return {result, faults};
  } finally {
    await server.close();
  }
}

// Private diagnostics use a fresh context and the same sealed mount, observers,
// actual start gesture and sandbox inspection. Never reuse their measurements
// for the independent feed comparison.
export async function withStartedVoxaPlayGame<T>(browser: Browser, artifact: BuiltArtifact, input: ProbeInput,
  inspectRenderer: () => Promise<void>, run: (page: Page, child: Frame) => Promise<T>) {
  const {result, faults} = await withVisits(browser, artifact, input, inspectRenderer, visit =>
    visit(async (page, game) => {
      const start = await exercise(page, game, input, "start", true);
      requireProbe(start.hitTarget && start.inputObserved, "BLOCKED_INPUT");
      return withDeadline(run(page, game.child), renderTimeout(input), "TIMEOUT_SNAPSHOT");
    }));
  requireProbe(!faults.pageErrors && !faults.missingAssets && !faults.blockedRequests, "PAGE_OR_RESOURCE_ERROR");
  return result;
}

// This function returns measurements only. Browser creation, OS sandbox proof,
// isolation enforcement and receipt issuance belong to the independent runner.
export async function collectVoxaPlayEvidence(
  browser: Browser, artifact: BuiltArtifact, input: ProbeInput, inspectRenderer?: () => Promise<void>,
  diagnostics?: Diagnostics,
): Promise<ProbeEvidence> {
  const { purpose } = checkPolicies[input.policy];
  const {result, faults} = await withVisits(browser, artifact, input, inspectRenderer, async visit => {
    const startControl = purpose === "play" ? await visit(async (page, game) => {
      await capture(page, game.child, input);
      return exercise(page, game, input, "start", false);
    }) : null;
    const actionControl = purpose === "play" ? await visit(async (page, game) => {
      await capture(page, game.child, input);
      await exercise(page, game, input, "start", true);
      return exercise(page, game, input, "action", false);
    }) : null;
    let feed: FeedEvidence | undefined;
    const boot = await visit(async (page, game, audio) => {
      const first = await capture(page, game.child, input);
      if (startControl && actionControl) {
        const title = await exercise(page, game, input, "start", true);
        const start = compare(title, startControl);
        const played = await exercise(page, game, input, "action", true);
        const action = compare(played, actionControl);
        feed = { start, action, ...await lifecycle(page, game, input, audio, diagnostics && (phases => diagnostics({
          start, action, titleDiff: diffBox(title.before, startControl.before),
          beforeDiff: diffBox(played.before, actionControl.before), phases,
        }))) };
      } else {
        await page.clock.runFor(256);
        await capture(page, game.child, input);
      }
      return { viewport: first.viewport, reported: game.reported, frameDigest: first.digest, nonBlank: true };
    });
    return { boot, ...(feed ? { feed } : {}) };
  });
  const evidence = { ...result, ...faults };
  verifyEvidence(input, evidence);
  return evidence;
}

import type { BuiltArtifact } from "@pressmake/protocol";
import type { Browser, Page } from "playwright-core";
import { startSealedArtifactServer } from "../server.js";
import { deliver } from "./input.js";
import { mount, prepareContext, withDeadline, type Mount } from "./mount.js";
import { capture, compare, installObservers, monitorBrowser, setHidden, simulation, type Step } from "./observe.js";
import {
  checkCapabilities, checkPolicies, requireProbe, verifyEvidence,
  type FeedEvidence, type ProbeEvidence, type ProbeInput,
} from "./policy.js";

export * from "./policy.js";

async function exercise(page: Page, game: Mount, input: ProbeInput, which: "start" | "action", act: boolean): Promise<Step> {
  const before = await capture(page, game.child, input);
  const request = which === "start" ? await game.send("START", { mode: "title" }) : undefined;
  // Let START grant ownership without synthesizing a click or dismissing the title.
  await page.clock.runFor(32);
  const delivery = act ? await deliver(page, game.child, input, which) : { inputObserved: false, hitTarget: false };
  await page.clock.runFor(128);
  if (request && act) await game.receive("STARTED", request);
  const after = await capture(page, game.child, input);
  return { before, after, ...delivery };
}

async function lifecycle(page: Page, game: Mount, input: ProbeInput, audio: Awaited<ReturnType<typeof monitorBrowser>>) {
  const child = game.child;
  const state = await game.receive("AUDIO_STATE", await game.send("SET_MUTED", { muted: true }));
  audio.observe();
  await game.receive("PAUSED", await game.send("PAUSE", {}));
  const snapshot = () => withDeadline(simulation(child), input.declarations.lifecycle.timeoutMs, "TIMEOUT_SNAPSHOT");
  const paused = await snapshot();
  const pauseFrame = (await capture(page, child, input)).digest;
  // Leave JS and clocks running. Freezing the browser would mask a broken PAUSE.
  await page.clock.runFor(256);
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
  const heldFrame = (await capture(page, child, input)).digest;
  await game.receive("RESUMED", await game.send("RESUME", {}));
  await page.clock.runFor(64);
  const resumed = await snapshot();
  await game.receive("DISPOSED", await game.send("TEARDOWN", {}));
  const retained = await child.evaluate(() => "__PRESSMAKE__" in window);
  const stopped = retained ? await snapshot() : undefined;
  await page.clock.runFor(128);
  const final = await audio.sample(child);
  const later = retained ? await snapshot() : undefined;
  return {
    audioState: state.payload.state, hidden, audible: silence.audible || final.audible,
    paused, held, resumed, pauseFrame, heldFrame,
    disposed: final.disposed && stopped?.tick === later?.tick && stopped?.score === later?.score,
  };
}

// This function returns measurements only. Browser creation, OS sandbox proof,
// isolation enforcement and receipt issuance belong to the independent runner.
export async function collectVoxaPlayEvidence(
  browser: Browser, artifact: BuiltArtifact, input: ProbeInput, inspectRenderer?: () => Promise<void>,
): Promise<ProbeEvidence> {
  checkCapabilities(input);
  requireProbe(input.artifactDigest === artifact.artifactDigestHex, "ARTIFACT_MISMATCH");
  const { width, height, purpose, deviceProfile } = checkPolicies[input.policy];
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
      const game = await mount(page, input, parent, entry);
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
    const startControl = purpose === "play" ? await visit((page, game) => exercise(page, game, input, "start", false)) : null;
    const actionControl = purpose === "play" ? await visit(async (page, game) => {
      await exercise(page, game, input, "start", true);
      return exercise(page, game, input, "action", false);
    }) : null;
    let feed: FeedEvidence | undefined;
    const boot = await visit(async (page, game, audio) => {
      const first = await capture(page, game.child, input);
      if (startControl && actionControl) {
        const start = compare(await exercise(page, game, input, "start", true), startControl);
        const action = compare(await exercise(page, game, input, "action", true), actionControl);
        feed = { start, action, ...await lifecycle(page, game, input, audio) };
      } else {
        await page.clock.runFor(256);
        await capture(page, game.child, input);
      }
      return { viewport: first.viewport, reported: game.reported, frameDigest: first.digest, nonBlank: true };
    });
    faults.blockedRequests += server.getBlockedEgress().length;
    const evidence = { boot, ...(feed ? { feed } : {}), ...faults };
    verifyEvidence(input, evidence);
    return evidence;
  } finally {
    await server.close();
  }
}

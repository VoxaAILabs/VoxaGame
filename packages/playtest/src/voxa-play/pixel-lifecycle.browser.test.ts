import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MOBILE_ANTI_ZOOM_GUARD_JS, type BuiltArtifact, type EngineAdapter } from "@pressmake/protocol";
import { decodeStandardPngRgba } from "@pressmake/protocol/node";
import { PlayDeclarationsSchema } from "@pressmake/protocol/play";
import { chromium, type Browser, type BrowserContext, type CDPSession, type Frame, type Page } from "playwright-core";
import { afterAll, beforeAll, expect, it } from "vitest";
import { chromiumPlatformArgs, chromiumRenderingArgs, resolveChromiumBinary } from "../browser.js";
import { startSealedArtifactServer, type SealedArtifactServer } from "../server.js";
import { checkPolicies, collectVoxaPlayEvidence, flagshipDigests, voxaPlayChromiumArgs, type ProbeInput } from "./index.js";
import { mount, prepareContext, type Mount } from "./mount.js";

interface Snapshot {
  phase: string;
  tick: number;
  seed: number;
  metrics: {
    playerX: number; playerY: number; dtMs: number; score: number; speedrunMs: number;
    heroTextureLoaded: boolean; heroTextureKey: string; heroAnimState: string; skylineLoaded: boolean;
  };
  recentEvents: string[];
  objects: Array<{ kind: string; screenBounds?: { x: number; y: number; w: number; h: number } }>;
}
type PixelWindow = Window & { __PRESSMAKE__?: { getSnapshot(): Snapshot } };

let dir: string;
let browser: Browser;
let server: SealedArtifactServer;
let artifact: BuiltArtifact;
let declarations: ProbeInput["declarations"];
let entry: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "pixel-lifecycle-"));
  const url = new URL("../../../engines/phaser-2d/dist/index.js", import.meta.url).href;
  const { Phaser2DEngineAdapter } = await import(url);
  const adapter: EngineAdapter = new Phaser2DEngineAdapter();
  const src = join(dir, "src");
  await adapter.scaffold(src, "pixel-dash", "pixel dash");
  artifact = await adapter.build(src, join(dir, "out"), { timeoutMs: 60_000 });
  declarations = PlayDeclarationsSchema.parse(JSON.parse(await readFile(join(src, "src/voxa-play.json"), "utf8")));
  server = await startSealedArtifactServer(artifact);
  entry = server.baseUrl + "/" + artifact.manifest.entry;
  const { executablePath } = await resolveChromiumBinary();
  browser = await chromium.launch({
    headless: true, ...(executablePath ? { executablePath } : {}),
    args: [...chromiumPlatformArgs(), ...chromiumRenderingArgs(true), ...voxaPlayChromiumArgs],
  });
}, 90_000);

afterAll(async () => {
  await browser?.close();
  await server?.close();
  if (dir) await rm(dir, { recursive: true, force: true });
});

function probe(policy: "feed_desktop" | "feed_portrait" = "feed_desktop"): ProbeInput {
  return {
    policy, policyVersion: "v1", deviceProfile: checkPolicies[policy].deviceProfile,
    declarations, artifactDigest: artifact.artifactDigestHex, releaseId: "release00001",
    challenge: randomBytes(32).toString("base64url"),
  };
}

function snapshot(child: Frame) {
  return child.evaluate(() => (window as PixelWindow).__PRESSMAKE__!.getSnapshot());
}

async function visit(
  test: (page: Page, game: Mount) => Promise<void>,
  intercept?: (context: BrowserContext) => Promise<void>,
) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  const parent = "http://127.0.0.1:" + (server.port === 18080 ? 18081 : 18080);
  const errors: string[] = [];
  try {
    await prepareContext(context, parent, entry, { pageErrors: 0, missingAssets: 0, blockedRequests: 0 });
    await intercept?.(context);
    const page = await context.newPage();
    page.on("pageerror", error => errors.push(error.message));
    // No network-idle wait. The mount helper verifies HELLO, FIRST_FRAME and INPUT_READY.
    const game = await mount(page, probe(), parent, entry, false);
    const start = await game.send("START", { mode: "title" });
    await page.clock.runFor(32);
    await game.child.locator("#btn-start").click({ force: true });
    await game.receive("STARTED", start);
    await test(page, game);
    expect(errors).toEqual([]);
    await game.close();
  } finally {
    await context.close();
  }
}

async function teardown(page: Page, game: Mount, readTick?: () => Promise<number>) {
  // Drain frames queued by runFor before starting the TEARDOWN deadline.
  // A compositor readback leaves the virtual clock and pending requests alone.
  await page.screenshot({ timeout: 30_000 });
  await game.receive("DISPOSED", await game.send("TEARDOWN", {}));
  const disposedTick = await readTick?.();
  expect(await game.child.locator("#phaser-root canvas").count()).toBe(0);
  expect(await game.child.evaluate(() => "__PRESSMAKE__" in window)).toBe(false);
  await page.clock.runFor(64);
  return disposedTick;
}

it("ignores trusted HUD restarts after PAUSED and DISPOSED and replays without RESUME", async () => {
  await visit(async (page, game) => {
    const retained = await game.child.evaluateHandle(() => {
      const hook = (window as PixelWindow).__PRESSMAKE__!;
      let clicks = 0;
      document.addEventListener("click", e => {
        if (e.isTrusted && (e.target as Element).closest("#btn-hud-restart")) clicks++;
      }, true);
      return () => ({ clicks, tick: hook.getSnapshot().tick });
    });
    const restart = game.child.locator("#btn-hud-restart");
    await page.clock.runFor(336);
    // receive() can advance a virtual frame while waiting for a port reply.
    // Measure each freeze from its acknowledgement, before any further input.
    await game.receive("PAUSED", await game.send("PAUSE", {}));
    const paused = await snapshot(game.child);
    expect(paused.tick).toBeGreaterThan(0);
    await restart.click({ force: true });
    await page.keyboard.press("r");
    await page.clock.runFor(128);
    expect(await retained.evaluate(read => read())).toEqual({ clicks: 1, tick: paused.tick });
    await game.receive("REPLAYED", await game.send("REQUEST_REPLAY", { roundId: "round2" }));
    const replay = await snapshot(game.child);
    expect(replay).toMatchObject({ phase: "playing", seed: paused.seed, metrics: { playerX: 90 } });
    await page.keyboard.down("ArrowRight");
    await page.clock.runFor(160);
    await page.keyboard.up("ArrowRight");
    const moved = await snapshot(game.child);
    expect(moved.tick).toBeGreaterThan(replay.tick);
    expect(moved.metrics.playerX).toBeGreaterThan(90);
    const disposedTick = await teardown(page, game, () => retained.evaluate(read => read().tick));
    expect(disposedTick).toBeGreaterThanOrEqual(moved.tick);
    expect(await retained.evaluate(read => read())).toEqual({ clicks: 1, tick: disposedTick });
    await restart.click({ force: true });
    await page.keyboard.press("r");
    await page.clock.runFor(128);
    expect(await retained.evaluate(read => read())).toEqual({ clicks: 2, tick: disposedTick });
    console.log("HUD and replay", { paused: paused.tick, replay: replay.tick, moved: moved.tick, x: moved.metrics.playerX });
    await retained.dispose();
  });
}, 90_000);

const optional = /\/assets\/(?:skyline-bg\.webp|hero-fox-(?:idle-1|run-[0-5]|jump|fall|dash)\.png)$/;

it.each([false, true])("moves before all eleven enhancements arrive and preserves the round (paused=%s)", async paused => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const held = new Set<string>();
  const finished = new Set<string>();
  try {
    await visit(async (page, game) => {
      await expect.poll(() => held.size).toBe(11);
      const initial = await snapshot(game.child);
      await page.keyboard.down("ArrowRight");
      await page.clock.runFor(192);
      const before = await snapshot(game.child);
      expect(before.metrics).toMatchObject({ heroTextureKey: "hero-fox", heroAnimState: "run", skylineLoaded: false });
      expect(before.metrics.playerX).toBeGreaterThan(initial.metrics.playerX);
      if (paused) await game.receive("PAUSED", await game.send("PAUSE", {}));
      const frozen = await snapshot(game.child);
      release();
      await expect.poll(() => finished.size).toBe(11);
      await game.child.waitForLoadState("networkidle");
      if (paused) {
        expect(await snapshot(game.child)).toEqual(frozen);
        await game.receive("RESUMED", await game.send("RESUME", {}));
      }
      await expect.poll(async () => (await snapshot(game.child)).metrics.skylineLoaded).toBe(true);
      const upgraded = await snapshot(game.child);
      expect(upgraded).toEqual({ ...frozen, metrics: { ...frozen.metrics, skylineLoaded: true } });
      await page.clock.runFor(32);
      const visible = await snapshot(game.child);
      expect(visible.metrics.heroTextureKey).toMatch(/^hero-fox-run-[0-5]$/);
      expect(visible.tick).toBeGreaterThanOrEqual(frozen.tick);
      expect(visible.recentEvents).not.toContain("game_restart");
      console.log("Optional images", { count: held.size, initialX: initial.metrics.playerX,
        x: before.metrics.playerX, seed: upgraded.seed, before: frozen.tick, after: upgraded.tick, frame: visible.metrics.heroTextureKey });
      await page.keyboard.up("ArrowRight");
      await teardown(page, game);
    }, async context => {
      context.on("requestfinished", request => {
        if (optional.test(request.url())) finished.add(request.url());
      });
      await context.route(optional, async route => {
        held.add(route.request().url());
        await gate;
        await route.continue();
      });
    });
  } finally {
    release();
  }
}, 90_000);

it("cancels in-flight visual requests when torn down while paused", async () => {
  const pending = new Set<string>();
  const cancelled = new Set<string>();
  await visit(async (page, game) => {
    await expect.poll(() => pending.size).toBe(11);
    await game.receive("PAUSED", await game.send("PAUSE", {}));
    await teardown(page, game);
    await expect.poll(() => cancelled.size).toBe(11);
    expect(cancelled).toEqual(pending);
  }, async context => {
    context.on("requestfailed", request => {
      if (optional.test(request.url())) cancelled.add(request.url());
    });
    await context.route(optional, route => { pending.add(route.request().url()); });
  });
}, 90_000);

it.each([false, true])("draws the local fox and stays playable on base 404 (dash 404=%s)", async dash => {
  const failures: string[] = [];
  await visit(async (page, game) => {
    await expect.poll(() => failures.length).toBe(dash ? 2 : 1);
    await page.clock.runFor(48);
    if (dash) {
      await page.keyboard.press("x");
      await page.clock.runFor(48);
    } else {
      for (let i = 0; i < 10 && (await snapshot(game.child)).metrics.heroTextureKey !== "hero-fox"; i++) {
        await page.clock.runFor(64);
      }
    }
    const state = await snapshot(game.child);
    expect(state.metrics).toMatchObject({ heroTextureLoaded: false, heroTextureKey: "hero-fox", heroAnimState: dash ? "dash" : "idle" });
    const bounds = state.objects.find(o => o.kind === "player")!.screenBounds!;
    const { pixels, channels } = decodeStandardPngRgba(await page.screenshot({ clip: {
      x: (bounds.x + bounds.w / 2) * 1280 - 90, y: (bounds.y + bounds.h / 2) * 720 - 100,
      width: 180, height: 150,
    } }));
    let orange = 0, cream = 0;
    for (let p = 0; p < pixels.length; p += channels) {
      const r = pixels[p]!, g = pixels[p + 1]!, b = pixels[p + 2]!;
      if (r > 245 && Math.abs(g - 129) < 8 && Math.abs(b - 52) < 8) orange++;
      if (r > 245 && Math.abs(g - 241) < 8 && Math.abs(b - 204) < 8) cream++;
    }
    expect(orange).toBeGreaterThan(100);
    expect(cream).toBeGreaterThan(50);
    await page.keyboard.down("ArrowRight");
    await page.clock.runFor(192);
    await page.keyboard.up("ArrowRight");
    const moved = await snapshot(game.child);
    expect(moved.metrics.playerX).toBeGreaterThan(state.metrics.playerX);
    console.log("Fallback", { failures, orange, cream, start: state.metrics.playerX, end: moved.metrics.playerX });
    await teardown(page, game);
  }, async context => {
    await context.route(/\/assets\/hero-fox(?:-dash)?\.png$/, async route => {
      const file = route.request().url().split("/").pop()!;
      if (!dash && file.includes("-dash")) return route.continue();
      failures.push(file);
      return route.fulfill({ status: 404 });
    });
  });
}, 90_000);

async function listeners(session: CDPSession) {
  const counts: Record<string, number> = {};
  for (const target of ["window", "document", "document.getElementById('btn-hud-restart')"]) {
    const { result } = await session.send("Runtime.evaluate", { expression: target, objectGroup: "listener-probe" });
    const { listeners } = await session.send("DOMDebugger.getEventListeners", {
      objectId: result.objectId!, depth: target === "document" ? -1 : 1,
    });
    for (const listener of listeners) {
      const key = target + "." + listener.type;
      counts[key] = (counts[key] ?? 0) + 1;
    }
  }
  await session.send("Runtime.releaseObjectGroup", { objectGroup: "listener-probe" });
  return counts;
}

it("remounts ten times in one document without listener growth or stale hooks", async () => {
  const page = await browser.newPage();
  const session = await page.context().newCDPSession(page);
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    // Measure the document guard and Playwright listeners before the first game module.
    await page.route("**/assets/main.js", route => route.fulfill({
      contentType: "application/javascript", body: MOBILE_ANTI_ZOOM_GUARD_JS,
    }), { times: 1 });
    await page.goto(entry);
    await page.waitForFunction(() => document.readyState === "complete");
    const documentHandle = await page.evaluateHandle(() => document);
    const baseline = await listeners(session);
    let mounted: Record<string, number> | undefined;
    for (let i = 0; i <= 10; i++) {
      const script = await page.addScriptTag({ url: server.baseUrl + "/assets/main.js#mount" + i, type: "module" });
      await script.evaluate(tag => { tag.parentNode?.removeChild(tag); });
      await page.waitForFunction(() => (window as PixelWindow).__PRESSMAKE__?.getSnapshot().metrics.skylineLoaded);
      expect(await documentHandle.evaluate(d => document === d)).toBe(true);
      const inventory = await listeners(session);
      mounted ??= inventory;
      expect(inventory).toEqual(mounted);
      expect(inventory["window.pagehide"]).toBe(1);
      expect(inventory["document.getElementById('btn-hud-restart').click"]).toBe(1);
      const owned = await page.evaluateHandle(replace => {
        const w = window as PixelWindow;
        const hook = w.__PRESSMAKE__!;
        if (replace) w.__PRESSMAKE__ = { getSnapshot: hook.getSnapshot };
        const expected = replace ? w.__PRESSMAKE__ : undefined;
        window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: false }));
        return () => w.__PRESSMAKE__ === expected;
      }, i === 10);
      await page.waitForFunction(() => !document.querySelector("#phaser-root canvas"));
      expect(await owned.evaluate(read => read())).toBe(true);
      await owned.dispose();
      expect(await listeners(session)).toEqual(baseline);
    }
    expect(errors).toEqual([]);
    console.log("Same-document listener counts", { baseline, mounted });
  } finally {
    await page.close();
  }
}, 120_000);

it("starts each HUD restart with the same fixed-step remainder in Chromium", async () => {
  await visit(async (page, game) => {
    const samples: number[][] = [];
    for (const warmup of [16, 80, 240, 320]) {
      await page.clock.runFor(warmup);
      await game.child.locator("#btn-hud-restart").click({ force: true });
      await page.keyboard.down("ArrowRight");
      await page.clock.runFor(16);
      const { tick, metrics } = await snapshot(game.child);
      expect(tick).toBe(Math.floor(metrics.dtMs / (1000 / 60)));
      samples.push([tick, metrics.playerX, metrics.dtMs]);
      await page.clock.runFor(32);
      expect((await snapshot(game.child)).metrics.playerX).toBeGreaterThan(90);
      await page.keyboard.up("ArrowRight");
    }
    console.log("First frame after restart", samples);
    await teardown(page, game);
  });
}, 90_000);

it.each(["feed_desktop", "feed_portrait"] as const)("passes sealed clean-network %s evidence", async policy => {
  expect(artifact.artifactDigestHex).toBe(flagshipDigests["pixel-dash"]);
  const evidence = await collectVoxaPlayEvidence(browser, artifact, probe(policy));
  expect(evidence.feed?.disposed).toBe(true);
  console.log(policy, JSON.stringify(evidence));
}, 150_000);

import { expect, it } from "vitest";
import {
  assets, createCitrusFixture, driveTimeout, entry, snapshot, type Game, type Snapshot,
} from "./citrus-progressive-fixture.js";
import { renderTimeout } from "./voxa-play/mount.js";

const { preparePage, openGame, start, drive, waitForRenderedFrame, dispose } = createCitrusFixture();

const full = { drivers: 4, terrain: 2048, rock: 2048, wall: 2048, pine: 1024 };

function raceState({ seed, tick, metrics }: Snapshot) {
  const { progress, lateral, speed, lap, rank, impacts } = metrics;
  return { seed, tick, progress, lateral, speed, lap, rank, impacts };
}

it("stages the full upgrade during PAUSE, then preserves paint, pose and the race on RESUME", async () => {
  const game = await openGame();
  const { page, input } = game;
  await start(game);
  await game.child.evaluate(() => (window as unknown as Game).__PRESSMAKE__.setTuning({ kartPaint: 3 }));
  await page.keyboard.down("ArrowRight");
  for (let i = 0; i < 5; i++) await page.clock.fastForward(96);
  const before = await snapshot(game.child);
  expect(before.metrics).toMatchObject({ kartPaint: 3, steering: true });
  expect(before.metrics.progress).toBeGreaterThan(0);
  await game.receive("PAUSED", await game.send("PAUSE", {}));
  await page.keyboard.up("ArrowRight");
  const paused = await snapshot(game.child);
  expect(paused).toMatchObject({ phase: "paused", metrics: { steering: false } });
  const fallback = await game.scan();
  expect(fallback).toMatchObject({ drivers: 0, terrain: 128, rock: 128, wall: 128, pine: 128 });
  // PAUSED stops submissions, but the last SwiftShader frame can still be
  // in flight. Wait for GPU completion and a stable compositor image while
  // every upgrade request is held. Never retry the comparison after release.
  await waitForRenderedFrame(game.child);
  let pixels = await page.screenshot();
  await expect.poll(async () => {
    const next = await page.screenshot();
    const stable = next.equals(pixels);
    pixels = next;
    return stable;
  }, { timeout: renderTimeout(input) }).toBe(true);
  await Promise.all(assets.map(name => game.reply(name)));
  await expect.poll(async () => (await game.stats()).decoded, { timeout: 15_000 }).toBe(5);
  await page.clock.fastForward(1_000);
  expect(await game.scan()).toEqual(fallback);
  expect(raceState(await snapshot(game.child))).toEqual(raceState(paused));
  expect((await page.screenshot()).equals(pixels)).toBe(true);
  await game.receive("RESUMED", await game.send("RESUME", {}));
  const upgraded = await game.scan();
  expect(upgraded).toMatchObject(full);
  expect(upgraded.rigs).toEqual(fallback.rigs);
  expect(upgraded.poses).toEqual(fallback.poses);
  expect(upgraded.paint[0]).toEqual([0x76, 0x41, 0xd1].map(channel => (channel / 255) ** 2.2));
  expect(raceState(await snapshot(game.child))).toEqual(raceState(paused));
  await page.clock.fastForward(96);
  expect((await snapshot(game.child)).metrics.progress).toBeGreaterThan(paused.metrics.progress);
  await game.receive("REPLAYED", await game.send("REQUEST_REPLAY", { roundId: "second" }));
  expect((await game.scan()).paint).toEqual(upgraded.paint);
  expect(await snapshot(game.child)).toMatchObject({ phase: "playing", metrics: { lap: 1, kartPaint: 3 } });
  await dispose(game);
  await game.close();
}, 120_000);

it("uses the original full-detail render path and the same collision trace as the stalled grid", async () => {
  const stalled = await openGame();
  await start(stalled);
  const control = await drive(stalled, "keyboard", 20);
  expect(control.metrics.impacts).toBeGreaterThan(0);
  await dispose(stalled);
  await stalled.close();
  await stalled.page.close();

  const loaded = await openGame(true);
  await expect.poll(loaded.scan, { timeout: 15_000 }).toMatchObject(full);
  await loaded.page.clock.fastForward(96);
  const grid = await loaded.scan();
  expect(grid.rigs).toHaveLength(4);
  expect(grid.vertices).toBeGreaterThan(50_000);
  expect(new Set(grid.paint.map(color => color.join())).size).toBe(4);
  expect(await loaded.child.evaluate(() => (window as unknown as Game).__CITRUS_DEBUG__.postFxActive)).toBe(true);
  await start(loaded);
  const driven = await drive(loaded, "keyboard", 20);
  expect(raceState(driven)).toEqual(raceState(control));
  console.info("matched collision state", raceState(driven));
  expect((await loaded.scan()).poses).not.toEqual(grid.poses);
  await dispose(loaded);
  await loaded.close();
}, 2 * driveTimeout);

it("clears input and waits for both WebGL restoration and host resume", async () => {
  const game = await openGame();
  await start(game);
  const { page } = game;
  await page.keyboard.down("ArrowLeft");
  await page.clock.fastForward(96);
  expect((await snapshot(game.child)).metrics.steering).toBe(true);
  const canvas = game.child.locator("#three-root canvas");
  await canvas.evaluate(node => {
    const loss = (node as HTMLCanvasElement).getContext("webgl2")!.getExtension("WEBGL_lose_context")!;
    (window as unknown as Game).loss = loss;
    loss.loseContext();
  });
  await game.receive("CONTEXT_LOST");
  const lost = await snapshot(game.child);
  expect(lost).toMatchObject({ phase: "paused", metrics: { steering: false } });
  await page.keyboard.up("ArrowLeft");
  await canvas.evaluate(node => new Promise<void>(resolve => {
    node.addEventListener("webglcontextrestored", () => resolve(), { once: true });
    (window as unknown as Game).loss.restoreContext();
  }));
  await page.clock.fastForward(96);
  expect(raceState(await snapshot(game.child))).toEqual(raceState(lost));
  await game.receive("RESUMED", await game.send("RESUME", {}));
  await page.clock.fastForward(96);
  expect((await snapshot(game.child)).metrics.progress).toBeGreaterThan(lost.metrics.progress);
  expect(await canvas.count()).toBe(1);
  expect(await game.child.evaluate(() => (window as unknown as Game).__CITRUS_DEBUG__.postFxActive)).toBe(true);
  expect(await game.scan()).toMatchObject({ terrain: 128, rock: 128 });
  await dispose(game);
  await game.close();
}, 60_000);

const mountCount = 10;
it("balances scene resources over ten mounts with seeded response, rejection and late decode ordering", async () => {
  let seed = 311;
  function random() {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  }
  for (let i = 0; i < mountCount; i++) {
    const game = await openGame();
    const { page, errors } = game;
    const order = assets.map(name => ({ name, n: random() })).sort((a, b) => a.n - b.n).map(x => x.name);
    const late = i % 3 === 1;
    if (late) await game.child.evaluate(() => (window as unknown as Game).audit.hold());
    const cut = i % 3 === 2 ? 1 + Math.floor(random() * 5) : 6;
    const reject = i % 3 === 2 ? Math.floor(random() * 6) : -1;
    const deliver = (name: string) => game.reply(name, name === order[reject] ? "404" : "ok");
    for (const name of order.slice(0, cut)) await deliver(name);
    if (late) {
      await expect.poll(async () => (await game.stats()).decoded, { timeout: 15_000 }).toBe(5);
    } else if (cut === 6) {
      await expect.poll(game.scan, { timeout: 15_000 }).toMatchObject(full);
      await page.clock.fastForward(96);
    }
    await game.scan();
    await dispose(game);
    for (const name of order.slice(cut)) await deliver(name);
    if (late) await game.child.evaluate(() => (window as unknown as Game).audit.release());
    await page.clock.fastForward(500);
    await expect.poll(async () => {
      const { decoded, closed } = await game.stats();
      return decoded - closed;
    }).toBe(0);
    const final = await game.stats();
    expect(final).toMatchObject({ unbalanced: [], listeners: [], mutations: 0, canvases: 0, peak: 1, mounted: false });
    expect(errors).toEqual([]);
    console.info("cycle", i + 1, JSON.stringify({ order, cut, reject, late, ...final }));
    await game.close();
    await page.close();
  }
}, mountCount * 60_000);

it("cancels a pending renderer mount before onInit and starts no optional requests", async () => {
  const { routes, page, errors } = await preparePage(false);
  await page.addInitScript(() => {
    const win = window as unknown as Game;
    win.__THREE_DEVTOOLS__?.addEventListener("observe", event => {
      if ((event as CustomEvent).detail.isWebGLRenderer) {
        document.body.dataset.cancelled = "yes";
        window.dispatchEvent(new PageTransitionEvent("pagehide"));
      }
    });
  });
  await page.goto(entry);
  expect(await page.locator("body").getAttribute("data-cancelled")).toBe("yes");
  await expect.poll(() => page.evaluate(() => (window as unknown as Game).audit.stats())).toMatchObject({
    mounted: false, listeners: [], canvases: 0, decoded: 0,
  });
  expect(await page.locator("#three-root[role=alert]").count()).toBe(0);
  expect(routes.size).toBe(0);
  expect(errors).toEqual([]);
}, 60_000);

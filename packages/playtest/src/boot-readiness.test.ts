import { runInNewContext } from "node:vm";
import { chromium } from "playwright-core";
import { expect, it } from "vitest";
import { resolveChromiumBinary } from "./browser.js";
import { inPageBootReady } from "./core-assertions.js";
import { waitForPlaytestBootReady } from "./runner.js";

it("does not confuse an early HUD canvas with an initialized game", async () => {
  const state = { window: {} as { __PRESSMAKE__?: unknown }, document: { querySelector: () => ({}) } };
  const ready = (requireHook: boolean) => runInNewContext(inPageBootReady(requireHook), state) as Promise<boolean>;
  expect(await ready(true)).toBe(false);
  expect(await ready(false)).toBe(true);
  state.window.__PRESSMAKE__ = { isReady: async () => false, getSnapshot: () => ({}) };
  expect(await ready(true)).toBe(false);
  state.window.__PRESSMAKE__ = { isReady: async () => true };
  expect(await ready(true)).toBe(false);
  state.window.__PRESSMAKE__ = { isReady: async () => true, getSnapshot: () => ({}) };
  expect(await ready(true)).toBe(true);
  state.window.__PRESSMAKE__ = { isReady: async () => "loading", getSnapshot: () => ({}) };
  expect(await ready(true)).toBe(false);
  state.window.__PRESSMAKE__ = { isReady: async () => {
    state.window.__PRESSMAKE__ = { isReady: () => false, getSnapshot: () => ({}) };
    return true;
  }, getSnapshot: () => ({}) };
  expect(await ready(true)).toBe(false);
});

it("waitForPlaytestBootReady passes a synchronous boolean predicate to waitForFunction and supports both sync and async isReady()", async () => {
  const mockWin: { __PRESSMAKE__?: { isReady?: () => unknown; getSnapshot?: () => unknown } } = {};
  const mockDoc = { querySelector: () => ({}) };
  // Mirror real Playwright waitForFunctionExpression semantics: predicate() is evaluated synchronously
  // and checked with `if (success)` WITHOUT awaiting a returned Promise.
  const evalPredicateSync = (fn: (arg: unknown) => unknown, arg: unknown) => {
    const prevWin = (globalThis as Record<string, unknown>).window;
    const prevDoc = (globalThis as Record<string, unknown>).document;
    (globalThis as Record<string, unknown>).window = mockWin;
    (globalThis as Record<string, unknown>).document = mockDoc;
    try {
      return fn(arg);
    } finally {
      if (prevWin === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = prevWin;
      if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document;
      else (globalThis as Record<string, unknown>).document = prevDoc;
    }
  };

  // 1. Synchronous isReady() returning false and non-boolean truthy values must never pass until strictly === true.
  let syncPolls = 0;
  const syncSequence: unknown[] = [false, "loading", 1, {}, true];
  mockWin.__PRESSMAKE__ = {
    isReady: () => syncSequence[Math.min(syncPolls - 1, syncSequence.length - 1)],
    getSnapshot: () => ({ phase: "menu", tick: 0 }),
  };

  const syncPage = {
    async waitForFunction(fn: (arg: unknown) => unknown, arg: unknown) {
      while (syncPolls < 10) {
        syncPolls += 1;
        const ok = evalPredicateSync(fn, arg);
        expect(typeof ok).toBe("boolean");
        if (ok) return { dispose: () => Promise.resolve() };
        await Promise.resolve();
      }
      throw new Error("timeout");
    },
  };

  await waitForPlaytestBootReady(syncPage as unknown as Parameters<typeof waitForPlaytestBootReady>[0], true, 2000);
  expect(syncPolls).toBe(5);

  // 2. Legacy async isReady() returning Promise<boolean> must not treat the Promise object as truthy.
  let asyncPolls = 0;
  let readyFlag: unknown = false;
  mockWin.__PRESSMAKE__ = {
    isReady: async () => readyFlag,
    getSnapshot: () => ({ phase: "menu", tick: 0 }),
  };

  const asyncPage = {
    async waitForFunction(fn: (arg: unknown) => unknown, arg: unknown) {
      while (asyncPolls < 10) {
        asyncPolls += 1;
        if (asyncPolls === 2) readyFlag = "still-not-boolean-true";
        if (asyncPolls === 3) readyFlag = true;
        const ok = evalPredicateSync(fn, arg);
        expect(typeof ok).toBe("boolean");
        if (ok) return { dispose: () => Promise.resolve() };
        // Flush microtasks between simulated RAF frames so resolved Promises update probe state.
        await Promise.resolve();
        await Promise.resolve();
      }
      throw new Error("timeout");
    },
  };

  await waitForPlaytestBootReady(asyncPage as unknown as Parameters<typeof waitForPlaytestBootReady>[0], true, 2000);
  expect(asyncPolls).toBe(4);
  expect(readyFlag).toBe(true);
});

it("waitForPlaytestBootReady genuinely waits in real Chromium until delayed 600ms isReady() flips true (sync & async)", async () => {
  const { executablePath } = await resolveChromiumBinary();
  const browser = await chromium.launch({
    headless: true,
    chromiumSandbox: true,
    ...(executablePath ? { executablePath } : {}),
  });
  try {
    // Arm the delay on the first predicate call. setContent / host scheduling
    // can consume part of a page-load timer before waitForFunction even starts.
    for (const asyncReady of [false, true]) {
      const page = await browser.newPage();
      await page.setContent(`<!doctype html><canvas></canvas><script>
        let pending;
        window.started = window.readyAt = null;
        window.__PRESSMAKE__ = {
          isReady() {
            if (!pending) {
              window.started = performance.now();
              pending = new Promise(resolve => setTimeout(() => {
                window.readyAt = performance.now();
                resolve(true);
              }, 600));
            }
            return ${asyncReady} ? pending : window.readyAt !== null;
          },
          getSnapshot: () => ({ phase: "menu", tick: 0 }),
        };
      </script>`);
      await waitForPlaytestBootReady(page, true, 5_000);
      const state = await page.evaluate<{ started: number; readyAt: number; now: number }>(
        "({ started: window.started, readyAt: window.readyAt, now: performance.now() })",
      );
      expect(state.readyAt).toBeTypeOf("number");
      expect(state.readyAt - state.started).toBeGreaterThanOrEqual(550);
      expect(state.now).toBeGreaterThanOrEqual(state.readyAt);
      await page.close();
    }
  } finally {
    await browser.close();
  }
}, 20_000);

it("fails the readiness check when the boot budget expires", async () => {
  const cause = new Error("timeout");
  const page = { waitForFunction: async () => { throw cause; } };
  await expect(waitForPlaytestBootReady(page, true, 8000)).rejects.toMatchObject({
    message: "Game did not become ready within the 8000 ms boot budget",
    cause,
  });
});

it("captures the first playing snapshot with readiness without advancing menus or waiting on asynchronous telemetry", async () => {
  const { executablePath } = await resolveChromiumBinary();
  const browser = await chromium.launch({ headless: true, chromiumSandbox: true, ...(executablePath ? { executablePath } : {}) });
  try {
    const page = await browser.newPage();
    for (const mode of ["playing", "menu", "pending", "malformed"]) {
      await page.setContent(`<canvas></canvas><script>
        window.reads = 0;
        window.__PRESSMAKE__ = {
          isReady: async () => true,
          getSnapshot() {
            const tick = window.reads++;
            if ("${mode}" === "pending") return new Promise(() => {});
            if ("${mode}" === "malformed") return {phase:"playing"};
            return {schemaVersion:1,seed:42,sceneId:"room",tick,phase:"${mode}",objects:[],metrics:{},recentEvents:[]};
          },
        };
      </script>`);
      const startup: NonNullable<Parameters<typeof waitForPlaytestBootReady>[3]> = {};
      await waitForPlaytestBootReady(page, true, 2000, startup);
      expect(await page.evaluate("window.reads")).toBe(1);
      if (mode === "playing") expect(startup.snapshot).toMatchObject({ phase: "playing", tick: 0, seed: 42 });
      else expect(startup.snapshot).toBeUndefined();
    }
  } finally { await browser.close(); }
});

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { LocalCasStore } from "@pressmake/core";
import { canonicalJson } from "@pressmake/protocol";
import { chromium } from "@pressmake/playtest";
import { createPlaywrightVerificationDriver } from "./browser-verification-adapter.js";
import {
  evaluateSharedMilestoneAssertions,
  type SharedVerificationSuite,
  type VerificationMilestoneObservation,
  type VerificationMilestoneSpec,
} from "./verification-contract.js";

function milestone(paths = ["score"]): VerificationMilestoneSpec {
  return {
    milestone: "core_action", label: "Score changes", applicable: true, entityIds: [], requirementIds: [],
    actionTrace: {
      schemaVersion: 1, seed: 42, fixedDt: 1 / 60, totalTicks: 4,
      events: [{ tick: 2, actionId: "act", value: 1, pressed: true, sourceDevice: "keyboard" }],
    },
    assertions: paths.map((metricPath) => ({
      assertionId: metricPath, label: metricPath, milestone: "core_action",
      metricPath, operator: "changed_from_idle", severity: "requirement",
    })),
  };
}

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const trustedInput = `
  function act(event) {
    if (!event.isTrusted) return;
    console.info("input:" + event.type);
    score++;
  }
  addEventListener("keydown", act);
  addEventListener("touchstart", act);
`;

const indexedDBLoad = `
  loaded = new Promise((resolve, reject) => {
    const open = indexedDB.open("game", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("state");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction("state", "readwrite");
      const store = tx.objectStore("state");
      const read = store.get("score");
      read.onsuccess = () => {
        score = read.result ?? 0;
        store.put(score + 1, "score");
      };
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onabort = () => reject(tx.error);
    };
  });
  isReady = async () => { await loaded; return true; };
`;

async function fixture(setup: string, paths?: string[]) {
  const root = await mkdtemp(path.join(os.tmpdir(), "pm-idle-"));
  roots.push(root);
  const store = new LocalCasStore(path.join(root, "cas"));
  await store.init();
  const rawOutDir = await mkdtemp(path.join(root, "game-"));
  await writeFile(path.join(rawOutDir, "index.html"), `<!doctype html>
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <button data-action="act">Score</button>
    <script>
      let tick = 0, score = 0, loaded, isReady = () => true;
      let metrics = () => ({ score });
      const mobile = innerWidth < 500;
      ${setup}
      const hook = {
        isReady,
        step: async n => { await loaded; tick += n; },
        getSnapshot: () => ({ tick, seed: 42, sceneId: "main", metrics: metrics() })
      };
      window.__PRESSMAKE__ = hook;
    </script>`);
  const artifact = await store.sealBuiltOutput({
    rawOutDir, engineId: "phaser-2d", entry: "index.html", servingProfile: "standard-static", durationMs: 1,
  });
  const driver = createPlaywrightVerificationDriver({ artifact, headless: true, bootTimeoutMs: 2000 });
  const spec = milestone(paths);
  const suite: SharedVerificationSuite = {
    schemaVersion: 1, projectId: "fixture", suiteId: "suite", suiteVersion: "1", milestones: [spec],
  };
  return async (signal?: AbortSignal) => {
    const [desktop] = await driver.runMilestones({ suite, milestones: [spec], seed: 42, ...(signal ? { signal } : {}) });
    expect(desktop?.mobileObservation).toBeDefined();
    return [desktop!, desktop!.mobileObservation!].map(obs => evaluateSharedMilestoneAssertions(spec, obs));
  };
}

const fixtures = [
  { name: "unchanged", setup: "", passed: false },
  { name: "localStorage", setup: 'score = Number(localStorage.score ?? 0); localStorage.score = score + 1;', passed: false },
  { name: "IndexedDB", setup: indexedDBLoad, passed: false },
  {
    name: "object, array, type mismatch and non-finite values",
    paths: ["object", "array", "mixed", "nan", "infinite"],
    setup: trustedInput + `
      metrics = () => ({
        object: { x: 0 }, array: [1], mixed: score ? "0" : 0,
        nan: score ? NaN : 0, infinite: score ? Infinity : 0,
      });`,
    passed: false,
  },
  { name: "trusted input", setup: trustedInput, passed: true },
];

it.each(fixtures)("judges $name independently on desktop and touch", async ({ setup, paths, passed }) => {
  const execute = await fixture(setup, paths);
  for (const result of await execute()) {
    expect(result.hardDefects).toEqual([]);
    expect(() => canonicalJson(result)).not.toThrow();
    if (!paths) {
      const start = { tick: 0, sceneId: "main", seed: 42, value: 0 };
      expect(result.assertionResults[0]?.idleComparison).toEqual({
        idle: { start, end: { ...start, tick: 4 } },
        active: { start, end: { ...start, tick: 4, value: passed ? 1 : 0 } },
      });
    }
    expect(result.assertionResults.map(a => a.passed)).toEqual((paths ?? ["score"]).map(() => passed));
  }
});

function observeBrowser(onMessage: (text: string) => void) {
  const launch = chromium.launch.bind(chromium);
  return vi.spyOn(chromium, "launch").mockImplementation(async options => {
    const browser = await launch(options);
    browser.on("context", context => {
      onMessage("open");
      context.on("console", message => onMessage(message.text()));
      context.on("close", () => onMessage("close"));
    });
    return browser;
  });
}

it.each([
  ["always false", "async () => false", []],
  ["mobile false", "async () => !mobile", ["input:keydown"]],
  ["rejected", "async () => { throw new Error('not ready'); }", []],
] as const)("withholds input until boot readiness (%s)", async (_, readiness, expected) => {
  const messages: string[] = [];
  observeBrowser(text => messages.push(text));
  const execute = await fixture(trustedInput + "isReady = " + readiness + ";");
  await expect(execute()).rejects.toThrow(/did not become ready within the 2000 ms boot budget/);
  expect(messages.at(-1)).toBe("close");
  expect(messages.filter(text => text.startsWith("input:"))).toEqual(expected);
});

it("waits for a delayed hook and async false to true before sampling or dispatching input", async () => {
  const messages: string[] = [];
  const launch = observeBrowser(text => messages.push(text));
  const execute = await fixture(trustedInput + `
    let ready = false;
    let polls = 0;
    Object.defineProperty(window, "__PRESSMAKE__", {
      set(hook) {
        setTimeout(() => Object.defineProperty(window, "__PRESSMAKE__", { value: hook }), 50);
      },
      configurable: true
    });
    isReady = async () => {
      if (++polls === 1) return false;
      ready = true;
      console.info("ready");
      return true;
    };
    metrics = () => {
      if (!ready) throw new Error("premature snapshot");
      return { score };
    };
  `);
  expect((await execute()).map(result => result.status)).toEqual(["passed", "passed"]);
  expect(launch).toHaveBeenCalledTimes(1);
  expect(messages).toEqual([
    "open", "ready", "close", "open", "ready", "input:keydown", "close",
    "open", "ready", "close", "open", "ready", "input:touchstart", "close",
  ]);
});

it("blocks outbound HTTP on all four pages", async () => {
  let requests = 0;
  const trap = createServer((_request, response) => {
    requests++;
    response.end("unexpected");
  });
  await new Promise<void>(resolve => trap.listen(0, "127.0.0.1", resolve));
  try {
    const address = trap.address();
    if (!address || typeof address === "string") throw new Error("Missing trap port");
    const messages: string[] = [];
    observeBrowser(text => messages.push(text));
    const execute = await fixture(trustedInput + `
      loaded = fetch("http://127.0.0.1:${address.port}/probe", { mode: "no-cors" })
        .catch(() => console.info("blocked"));
    `);
    const [result] = await execute();
    expect(messages.filter(text => text === "blocked")).toHaveLength(4);
    expect(requests).toBe(0);
    expect(result?.status).toBe("failed");
    expect(result?.hardDefects.join(" ")).toMatch(/blocked|content security policy/i);
  } finally {
    await new Promise<void>(resolve => trap.close(() => resolve()));
  }
});

it("aborts during readiness without delivering input or opening a second pass", async () => {
  const controller = new AbortController();
  const messages: string[] = [];
  observeBrowser(text => {
    messages.push(text);
    if (text === "poll") controller.abort();
  });
  const execute = await fixture(trustedInput + 'isReady = () => { console.info("poll"); return false; };');
  await expect(execute(controller.signal)).rejects.toMatchObject({ name: "AbortError" });
  expect(messages.filter(m => m !== "poll")).toEqual(["open", "close"]);
});

it("rejects a one-tick drift caused only by touch despite a trusted score increment", async () => {
  const execute = await fixture(trustedInput + 'addEventListener("touchstart", () => tick++);');
  const [desktop, mobile] = await execute();
  expect(desktop?.status).toBe("passed");
  expect(mobile?.status).toBe("failed");
  expect(mobile?.assertionResults[0]?.idleComparison?.active.end).toMatchObject({ value: 1, tick: 5 });
});

function pairedObservation() {
  const start = { tick: 0, sceneId: "main", seed: 42, bookmarkId: "entry", metrics: { score: 0 } };
  const idle = { start, end: { ...start, tick: 4 } };
  const active = { start: structuredClone(start), end: { ...start, tick: 4, metrics: { score: 1 } } };
  return {
    driverKind: "browser_electron", milestone: "core_action", tick: 4, elapsedSec: 4 / 60, events: [],
    metrics: active.end.metrics, idleMetrics: idle.end.metrics, replay: { idle, active },
  } satisfies VerificationMilestoneObservation;
}

it.each([
  { tick: 1 }, { sceneId: "other" }, { seed: 43 }, { bookmarkId: "other" }, { metrics: { score: 1 } },
])("rejects an unpaired starting sample %j", change => {
  const observation = pairedObservation();
  const spec = milestone();
  expect(evaluateSharedMilestoneAssertions(spec, observation).status).toBe("passed");
  Object.assign(observation.replay.active.start, change);
  expect(evaluateSharedMilestoneAssertions(spec, observation).status).toBe("failed");
});

it("treats a mismatched replay as unusable even with a passing business assertion", () => {
  const spec = milestone();
  spec.assertions[0]!.severity = "diagnostic";
  spec.assertions.push({
    ...spec.assertions[0]!, assertionId: "score-earned", operator: "gte", expected: 1, severity: "requirement",
  });
  const observation = pairedObservation();
  observation.replay.active.start.tick++;
  const result = evaluateSharedMilestoneAssertions(spec, observation);
  expect(result.assertionResults.map(a => a.passed)).toEqual([false, true]);
  expect(result.status).toBe("failed");
});

it("requires paired samples for browser evidence", () => {
  const { replay, ...incomplete } = pairedObservation();
  const missingScene = { ...replay.active.start, sceneId: "" };
  const unbound = { ...incomplete, replay: { ...replay, active: { ...replay.active, start: missingScene } } };
  expect(evaluateSharedMilestoneAssertions(milestone(), unbound).status).toBe("failed");
  expect(evaluateSharedMilestoneAssertions(milestone(), incomplete).status).toBe("failed");
});

function compare(idle: unknown, active: unknown, tolerance?: number) {
  const spec = milestone();
  if (tolerance !== undefined) spec.assertions[0]!.tolerance = tolerance;
  const result = evaluateSharedMilestoneAssertions(spec, {
    driverKind: "simulation", milestone: "core_action", tick: 4, elapsedSec: 4 / 60,
    events: [{ kind: "irrelevant", tick: 2 }], metrics: { score: active }, idleMetrics: { score: idle },
  });
  expect(() => canonicalJson(result)).not.toThrow();
  return result.assertionResults[0]!.passed;
}

it("compares finite numbers with strict tolerance and compares only like types", () => {
  expect(compare(1, 1.5, 0.5)).toBe(false);
  expect(compare(1, 1.51, 0.5)).toBe(true);
  expect(compare(0, 1e-7)).toBe(false);
  expect(compare(0, 1e-7, 0)).toBe(true);
  expect(compare("a", "b")).toBe(true);
  expect(compare(false, true)).toBe(true);
  for (const value of [undefined, null, "0", false, NaN, Infinity, -Infinity]) {
    expect(compare(0, value)).toBe(false);
    expect(compare(value, 0)).toBe(false);
  }
});

it("compares plain nested objects by key and arrays by index, with bounded evidence", () => {
  expect(compare({ a: 1, b: [2] }, { b: [2], a: 1 })).toBe(false);
  expect(compare({ a: 1, b: [2] }, { b: [3], a: 1 })).toBe(true);
  expect(compare([1, 2], [2, 1])).toBe(true);
  expect(compare([], {})).toBe(false);
  const cycle: unknown[] = [];
  cycle.push(cycle);
  let deep: unknown[] = [];
  for (let n = 0; n < 100; n++) deep = [deep];
  for (const value of [cycle, deep, Array(5000).fill(0), [1, NaN], [2, undefined], new Array(2)]) {
    expect(compare([0], value)).toBe(false);
    expect(compare(value, [0])).toBe(false);
  }
  expect(compare({}, new Date())).toBe(false);
});

import { encodePngRgba } from "@pressmake/core";
import { selectActionFrames } from "./action-evidence.js";
import { expect, it } from "vitest";
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { crc32 } from "node:zlib";
import { ActionEvidenceSchema, ActionProbesSchema, actionInputsMatch, type ActionProbe, type GameSnapshot } from "@pressmake/protocol";
import { chromium, chromiumRenderingArgs, resolveChromiumBinary } from "./browser.js";
import { actionPlans, actionReviewDigest, legacyBindings, uncoveredBindings } from "./action-plan.js";
import { IN_PAGE_INSTALL_GAMEPLAY_CANVAS_PROBE_FN } from "./core-assertions.js";
import { collectExperienceReview, hostAudioProbeScript, type ReviewSource } from "./experience-review.js";
import { createReviewStore, readActionMedia } from "./review-media.js";

const eq = (metric: string, value: number) => ({ operator: "eq" as const, metric, value });
const delayed: ActionProbe = {
  id: "open", action: "Unfold", expected: "The fold opens after the latch is released",
  desktop: [{ type: "key", code: "KeyU", holdMs: 60 }, { type: "key", code: "KeyF", holdMs: 45 }],
  precondition: eq("ready", 1), contact: eq("pose", 1), outcome: eq("pose", 2), anchor: "released", observeMs: 800,
};
const tap: ActionProbe = {
  id: "paint", action: "Place", expected: "Paint a cell", mode: "discrete",
  mobile: [{ type: "tap", at: { x: 0.3, y: 0.2 }, holdMs: 100 }], outcome: eq("pose", 2), observeMs: 200,
};
const desktop = { id: "desktop" as const, width: 320, height: 240, hasTouch: false, isMobile: false };

it("never guesses bindings, another viewport, a trailing wait or an ambiguous legend", () => {
  const primary = { action: "Place", expected: "Placed",
    desktop: [{ type: "key" as const, code: "KeyP" }], mobile: [{ type: "tap" as const, at: { target: "place" } }],
    metric: { name: "placed", equals: true } };
  const keys = [{ code: "KeyP", label: "Place", id: "a", target: "place" },
    { code: "KeyT", label: "Rotate", id: "spin", target: "" }];
  expect(legacyBindings(keys, primary, "Rotate")).toEqual([keys[1]]);
  const request = { audio: "unavailable" as const, discoverActions: true, intent: "Place and Rotate",
    actionProbes: [tap] };
  expect(uncoveredBindings(request, primary, keys)).toEqual(["Rotate"]);
  expect(uncoveredBindings({ ...request, discoverActions: false }, primary, keys)).toEqual([]);
  expect(uncoveredBindings({ ...request, actionProbes: [{ ...tap, action: "Rotate" }] }, primary, keys)).toEqual([]);
  expect(actionPlans(request, desktop, primary, [], keys)).toEqual([]);
  expect(legacyBindings([...keys, keys[1]!], primary, "Rotate")).toEqual([]);
  expect(legacyBindings(keys, primary, "Place")).toEqual([]);
  expect(actionPlans({ audio: "unavailable", intent: "Rotate" }, desktop, primary, [], keys)).toEqual([]);
  expect(actionPlans({ audio: "unavailable", actionProbes: [tap] }, desktop, primary, [], keys)).toEqual([]);
  const wrongOrder = [
    { step: 0, atMs: 0, control: "KeyG", down: true }, { step: 0, atMs: 30, control: "KeyP", down: true },
    { step: 0, atMs: 60, control: "KeyP", down: false }, { step: 0, atMs: 120, control: "KeyG", down: false },
  ];
  expect(actionInputsMatch([{ type: "chord", codes: ["KeyP","KeyG"], downMs: [0,30] }], false, wrongOrder)).toBe(false);
  for (const malformed of [[delayed, delayed], [{ ...tap, mobile: undefined }], [{ ...delayed, mobile: delayed.desktop }],
    [{ ...tap, contact: delayed.contact }], [{ ...delayed, desktop: [...delayed.desktop!,
      { type: "wait", until: { condition: eq("ready", 1), timeoutMs: 500 } }] }]]) {
    expect(ActionProbesSchema.safeParse(malformed).success).toBe(false);
  }
});

it.each(["controls", "batches"])("uses real Chromium events, isolated idle controls and native 2D poses, including a non-ticking board (%s)", async part => {
  const root = await mkdtemp(path.join(os.tmpdir(), "action-review-"));
  const { executablePath } = await resolveChromiumBinary();
  const browser = await chromium.launch({ headless: true, chromiumSandbox: true, ...(executablePath ? { executablePath } : {}) });
  const runs: string[][] = [];
  let cancelAfterFirstBatch: AbortController | undefined;
  // Each action needs its own idle replay. Setup may repeat there, the final input must not.
  const checkRuns = (expected: string[]) => {
    const actual: string[] = [];
    for (const [index, keys] of runs.entries()) {
      if (!keys.length || (keys.length === 1 && keys[0] === "KeyU")) continue;
      actual.push(keys.join("+"));
      expect(runs[index + 1]).toEqual(keys.slice(0, -1));
    }
    expect(actual).toEqual(expected);
    expect(browser.contexts()).toHaveLength(0);
    runs.length = 0;
  };
  const source = (touch: boolean): ReviewSource => ({
    viewport: touch ? { ...desktop, id: "mobile", isMobile: true, hasTouch: true } : desktop,
    url: "data:text/html," + encodeURIComponent(`<meta name="viewport" content="width=device-width,initial-scale=1">
      <style>*{margin:0;touch-action:none}</style><canvas width="320" height="240"></canvas><script>
      const ctx = document.querySelector('canvas').getContext("2d");
      let ready=0, pose=0, tick=0;
      function draw(next){pose=next;ctx.fillStyle=["#246","#fc1","#b13","#0bd","#15a","#aba","#456","#d14"][next];ctx.fillRect(10,10,260,165)}
      draw(0);
      onkeydown = e => {
        if (!e.isTrusted) return;
        if (e.code.startsWith("Digit")) draw(Number(e.code.slice(-1)));
        if (e.code==="KeyU") ready=1;
        if (e.code==="KeyH") draw(1);
        if (e.code==="KeyS") pose=2;
        if (["KeyX","KeyY","KeyV"].includes(e.code)) {
          pose=2;
          if(e.code==="KeyY"){ctx.fillStyle="rgb(35 69 103)";ctx.fillRect(10,10,260,165)}
          else {ctx.fillStyle="#fff";const size=e.code==="KeyV"?4:1;ctx.fillRect(20,20,size,size)}
        }
        if (e.code==="KeyI") setTimeout(()=>draw(2),170);
      };
      onkeyup = e => {
        if (!e.isTrusted) return;
        if(e.code==="KeyH") draw(2);
        if(ready && e.code==="KeyF"){
          setTimeout(()=>draw(1),120);
          setTimeout(()=>draw(2),520);
        }
      };
      onpointerdown = e => { if(e.isTrusted && e.pointerType==="touch") draw(2); };
      window.snapshot=()=>({schemaVersion:1,seed:17,sceneId:"fold",phase:"playing",tick,
        metrics:{ready,pose},recentEvents:[],objects:[]});
    </script>`),
    bootTimeoutMs: 5000,
    open: async mode => {
      const inputs: string[] = [];
      runs.push(inputs);
      const page = await browser.newPage({ viewport: desktop, hasTouch: touch, isMobile: touch, offline: true });
      await page.addInitScript(hostAudioProbeScript(mode));
      const cdp = await page.context().newCDPSession(page);
      return {
        navigate: async url => { await page.goto(url); },
        waitForBootReady: async () => {}, triggerRealStart: async () => {},
        evaluate: <T>(expr: string) => page.evaluate<T>(expr),
        readSnapshot: () => page.evaluate<GameSnapshot>("window.snapshot()"),
        sendCdp: async (method, args) => {
          const receipt = await cdp.send(method as "Page.captureScreenshot", args);
          if (args.type === "rawKeyDown") inputs.push(String(args.code));
          if (args.type === "touchStart") inputs.push("touch");
          return receipt;
        },
        pause: ms => page.waitForTimeout(ms),
        close: async () => {
          await page.close();
          if (!inputs.length && runs.at(-2)?.[0] === "Digit6") cancelAfterFirstBatch?.abort();
        },
        clickPoint: async () => {}, tapPoint: async () => {},
        capturePngBytes: async () => undefined, pageErrors: [], consoleErrors: [], waivedConsoleErrors: [],
      };
    },
  });
  const inspect = (actionProbes: ActionProbe[], signal?: AbortSignal, fastSmoke = false, actionBatches?: ActionProbe[][]) => collectExperienceReview({
    artifact: { artifactDigestHex: "a".repeat(64), builtFromSourceRev: "b".repeat(64) },
    seed: 17, startSceneId: "fold", evidenceOutputDir: root, fastSmoke,
    profile: { viewports: [desktop], mandatoryAssertions: [] } as unknown as import("@pressmake/protocol").PlaytestProfile,
    ...(signal ? { signal } : {}),
    experienceReviewRequest: { audio: "unavailable", intent: "Unfold and place", actionProbes, actionBatches },
  }, [source(false), source(true)], [], []);
  try {
    if (part === "batches") {
      const cells = Array.from({ length: 7 }, (_, i): ActionProbe => ({
        id: "cell-" + i, action: "Place " + i, expected: "Cell is painted", mode: "discrete",
        desktop: [{ type: "key", code: "Digit" + (i + 1), holdMs: 20 }], outcome: eq("pose", i+1), observeMs: 100,
      }));
      const first = cells.slice(0,6);
      expect(await inspect(cells)).toBeUndefined(); // oversized direct request
      expect(runs).toHaveLength(0);
      const batched = await inspect(first, undefined, false, [[cells[6]!, { ...cells[0]!, id: "duplicate" }]]);
      expect(batched?.actions?.filter(a => a.status === "observed").map(a => a.id)).toEqual(cells.map(c => c.id));
      expect(batched?.actions?.at(-1)).toMatchObject({ id: "duplicate", status: "unavailable", captures: 0 });
      const digits = cells.map((_, i) => "Digit" + (i + 1));
      checkRuns(digits);
      cancelAfterFirstBatch = new AbortController();
      await expect(inspect(first, cancelAfterFirstBatch.signal, false, [[cells[6]!]])).rejects.toMatchObject({ name: "AbortError" });
      checkRuns(digits.slice(0, first.length));
      return;
    }
    expect(await inspect([tap], undefined, true)).toBeUndefined();
    expect(runs).toHaveLength(0);
    // A held pose needs a complete screenshot bracket before keyup.
    const held: ActionProbe = { ...delayed, id: "hold", desktop: [{ type: "key", code: "KeyH", holdMs: 800 }],
      precondition: undefined, anchor: "held", observeMs: 200 };
    const review = (await inspect([delayed, held, tap, { ...tap, id: "also-paint" }]))!;
    expect(review.actions?.map(a => [a.id, a.status])).toEqual([
      ["open", "observed"], ["hold", "observed"], ["paint", "observed"], ["also-paint", "unavailable"],
    ]);
    checkRuns(["KeyU+KeyF", "KeyH", "touch"]);
    expect(review.actionsDigestHex).toBe(actionReviewDigest(review));
    expect(actionReviewDigest({ ...review, mappedPhrases: ["Unfold"] })).not.toBe(review.actionsDigestHex);
    expect(actionReviewDigest({ ...review, seed: 9 })).not.toBe(review.actionsDigestHex);
    const [fold, hold, board] = review.actions!;
    expect(fold!.frames[1]!.atMs).toBeGreaterThan(fold!.inputs.at(-1)!.atMs);
    expect(hold!.frames[1]!.atMs).toBeLessThan(hold!.inputs.at(-1)!.atMs);
    expect(board!.frames.map(f => f.tick)).toEqual([0, 0]);
    expect(board!.inputs[0]!.control).toMatch(/^touch-/);
    const reopened = await readActionMedia(root, fold!, new AbortController().signal);
    const detail = reopened.frames[1]!.crop!.bytes;
    // Equal pixels in a different valid PNG encoding (e.g. a different host runtime).
    const chunk = Buffer.from("00000007744558744b65790076616c00000000", "hex");
    chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
    const other = Buffer.concat([detail.subarray(0,33), chunk, detail.subarray(33)]);
    const encoded = structuredClone(fold!);
    Object.assign(encoded.frames[1]!.crop!, await (await createReviewStore(root))(other, "png"));
    expect((await readActionMedia(root, encoded, new AbortController().signal)).frames[1]!.crop!.bytes.equals(other)).toBe(true);
    const invalid = structuredClone(fold!);
    invalid.frames[1]!.crop = board!.frames[1]!.crop;
    await expect(readActionMedia(root, invalid, new AbortController().signal)).rejects.toThrow(/crop/);
    for (const bad of [{ frames: [...fold!.frames].reverse() }, { inputs: fold!.inputs.slice(0,-1) },
        { frames: fold!.frames.map(f => ({ ...f, sha256Hex: fold!.frames[0]!.sha256Hex })) },
        { basis: "mapped" }, { idleCompared: false }]) {
      expect(ActionEvidenceSchema.safeParse({ ...fold, ...bad }).success).toBe(false);
    }
    const passive: ActionProbe = { id: "idle", action: "Passive", expected: "Must not count a timer from setup",
      mode: "discrete", desktop: [{ type: "key", code: "KeyI", holdMs: 5 }, { type: "key", code: "KeyZ" }],
      observeMs: 350, outcome: eq("pose", 2) };
    const negatives = await inspect([passive,
      { ...passive, id: "still", desktop: [{ type: "key", code: "KeyS" }] },
      { ...delayed, id: "unready", desktop: [{ type: "key", code: "KeyF" }] },
      { ...tap, id: "blocked", mobile: [{ type: "tap", at: { target: "missing" } }] },
    ]);
    expect(negatives?.actions?.map(a => [a.id,a.status])).toEqual([
      ["idle","insufficient"], ["still","insufficient"], ["unready","unavailable"], ["blocked","unavailable"],
    ]);
    const small = await inspect(["KeyX", "KeyY", "KeyV"].map(code => ({
      ...passive, id: code, desktop: [{ type: "key", code }],
    })));
    // A changed counter with one dot or a one-level RGB shift is not a
    // visible outcome. A small high contrast tile can be one.
    expect(small?.actions?.map(a => a.status)).toEqual(["insufficient", "insufficient", "observed"]);
    const cancel = new AbortController();
    const pending = inspect([delayed], cancel.signal);
    setTimeout(() => cancel.abort(), 150);
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(browser.contexts()).toHaveLength(0);
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});

// Page startup and shader compilation vary between the active run and its
// idle replay. Start the moving light after each real baseline screenshot.
// The game, trusted controls, animation and capture clocks keep running.
function withSweep(page: import("playwright-core").Page, cdp: import("playwright-core").CDPSession) {
  let started = false;
  return async (method: string, args: Record<string, unknown>) => {
    const result = await cdp.send(method as "Page.captureScreenshot", args);
    if (!started && method === "Page.captureScreenshot") {
      started = true;
      await page.evaluate("window.sweepStart = performance.now()");
    }
    return result;
  };
}

it("distinguishes cyclic, reversible, self-reported and discrete-snap 2D actions on an animated background", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "action-2d-dyn-"));
  const { executablePath } = await resolveChromiumBinary();
  const browser = await chromium.launch({ headless: true, chromiumSandbox: true, ...(executablePath ? { executablePath } : {}) });
  // Non-shooter 2D warehouse crane with a bright sweeping overhead scanner bar
  const html = `<meta name="viewport" content="width=device-width,initial-scale=1">
    <style>*{margin:0;touch-action:none}</style><canvas width="320" height="240"></canvas><script>
    const ctx = document.querySelector("canvas").getContext("2d");
    let cycles = 0, visorPeak = 0, fake = 0, snapped = 0, tick = 0;
    let mode = "idle", actionStart = 0;
    function render() {
      const now = performance.now();
      tick++;
      // Strong continuous sweeping background scanner across the entire canvas
      ctx.fillStyle = "#141d28";
      ctx.fillRect(0, 0, 320, 240);
      const beamX = window.fixtureBeamX ?? ((now - (window.sweepStart ?? now)) * 0.22) % 360 - 40;
      const g = ctx.createLinearGradient(beamX, 0, beamX + 70, 0);
      g.addColorStop(0, "rgba(255,210,120,0)");
      g.addColorStop(0.5, "rgba(255,220,140,0.85)");
      g.addColorStop(1, "rgba(255,210,120,0)");
      ctx.fillStyle = g;
      ctx.fillRect(beamX, 0, 70, 240);
      // Static corner status panel (small localized settled indicator)
      ctx.fillStyle = "#0b1118";
      ctx.fillRect(268, 204, 44, 28);
      ctx.fillStyle = (cycles > 0 || snapped > 0) ? "#2ef28a" : "#778899";
      ctx.fillRect(276, 212, 28, 12);
      // Articulated crane arm pose during active motion
      if (mode === "cyclic") {
        const p = Math.min(1, (now - actionStart) / 620);
        const lift = Math.sin(p * Math.PI);
        ctx.fillStyle = "#f29c38";
        ctx.fillRect(90, 140 - Math.round(lift * 95), 72, 46);
        if (p >= 1) { mode = "idle"; cycles = 1; }
      } else if (mode === "reversible") {
        const p = Math.min(1, (now - actionStart) / 480);
        const raise = Math.sin(p * Math.PI);
        visorPeak = Math.max(visorPeak, raise);
        ctx.fillStyle = "#53b8ff";
        ctx.fillRect(70, 160 - Math.round(raise * 110), 110, 44);
        if (p >= 1) mode = "idle";
      } else {
        ctx.fillStyle = "#41546b";
        ctx.fillRect(90, 140, 72, 46);
      }
      requestAnimationFrame(render);
    }
    requestAnimationFrame(render);
    onkeydown = e => {
      if (!e.isTrusted) return;
      if (e.code === "KeyC") { mode = "cyclic"; actionStart = performance.now(); }
      if (e.code === "KeyV") { mode = "reversible"; actionStart = performance.now(); }
      if (e.code === "KeyF") { fake = 1; }
      if (e.code === "KeyQ") { snapped = 1; }
    };
    window.snapshot = () => ({ schemaVersion: 1, seed: 7, sceneId: "crane", phase: "playing", tick,
      metrics: { cycles, visorPeak, fake, snapped }, recentEvents: [], objects: [] });
  </script>`;
  const source: ReviewSource = {
    viewport: desktop,
    url: "data:text/html," + encodeURIComponent(html),
    bootTimeoutMs: 5000,
    open: async mode => {
      const page = await browser.newPage({ viewport: desktop, offline: true });
      await page.addInitScript(hostAudioProbeScript(mode));
      const cdp = await page.context().newCDPSession(page);
      return {
        navigate: async url => { await page.goto(url); },
        waitForBootReady: async () => { await page.waitForTimeout(80); },
        triggerRealStart: async () => {},
        evaluate: <T>(expr: string) => page.evaluate<T>(expr),
        readSnapshot: () => page.evaluate<GameSnapshot>("window.snapshot()"),
        sendCdp: withSweep(page, cdp),
        pause: ms => page.waitForTimeout(ms),
        close: async () => { await page.close(); },
        clickPoint: async () => {}, tapPoint: async () => {},
        capturePngBytes: async () => undefined, pageErrors: [], consoleErrors: [], waivedConsoleErrors: [],
      };
    },
  };
  try {
    const probes: ActionProbe[] = [
      { id: "cyclic", action: "Lift crate", expected: "Crane lifts crate and lights bay lamp",
        desktop: [{ type: "key", code: "KeyC", holdMs: 520 }], outcome: eq("cycles", 1), peakMs: 310, observeMs: 350 },
      { id: "reversible", action: "Raise shield", expected: "Visor raises then returns to rest",
        desktop: [{ type: "key", code: "KeyV", holdMs: 420 }], outcome: { operator: "gte", metric: "visorPeak", value: 0.7 }, peakMs: 240, observeMs: 300 },
      { id: "self-reported", action: "Fake claim", expected: "Metric flips without drawing action",
        desktop: [{ type: "key", code: "KeyF", holdMs: 240 }], outcome: eq("fake", 1), peakMs: 120, observeMs: 250 },
      { id: "instant-snap", action: "Snap lamp", expected: "Instant indicator change declared as motion",
        desktop: [{ type: "key", code: "KeyQ", holdMs: 320 }], outcome: eq("snapped", 1), peakMs: 180, observeMs: 250 },
    ];
    const review = (await collectExperienceReview({
      artifact: { artifactDigestHex: "c".repeat(64), builtFromSourceRev: "d".repeat(64) },
      seed: 7, startSceneId: "crane", evidenceOutputDir: root,
      profile: { viewports: [desktop], mandatoryAssertions: [] } as unknown as import("@pressmake/protocol").PlaytestProfile,
      experienceReviewRequest: { audio: "unavailable", intent: "Lift crate, raise shield, check fake claim and snap lamp", actionProbes: probes },
    }, [source], [], []))!;
    const byId = new Map(review.actions!.map(a => [a.id, a]));
    // 1. Cyclic action on dynamic sweeping background: observed with confirmed outcome, distinct transition & distinct settled indicator
    expect(byId.get("cyclic")).toMatchObject({
      status: "observed",
      diagnostics: { outcome: "confirmed", transition: "distinct", result: "distinct", contactVisibility: "unverified", failureCode: "none" },
    });
    // 2. Pure reversible motion returning to rest on dynamic background: observed via distinct transition + confirmed outcome
    expect(byId.get("reversible")).toMatchObject({
      status: "observed",
      diagnostics: { outcome: "confirmed", transition: "distinct", contactVisibility: "unverified", failureCode: "none" },
    });
    // 3. Self-reported fake metric on dynamic background: rejected, both transition and result indistinct
    expect(byId.get("self-reported")).toMatchObject({
      status: "insufficient",
      diagnostics: { outcome: "confirmed", transition: "indistinct", result: "indistinct", contactVisibility: "unverified" },
    });
    // 4. Instantaneous snap declared as motion on dynamic background: transition rejected, confirmed outcome + distinct result retained
    expect(byId.get("instant-snap")).toMatchObject({
      status: "insufficient",
      diagnostics: { outcome: "confirmed", transition: "indistinct", result: "distinct", contactVisibility: "unverified" },
    });
    // Reproduce a high-noise end frame deterministically. Only the scanner
    // is phase-locked. The lamp must still respond to trusted native input.
    let opened = 0;
    const fixed: ReviewSource = { ...source, open: async mode => {
      const session = await source.open(mode);
      const beam = opened++ < 2 ? 250 : 228;
      let first = true;
      return { ...session, sendCdp: async (method, args) => {
        if (method === "Page.captureScreenshot") {
          await session.evaluate(`new Promise(done => {
            window.fixtureBeamX = ${first ? -10 : beam};
            requestAnimationFrame(() => requestAnimationFrame(() => done(true)));
          })`);
          first = false;
        }
        return session.sendCdp(method, args);
      } };
    } };
    // The second observation ends halfway through this interval. Leave
    // room for two animation frames and a real screenshot before the first.
    const result = await collectExperienceReview({
      artifact: { artifactDigestHex: "c".repeat(64), builtFromSourceRev: "d".repeat(64) },
      seed: 7, startSceneId: "crane", evidenceOutputDir: root,
      profile: { viewports: [desktop], mandatoryAssertions: [] } as unknown as import("@pressmake/protocol").PlaytestProfile,
      experienceReviewRequest: { audio: "unavailable", intent: "Toggle a lamp", actionProbes: [
        { id: "switch", action: "Toggle lamp", expected: "Lamp turns green", mode: "discrete",
          desktop: [{ type: "key", code: "KeyQ", holdMs: 40 }], outcome: eq("snapped", 1), observeMs: 900 },
        { id: "fake", action: "Fake claim", expected: "No light", mode: "discrete",
          desktop: [{ type: "key", code: "KeyF", holdMs: 40 }], outcome: eq("fake", 1), observeMs: 900 },
      ] },
    }, [fixed], [], []);
    expect(result?.actions).toMatchObject([
      { id: "switch", captures: 8, status: "observed", diagnostics: { outcome: "confirmed", transition: "not_applicable", result: "distinct" } },
      { id: "fake", captures: 4, status: "insufficient", diagnostics: { outcome: "confirmed", result: "indistinct" } },
    ]);
    for (const action of review.actions!) {
      await readActionMedia(root, action, new AbortController().signal);
    }
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
}, 45_000);

it("recovers multi-part 3D exposure away from an off-screen trough while rejecting dynamic-light fakes", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "action-3d-crane-"));
  const runtimeDir = fileURLToPath(new URL("../../three-runtime/dist/", import.meta.url));
  const threeDir = path.dirname(path.dirname(createRequire(new URL("../../three-runtime/package.json", import.meta.url)).resolve("three")));
  const origin = "https://crane3d.invalid";
  const vp3d = { id: "desktop" as const, width: 480, height: 300, hasTouch: false, isMobile: false };
  const fixture = `<style>body{margin:0;overflow:hidden}</style>
    <script type="importmap">{"imports":{"three":"/three/build/three.module.js"}}</script>
    <script type="module">
      import * as T from "three";
      import { registerSceneProbe } from "/runtime/scene-probe.js";
      const scene = new T.Scene();
      const camera = new T.PerspectiveCamera(50, innerWidth / innerHeight, 0.1, 100);
      camera.position.set(0, 0, 5);
      scene.add(camera);
      const renderer = new T.WebGLRenderer({ preserveDrawingBuffer: true });
      renderer.setSize(innerWidth, innerHeight);
      renderer.setClearColor(0x111a26);
      document.body.append(renderer.domElement);
      const floor = new T.Mesh(new T.BoxGeometry(10, 0.2, 6), new T.MeshBasicMaterial({ color: 0x223347 }));
      floor.position.set(0, -2.1, -1.5);
      scene.add(floor);
      // Continuous sweeping background beacon across the warehouse wall
      const beacon = new T.Mesh(new T.BoxGeometry(0.9, 3.6, 0.2), new T.MeshBasicMaterial({ color: 0xe6b85c }));
      beacon.position.set(-3, 0.2, -3.5);
      scene.add(beacon);
      // Small settled bay indicator block in upper-right corner
      const indicatorMat = new T.MeshBasicMaterial({ color: 0x4b5d73 });
      const indicator = new T.Mesh(new T.BoxGeometry(0.45, 0.45, 0.2), indicatorMat);
      indicator.position.set(2.4, 1.35, -0.5);
      scene.add(indicator);
      // Articulated 3-part mechanical hoist attached near camera: boom, clamp, cargo crate
      const rig = new T.Group();
      camera.add(rig);
      const boom = new T.Mesh(new T.BoxGeometry(0.45, 0.9, 0.35), new T.MeshBasicMaterial({ color: 0xd97724 }));
      const clamp = new T.Mesh(new T.BoxGeometry(0.65, 0.35, 0.35), new T.MeshBasicMaterial({ color: 0x58a6ff }));
      const crate = new T.Mesh(new T.BoxGeometry(0.75, 0.65, 0.45), new T.MeshBasicMaterial({ color: 0x3fb950 }));
      rig.add(boom, clamp, crate);
      const setStowed = () => {
        boom.position.set(-1.3, -2.6, -2.2);
        clamp.position.set(0, -2.8, -2.2);
        crate.position.set(0.6, -2.9, -2.2);
      };
      setStowed();
      registerSceneProbe({ renderer, scene, camera, auditOriginalGeometry: true, getHeroObject: () => rig });
      let tick = 0, delivered = 0, fake = 0, action = "idle", start = 0;
      function frame() {
        const now = performance.now();
        tick++;
        beacon.position.x = Math.sin((now - (window.sweepStart ?? now)) * 0.004) * 3.4;
        if (action === "hoist") {
          const p = Math.min(1, (now - start) / 1700);
          // Two high-exposure in-frame peaks (~0.25 and ~0.78) with a deep off-screen trough around p=0.50 (peakMs=825)!
          if (p >= 0.42 && p <= 0.60) {
            boom.position.set(-0.5, -1.65, -2.2);
            clamp.position.set(0, -2.55, -2.2);
            crate.position.set(0.5, -2.75, -2.2);
          } else if (p < 0.92) {
            const wave = Math.sin(p * Math.PI);
            boom.position.set(-0.55, -0.35 + wave * 0.35, -2.2);
            clamp.position.set(0.0, -0.25 + wave * 0.35, -2.2);
            crate.position.set(0.58, -0.30 + wave * 0.35, -2.2);
          } else {
            setStowed();
          }
          if (p >= 1) {
            action = "idle";
            delivered = 1;
            indicatorMat.color.setHex(0x2ef28a);
            setStowed();
          }
        }
        renderer.render(scene, camera);
        requestAnimationFrame(frame);
      }
      requestAnimationFrame(frame);
      onkeydown = e => {
        if (!e.isTrusted) return;
        if (e.code === "KeyL") { action = "hoist"; start = performance.now(); }
        if (e.code === "KeyN") { fake = 1; }
      };
      window.snapshot = () => ({ schemaVersion: 1, seed: 11, sceneId: "hoist", phase: "playing", tick,
        metrics: { delivered, fake }, recentEvents: [], objects: [] });
    </script>`;
  const { executablePath } = await resolveChromiumBinary();
  const browser = await chromium.launch({
    headless: true, chromiumSandbox: true,
    ...(executablePath ? { executablePath } : {}),
    args: chromiumRenderingArgs(true, process.env.PRESSMAKE_REQUIRE_HARDWARE_3D === "1"),
  });
  const source: ReviewSource = {
    viewport: vp3d,
    url: origin + "/",
    bootTimeoutMs: 10000,
    open: async mode => {
      const page = await browser.newPage({ viewport: vp3d });
      await page.addInitScript(IN_PAGE_INSTALL_GAMEPLAY_CANVAS_PROBE_FN);
      await page.addInitScript(hostAudioProbeScript(mode));
      await page.route("**/*", async route => {
        const u = new URL(route.request().url());
        if (u.origin !== origin) return route.abort();
        if (u.pathname === "/") return route.fulfill({ contentType: "text/html", body: fixture });
        const base = u.pathname.startsWith("/runtime/") ? runtimeDir : threeDir;
        return route.fulfill({ path: path.join(base, u.pathname.replace(/^\/(runtime|three)\//, "")), contentType: "text/javascript" });
      });
      const cdp = await page.context().newCDPSession(page);
      return {
        navigate: async url => { await page.goto(url); },
        waitForBootReady: async () => { await page.waitForFunction("!!window.snapshot"); await page.waitForTimeout(100); },
        triggerRealStart: async () => {},
        evaluate: <T>(expr: string) => page.evaluate<T>(expr),
        readSnapshot: () => page.evaluate<GameSnapshot>("window.snapshot()"),
        sendCdp: withSweep(page, cdp),
        pause: ms => page.waitForTimeout(ms),
        close: async () => { await page.close(); },
        clickPoint: async () => {}, tapPoint: async () => {},
        capturePngBytes: async () => undefined, pageErrors: [], consoleErrors: [], waivedConsoleErrors: [],
      };
    },
  };
  try {
    const probes: ActionProbe[] = [
      // Center the requested trough at a scheduled hold capture (55%).
      // Keep adjacent captures clear even when rendering takes another frame.
      { id: "hoist", action: "Hoist cargo", expected: "Boom, clamp and crate appear in frame then light bay indicator",
        desktop: [{ type: "key", code: "KeyL", holdMs: 1500 }], outcome: eq("delivered", 1), peakMs: 825, observeMs: 450 },
      { id: "beacon-fake", action: "Fake hoist", expected: "Metric claims delivery without moving 3D parts",
        desktop: [{ type: "key", code: "KeyN", holdMs: 300 }], outcome: eq("fake", 1), peakMs: 150, observeMs: 300 },
    ];
    const review = (await collectExperienceReview({
      artifact: { artifactDigestHex: "e".repeat(64), builtFromSourceRev: "f".repeat(64) },
      seed: 11, startSceneId: "hoist", evidenceOutputDir: root,
      profile: { viewports: [vp3d], mandatoryAssertions: [] } as unknown as import("@pressmake/protocol").PlaytestProfile,
      experienceReviewRequest: { audio: "unavailable", intent: "Hoist cargo and reject fake hoist", actionProbes: probes },
    }, [source], [], []))!;
    const hoist = review.actions!.find(a => a.id === "hoist")!;
    const fake3d = review.actions!.find(a => a.id === "beacon-fake")!;
    expect(hoist.status).toBe("observed");
    expect(hoist.diagnostics).toMatchObject({
      outcome: "confirmed", transition: "distinct", result: "distinct", contactVisibility: "unverified", failureCode: "none",
    });
    expect(hoist.diagnostics?.selection?.promotedForExposure).toBe(true);
    expect(hoist.diagnostics?.selection?.selectedExposureScore).toBeGreaterThan(hoist.diagnostics?.selection?.anchorExposureScore ?? 0);
    // Selected peak must have moved away from the off-screen trough (714..1020ms) into an exposed multi-part phase
    const peakAt = hoist.frames[1]!.atMs;
    expect(peakAt < 714 || peakAt > 1020).toBe(true);
    expect(hoist.diagnostics?.selection?.unclippedRisingParts).toBeGreaterThanOrEqual(2);
    // Dynamic-beacon 3D fake must be rejected cleanly
    expect(fake3d).toMatchObject({
      status: "insufficient",
      diagnostics: { outcome: "confirmed", transition: "indistinct", result: "indistinct", contactVisibility: "unverified" },
    });
    await readActionMedia(root, hoist, new AbortController().signal);
    await readActionMedia(root, fake3d, new AbortController().signal);
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
}, 45_000);

it("keeps a held chord peak inside the simultaneous trusted edges, including partial releases", () => {
  const shot = (start: number, c: number) => {
    const snapshot = { metrics: {} } as GameSnapshot;
    const png = encodePngRgba({ width: 16, height: 16, rgba: Buffer.alloc(16 * 16 * 4, c) });
    return { start, end: start + 6, snapshot, endSnapshot: snapshot, png };
  };
  const source = { viewport: { width: 16, height: 16 } } as ReviewSource;
  const inputs = [0, 300, 450, 900].map((atMs, i) =>
    ({ step: 0, down: i < 2, control: i % 2 ? "KeyB" : "KeyA", atMs }));
  const probe = { id: "pair", action: "Lift", expected: "Raised", anchor: "held" as const };
  const shots = [shot(-10, 0), shot(80, 250), shot(330, 60), shot(520, 200), shot(1100, 30)];
  expect(selectActionFrames({ inputs, shots }, probe, source).peak?.s.start).toBe(330);
  expect(selectActionFrames({ inputs, shots: shots.filter(s => s.start !== 330) }, probe, source).peak).toBeUndefined();
});

import { expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { crc32 } from "node:zlib";
import { ActionEvidenceSchema, ActionProbesSchema, actionInputsMatch, type ActionProbe, type GameSnapshot } from "@pressmake/protocol";
import { chromium, resolveChromiumBinary } from "./browser.js";
import { actionPlans, actionReviewDigest, legacyBindings, uncoveredBindings } from "./action-plan.js";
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

it("uses real Chromium events, isolated idle controls and native 2D poses, including a non-ticking board", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "action-review-"));
  const { executablePath } = await resolveChromiumBinary();
  const browser = await chromium.launch({ headless: true, chromiumSandbox: true, ...(executablePath ? { executablePath } : {}) });
  let pages = 0;
  let cancelAfterFirstBatch: AbortController | undefined;
  let batchCloses = 0;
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
      pages++;
      const page = await browser.newPage({ viewport: desktop, hasTouch: touch, isMobile: touch, offline: true });
      await page.addInitScript(hostAudioProbeScript(mode));
      const cdp = await page.context().newCDPSession(page);
      return {
        navigate: async url => { await page.goto(url); },
        waitForBootReady: async () => {}, triggerRealStart: async () => {},
        evaluate: <T>(expr: string) => page.evaluate<T>(expr),
        readSnapshot: () => page.evaluate<GameSnapshot>("window.snapshot()"),
        sendCdp: (method, args) => cdp.send(method as "Page.captureScreenshot", args),
        pause: ms => page.waitForTimeout(ms),
        close: async () => {
          await page.close();
          if (cancelAfterFirstBatch && ++batchCloses === 12) cancelAfterFirstBatch.abort();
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
    expect(await inspect([tap], undefined, true)).toBeUndefined();
    expect(pages).toBe(0);
    const held: ActionProbe = { ...delayed, id: "hold", desktop: [{ type: "key", code: "KeyH", holdMs: 450 }],
      precondition: undefined, anchor: "held", observeMs: 200 };
    const review = (await inspect([delayed, held, tap, { ...tap, id: "also-paint" }]))!;
    expect(review.actions?.map(a => [a.id, a.status])).toEqual([
      ["open", "observed"], ["hold", "observed"], ["paint", "observed"], ["also-paint", "unavailable"],
    ]);
    expect(pages).toBe(6);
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
    const cells = Array.from({ length: 7 }, (_, i): ActionProbe => ({
      id: "cell-" + i, action: "Place " + i, expected: "Cell is painted", mode: "discrete",
      desktop: [{ type: "key", code: "Digit" + (i + 1), holdMs: 20 }], outcome: eq("pose", i+1), observeMs: 100,
    }));
    const first = cells.slice(0,6);
    const startPages = pages;
    expect(await inspect(cells)).toBeUndefined(); // oversized direct request
    expect(pages).toBe(startPages);
    const batched = await inspect(first, undefined, false, [[cells[6]!, { ...cells[0]!, id: "duplicate" }]]);
    expect(batched?.actions?.filter(a => a.status === "observed").map(a => a.id)).toEqual(cells.map(c => c.id));
    expect(batched?.actions?.at(-1)).toMatchObject({ id: "duplicate", status: "unavailable", captures: 0 });
    expect(pages - startPages).toBe(14);
    cancelAfterFirstBatch = new AbortController();
    await expect(inspect(first, cancelAfterFirstBatch.signal, false, [[cells[6]!]])).rejects.toMatchObject({ name: "AbortError" });
    expect(batchCloses).toBe(12);
    expect(browser.contexts()).toHaveLength(0);
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});

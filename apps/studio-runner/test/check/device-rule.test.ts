import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { starterManifests } from "@pressmake/cloud-contract/fixtures/web-studio-fixtures";
import { declaredRule, RulePlanSchema } from "@pressmake/cloud-contract/studio/device-rule";
import type { ExperienceProbe, GameSnapshot } from "@pressmake/protocol";
import { PlayDeclarationsSchema } from "@pressmake/protocol/play";
import { normalizeAndHashManifest, sha256Hex } from "@pressmake/protocol/node";
import { replayExperience } from "@pressmake/playtest/kernel";
import { checkPolicies, voxaPlayChromiumArgs, withStartedVoxaPlayGame } from "@pressmake/playtest/voxa-play";
import { chromium, type Browser } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { observeRule } from "../../src/check/device-rule.js";

const template = starterManifests[0];
const declarations = PlayDeclarationsSchema.strip().parse({ ...template, graphics: { backend: "canvas2d", memoryRisk: "low" } });
const tap = { type: "tap", at: { x: .5, y: .5 } } as const;
const key = { type: "key", code: "Space" } as const;
const drag = { type: "drag", from: { target: "left" }, to: { target: "right" }, steps: 4 } as const;
const swipe = { ...drag, from: { x: .15, y: .5 }, to: { x: .85, y: .5 } };
const until = { condition: { operator: "eq", metric: "ready", value: true }, timeoutMs: 1600 } as const;
type Fixture = {
  name: string;
  touch?: boolean;
  steps: ExperienceProbe["desktop"];
  score?: number;
  verdict: "matched" | "mismatch" | "unverified";
};

const paths: Fixture[] = [
  { name: "key", steps: [key], verdict: "matched" },
  { name: "quick", touch: true, steps: [tap], verdict: "matched" },
  { name: "hold", steps: [{ ...tap, holdMs: 100 }], score: 2, verdict: "matched" },
  { name: "drop", steps: [drag], verdict: "matched" },
  { name: "bad-drop", touch: true, steps: [swipe], verdict: "mismatch" },
  { name: "cancel", touch: true, steps: [{ ...swipe, cancel: true }], score: -1, verdict: "matched" },
  { name: "two", touch: true, steps: [{ type: "multiTap", points: [swipe.from, swipe.to] }], verdict: "matched" },
  { name: "pinch", touch: true, steps: [{ type: "multiTap", points: [
    { target: "pinch--left--innerLeft" }, { target: "pinch--right--innerRight" },
  ] }], verdict: "matched" },
  { name: "delayed", steps: [key, { type: "wait", until }], verdict: "matched" },
  { name: "conditional", steps: [{ ...key, until }], verdict: "matched" },
  { name: "wrong", steps: [{ type: "tap", at: { target: "absent" } }], verdict: "unverified" },
  { name: "occluded", touch: true, steps: [{ type: "tap", at: drag.from }], verdict: "unverified" },
];

it("keeps an unbound legacy rule pending and rejects executable steps", () => {
  const legacy = {
    schemaVersion: 1, gameTitle: "Drop", engineId: "phaser-2d", coreFantasy: "Stack",
    coreLoop: "Drop blocks", keyChoices: ["Drop"], lockedRules: [],
    visualDirection: { palette: [], camera: "fixed", readabilityHierarchy: ["blocks"], uiSafeZones: "edges" },
    audioDirection: { mood: "quiet" },
    experienceProbe: { action: "Drop", expected: "Placed", desktop: [drag], mobile: [swipe],
      metric: { name: "score", equals: 1 } },
    gameplayRule: { kind: "contrast", quote: "One block only", path: "repeat",
      expected: "Denied", metric: { name: "denied", equals: true } },
  };
  expect(declaredRule(legacy)).toBe("pending");
  expect(declaredRule({ ...legacy, creatorRequest: "Stack blocks" })).toBe("pending");
  const bound = declaredRule({ ...legacy, creatorRequest: "One block only" });
  expect(bound).toMatchObject({ contrast: { desktop: [drag, drag], mobile: [swipe, swipe] } });
  for (const step of [{ ...drag, script: "forbidden" }, { type: "evaluate", code: "forbidden" }]) {
    expect(RulePlanSchema.safeParse({ primary: { desktop: [step], mobile: [tap] }, contrast: legacy.experienceProbe }).success)
      .toBe(false);
  }
});

const negatives: Fixture[] = [
  { name: "ambiguous", steps: [{ type: "tap", at: drag.from }], verdict: "unverified" },
  { name: "disabled", steps: [{ type: "tap", at: drag.from }], verdict: "unverified" },
  { name: "timed-out", steps: [{ ...key, until: { ...until, timeoutMs: 150 } }], verdict: "unverified" },
  { name: "bad-cancel", touch: true, steps: [{ ...swipe, to: tap.at, cancel: true }], score: -1, verdict: "mismatch" },
];

// A sealed fixture with independent browser telemetry. Never derive its score from the host trace.
function game(mode: string) {
  return `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{margin:0;height:100vh;background:#567;touch-action:none}button{position:absolute;left:40%;top:40%;padding:30px}
div{position:fixed;width:10vw;height:20vh;top:40%;background:#fd8;touch-action:none}</style>
<button>Start</button><main hidden>
<div id="left" data-pm-action="left" style="left:10%"></div>
<div id="right" data-voxa-action="right" style="left:80%"></div>
<div id="innerLeft" data-pm-control="innerLeft" style="left:30%"></div>
<div id="innerRight" data-pm-gesture-zone="innerRight" style="left:60%"></div></main>
<script>
const mode = ${JSON.stringify(mode)};
const {parentOrigin, identity, challenge} = JSON.parse(new URLSearchParams(location.hash.slice(1)).get("voxaPlay"));
const button = document.querySelector("button"), main = document.querySelector("main");
let seq = 0, port, request, tick = 0, score = 0, ready = false, down = 0, moved = false, committed = false;
const active = new Map();
const message = (type, payload, requestId = "boot") => ({...identity, version:1, seq:++seq, type, payload, requestId});
addEventListener("message", e => {
  if (e.source !== parent || e.origin !== parentOrigin || e.data.type !== "READY" || e.data.payload.challenge !== challenge) return;
  port = e.ports[0];
  port.onmessage = e => { if (e.data.type === "START") request = e.data.requestId; };
  port.postMessage(message("FIRST_FRAME", {width: innerWidth, height: innerHeight}));
  port.postMessage(message("INPUT_READY", {}));
});
parent.postMessage(message("HELLO", {challenge, declarations: ${JSON.stringify(declarations)}}), parentOrigin);
button.onclick = () => {
  button.hidden = true;
  main.hidden = false;
  if (mode === "occluded") main.insertAdjacentHTML("beforeend", '<div style="left:10%"></div>');
  if (mode === "ambiguous") document.querySelector("#right").setAttribute("data-pm-control", "left");
  if (mode === "disabled") document.querySelector("#left").setAttribute("aria-disabled", "true");
  setInterval(() => tick++, 10);
  port.postMessage(message("STARTED", {roundId:"round"}, request));
};
for (const name of ["keydown","keyup","pointerdown","pointermove","pointerup","pointercancel"]) {
  addEventListener(name, e => {
    if (!button.hidden || !e.isTrusted || (name === "pointermove" && !active.size)) return;
    const id = e.pointerId ?? e.code;
    if (name.endsWith("down")) {
      down = performance.now();
      active.set(id, e.clientX);
      if (active.size === 2 && mode === "two") score = 1;
      if (mode === "conditional" || mode === "delayed") setTimeout(() => {
        ready = true;
        if (mode === "delayed") score = 1;
      }, mode === "delayed" ? 1050 : 350);
    } else if (name === "pointermove") {
      active.set(id, e.clientX);
      moved = true;
      if (mode === "pinch" && active.size === 2) {
        const [a,b] = active.values();
        if (Math.abs(a-b) < innerWidth * .4) score = 1;
      }
    } else {
      active.delete(id);
      if (mode.endsWith("cancel")) { committed = name === "pointerup" || mode === "bad-cancel"; score = moved ? -1 : 0; }
      else if (mode.endsWith("drop")) {
        if (moved && name === "pointerup" && e.clientX > innerWidth * .8) score = 1;
        committed = mode === "bad-drop";
      } else if (mode === "conditional") score = ready ? 1 : 0;
      else if (!["delayed","two","pinch"].includes(mode)) score = performance.now() - down < 100 ? 1 : 2;
    }
    console.debug("edge " + JSON.stringify([name, e.code || e.pointerType, e.target.id, tick, performance.now() - down, score]));
  });
}
window.__PRESSMAKE__ = {getSnapshot: () => {
  console.debug("sample " + JSON.stringify({tick, score, ready, committed}));
  return {schemaVersion:1, seed:1, sceneId:"test", phase:"playing", tick, metrics:{score, ready, committed}, objects:[], recentEvents:[]};
}};
</script>`;
}

describe.runIf(process.env.VOXA_CHECK_BROWSER_SMOKE === "1")("sealed gesture parity", () => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await chromium.launch({
      ...(process.platform === "darwin" ? { channel: "chrome" } : {}),
      headless: true, chromiumSandbox: true, env: {},
      args: [...voxaPlayChromiumArgs, "--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
    });
  });
  afterAll(async () => { await browser?.close(); });

  it.each([...paths, ...negatives])("$name", async ({ name, touch, steps, score, verdict }) => {
    const outDir = await mkdtemp(join(tmpdir(), "voxa-parity-"));
    try {
      const html = game(name);
      await writeFile(join(outDir, "index.html"), html);
      const bytes = Buffer.byteLength(html);
      const { canonicalManifest, ...identity } = normalizeAndHashManifest({
        schemaVersion: 1, engineId: template.engine, entry: "index.html", servingProfile: "standard-static",
        files: [{ path: "index.html", bytes, sha256Hex: sha256Hex(html), contentType: "text/html; charset=utf-8" }],
        totalBytes: bytes,
      });
      const artifact = { ...identity, manifest: canonicalManifest, outDir, durationMs: 0, warnings: [] };
      const policy = touch ? "feed_portrait" : "feed_desktop";
      const { width, height, deviceProfile } = checkPolicies[policy];
      const input = { artifactDigest: identity.artifactDigestHex, policy, deviceProfile, challenge: "x".repeat(32),
        policyVersion: "test", releaseId: template.releaseId, declarations } as const;
      const path = { desktop: touch ? [key] : steps, mobile: touch ? steps : [tap],
        metric: { name: "score", equals: score ?? 1 }, finalState: { name: "committed", equals: false } };
      const plan = RulePlanSchema.parse({ primary: path, contrast: path });
      type Edge = [string, string, string, number, number, number];
      type State = { tick: number; score: number; ready: boolean; committed: boolean };
      const traces: { edges: Edge[]; samples: State[] }[] = [];
      const inspect = async () => {
        const edges: Edge[] = [], samples: State[] = [];
        traces.push({ edges, samples });
        browser.contexts().at(-1)!.pages()[0]!.on("console", message => {
          if (message.text().startsWith("edge ")) edges.push(JSON.parse(message.text().slice(5)));
          if (message.text().startsWith("sample ")) samples.push(JSON.parse(message.text().slice(7)));
        });
      };
      const desktop = await withStartedVoxaPlayGame(browser, artifact, input, inspect, async (page, child) => {
        const session = await page.context().newCDPSession(page);
        try {
          await replayExperience({ ...plan.primary, action: name, expected: "Score changes" },
            { id: touch ? "mobile" : "desktop", hasTouch: !!touch, isMobile: !!touch, width, height }, {
              evaluate: script => child.evaluate(script),
              send: (method, params) => session.send(method, params),
              pause: ms => page.clock.runFor(ms),
              readSnapshot: () => child.evaluate<GameSnapshot>("window.__PRESSMAKE__.getSnapshot()"),
            }, []);
          return "matched";
        } catch (error) {
          return error instanceof Error && "code" in error && error.code === "REPLAY_MISMATCH" ? "mismatch" : "unverified";
        } finally { await session.detach(); }
      });
      const cloud = await observeRule(browser, artifact, input, plan, inspect);
      if (process.env.VOXA_GESTURE_TELEMETRY === "1") console.info(JSON.stringify({ name, desktop, cloud: cloud.result, traces }));
      expect(desktop).toBe(verdict);
      expect(cloud).toEqual({ profile: deviceProfile, result: verdict, ...(verdict === "matched" ? {} : { phase: "primary" }) });
      const [local, remote] = traces;
      if (verdict === "unverified") {
        for (const trace of [local!, remote!]) {
          expect(trace.edges.map(e => e[0])).toEqual(name === "timed-out" ? ["keydown", "keyup"] : []);
          if (name === "timed-out") expect(trace.edges.at(-1)![4]).toBeLessThanOrEqual(150);
        }
        return;
      }
      // Chromium may coalesce intermediate moves. Compare all physical edges
      // and the business result, and require motion on both paths independently.
      const boundary = (e: Edge) => e[0] !== "pointermove";
      expect(remote!.edges.filter(boundary)).toEqual(local!.edges.filter(boundary));
      expect(remote!.samples.at(-1)).toEqual(local!.samples.at(-1));
      for (const { edges, samples } of [local!, remote!]) {
        expect(samples[0]?.score).toBe(0);
        expect(samples.at(-1)).toMatchObject({ score: score ?? 1, committed: verdict === "mismatch" });
        if (steps[0]!.type === "drag" || name === "pinch") expect(edges.some(e => !boundary(e))).toBe(true);
        if (steps[0]!.type === "multiTap")
          expect(edges.filter(boundary).map(e => e[0])).toEqual(["pointerdown", "pointerdown", "pointerup", "pointerup"]);
        if (name.endsWith("cancel")) expect(edges.at(-1)?.[0]).toBe("pointercancel");
        if (name === "delayed") expect(edges.at(-1)?.[5]).toBe(0);
      }
      if (verdict === "matched") {
        expect(traces[2]!.edges).toEqual([]);
        expect(traces[2]!.samples.at(-1)).toMatchObject({ tick: local!.samples.at(-1)!.tick, score: 0 });
      }
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  }, 30_000);
});

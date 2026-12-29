import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  creationMediaPolicy, type ExperienceProbe, type ExperienceReviewRequest, type GameSnapshot, type PlaytestEvidence,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import type { Browser } from "playwright-core";
import { afterAll, beforeAll, expect, it } from "vitest";
import { chromium, resolveChromiumBinary } from "./browser.js";
import { collectExperienceReview, hostAudioProbeScript, type ReviewSource } from "./experience-review.js";

const views = (["desktop", "mobile"] as const).map(id => ({
  id, width: 320, height: 240, hasTouch: id === "mobile", isMobile: id === "mobile",
}));
type Device = typeof views[number]["id"];
const fold: ExperienceProbe = {
  action: "Fold the paper", expected: "The crane folds", metric: { name: "folded", equals: true },
  desktop: [{ type: "key", code: "KeyF", holdMs: 70 }],
  mobile: [{ type: "drag", from: { x: 0.25, y: 0.5 }, to: { x: 0.75, y: 0.5 }, steps: 4, durationMs: 80 }],
};
const withFinal: ExperienceProbe = { ...fold, metric: { name: "crease", equals: true }, finalState: fold.metric };
const light = { name: "light", equals: true };
const intent = "Upgrade the paper texture";
const direction = { aim: "Fold", chosen: "Crease", over: "Rotate", keep: "Paper curl" };
type Base = { revision: number; sourceRev: string; evidence: PlaytestEvidence };
type Result = { detail: string; verdict: string; rows: { id: Device; verdict: string }[]; lossKey?: string };
let replay: {
  editBaseline(ctx: unknown): Base;
  editReplayFeedback(base: Base, ev: PlaytestEvidence, source: string, artifact: string, english: boolean, prompt: string): Result;
};
let options: (ctx: unknown, design: unknown, ids: undefined, request: string) => { experienceReviewRequest?: ExperienceReviewRequest };
let browser: Browser;

function baseline(evidence: PlaytestEvidence, revision: number, parent?: Base) {
  const sourceRev = evidence.experienceReview!.sourceRev!;
  const ctx = {
    project: { projectId: "origami", mediaPolicy: creationMediaPolicy(intent) },
    ledger: {
      getProjectSyncState: () => ({ previewRev: revision, casVersion: revision }),
      getRevision: (_: string, rev: number) => rev === revision ?
        { projectId: "origami", revision, sourceRev, evidenceId: evidence.evidenceId,
          artifactDigestHex: evidence.artifactDigestHex, parentRevision: parent?.revision } :
        parent && { projectId: "origami", revision: parent.revision, sourceRev: parent.sourceRev, evidenceId: parent.evidence.evidenceId },
      getEvidence: () => evidence, getProjectPolicy: () => ({ expectedSuiteVersion: "1", profile: { viewports: views } }),
    },
  };
  const base = replay.editBaseline(ctx);
  expect(base).toBeDefined();
  return { ctx, base };
}

// The game only reacts to a trusted key release or a completed touch drag.
// The fixture supplies the surrounding gate assertions. Controls, snapshots,
// timings and media are collected by the production Chromium reviewer.
async function turn(id: string, probe: ExperienceProbe, request?: ExperienceReviewRequest, fixture: {
  broken?: Device; delayMs?: number; regression?: ExperienceProbe; unavailablePrimary?: Device; remapped?: boolean;
} = {}) {
  const { broken, delayMs = 0, regression, unavailablePrimary } = fixture;
  const root = await mkdtemp(path.join(os.tmpdir(), "edit-fold-"));
  const sourceRev = sha256Hex(id), artifactDigestHex = sha256Hex("build-" + id);
  const opens = { desktop: 0, mobile: 0 };
  const sources: ReviewSource[] = views.map(viewport => ({
    viewport, bootTimeoutMs: 5000,
    url: "data:text/html," + encodeURIComponent(`<meta name="viewport" content="width=device-width,initial-scale=1">
      <style>*{touch-action:none}</style><body><script>
      let tick=0, folded=false, crease=false, light=false, start;
      requestAnimationFrame(function advance(){ tick++; requestAnimationFrame(advance) });
      function finish(){
        crease=light=true;
        document.body.style.background="orange";
        if (${broken !== viewport.id}) setTimeout(()=>{
          folded=true; document.body.style.background="navy";
        }, ${delayMs});
      }
      onkeydown=e=>{ if(e.isTrusted) start=e.code };
      onkeyup=e=>{ if(e.isTrusted && start===e.code &&
        ${fixture.remapped ? '["KeyE"]' : '["KeyF","KeyE"]'}.includes(e.code)) finish() };
      onpointerdown=e=>{ if(e.isTrusted && e.pointerType==="touch") start=e.clientX };
      onpointerup=e=>{ if(e.isTrusted && e.pointerType==="touch" && Math.abs(e.clientX-start)>100) finish() };
      window.snapshot=()=>({schemaVersion:1,seed:17,sceneId:"paper",phase:"playing",tick,
        metrics:{folded,crease,light},recentEvents:[],objects:[]});
      window.__PRESSMAKE__={getSnapshot:window.snapshot};
    </script>`),
    async open(mode) {
      opens[viewport.id]++;
      if (unavailablePrimary === viewport.id && opens[viewport.id] === 1) throw Error("Primary unavailable");
      const page = await browser.newPage({ viewport, hasTouch: viewport.hasTouch, isMobile: viewport.isMobile, offline: true });
      const pageErrors: string[] = [];
      page.on("pageerror", error => pageErrors.push(error.message));
      await page.addInitScript(hostAudioProbeScript(mode));
      const cdp = await page.context().newCDPSession(page);
      return {
        navigate: async url => { await page.goto(url); },
        waitForBootReady: async () => {}, triggerRealStart: async () => {},
        evaluate: <T>(script: string) => page.evaluate<T>(script),
        readSnapshot: () => page.evaluate<GameSnapshot>("window.snapshot()"),
        sendCdp: (method, args) => cdp.send(method as "Page.captureScreenshot", args),
        pause: ms => delay(ms), close: () => page.close(),
        clickPoint: async () => {}, tapPoint: async () => {},
        capturePngBytes: async () => undefined, pageErrors, consoleErrors: [], waivedConsoleErrors: [],
      };
    },
  }));
  try {
    const assertions = views.flatMap(({ id: viewportId }) => ["real_input_moves_player", "representative_action_replayed"]
      .map(name => ({ id: name, name, mandatory: true, passed: true, viewportId })));
    const experienceReview = await collectExperienceReview({
      artifact: { artifactDigestHex, builtFromSourceRev: sourceRev }, seed: 17, startSceneId: "paper",
      evidenceOutputDir: root, profile: { engineId: "phaser-2d", viewports: views, mandatoryAssertions: [],
        experienceProbe: probe, ...(regression ? { regressionProbes: [regression] } : {}),
        bootTimeoutMs: 5000, requiresWebGL: false, requiresPressMakeHook: true, defaultSceneId: "paper", defaultSeed: 17 },
      ...(request ? { experienceReviewRequest: request } : {}),
    }, sources, assertions, []);
    const ev: PlaytestEvidence = {
      experienceProbe: probe, artifactDigestHex, evidenceId: id, seed: 17, startSceneId: "paper",
      testSuiteVersion: "1", verificationTrack: "full_gate", verificationLevel: "gameplay_verified",
      promotable: true, pageErrors: [], consoleErrors: [], assertions, experienceReview,
      hookDetected: true, smokePromotionAuthorized: false, gameplayMode: "action", durationMs: 1,
      contactSheetPaths: [], waivedConsoleErrors: [], createdAt: new Date().toISOString(),
      environments: views.map(v => ({ viewportId: v.id, viewportWidth: v.width, viewportHeight: v.height,
        browserName: "chromium", browserVersion: browser.version(), gpuBackend: "unknown", renderMode: "software", webgl2Available: false })),
    };
    return { ev, opens, sourceRev, artifactDigestHex };
  } finally { await rm(root, { recursive: true, force: true }); }
}

const parents = new Map<ExperienceProbe, ReturnType<typeof baseline>>();
beforeAll(async () => {
  replay = await import(new URL("../../studio-host/dist/host/turn-helpers/edit-replay.js", import.meta.url).href);
  options = (await import(new URL("../../studio-host/dist/host/turn-helpers/experience-review.js", import.meta.url).href)).experienceReviewOptions;
  const { executablePath } = await resolveChromiumBinary();
  browser = await chromium.launch({ headless: true, chromiumSandbox: true, ...(executablePath ? { executablePath } : {}) });
  for (const probe of [fold, withFinal]) {
    const v1 = await turn("create-" + probe.metric!.name, probe, { intent, audio: "unavailable" });
    const first = baseline(v1.ev, 1);
    const { experienceReviewRequest } = options(first.ctx, { experienceProbe: probe, playDirection: direction }, undefined, intent);
    const v2 = await turn("texture-" + probe.metric!.name, probe, experienceReviewRequest);
    for (const { id } of views) {
      const row = v2.ev.experienceReview?.samples?.find(s => s.viewportId === id);
      expect(row?.metrics).toContainEqual({ name: "folded", from: false, to: true });
    }
    expect(replay.editReplayFeedback(first.base, v2.ev, v2.sourceRev, v2.artifactDigestHex, true, intent).verdict).toBe("preserved");
    parents.set(probe, baseline(v2.ev, 2, first.base));
  }
}, 30_000);
afterAll(async () => { await browser?.close(); });

function remap(device: Device) {
  return device === "desktop" ? { desktop: [{ type: "key" as const, code: "KeyE" }] }
    : { mobile: [{ type: "drag" as const, from: { x: 0.75, y: 0.5 }, to: { x: 0.25, y: 0.5 } }] };
}

for (const { id } of views) {
  for (const scenario of ["swap", "drop final", "drop metric", "remap other", "directed swap", "directed drop final"]) {
    it("detects v3 loss on " + id + " / " + scenario, async () => {
      const final = scenario.endsWith("final");
      const { ctx, base } = parents.get(final ? withFinal : fold)!;
      const probe = { ...fold, metric: final ? withFinal.metric : scenario === "drop metric" ? undefined : light,
        ...(scenario === "remap other" ? remap(id === "desktop" ? "mobile" : "desktop") : {}) };
      const design = { experienceProbe: probe, ...(scenario.startsWith("directed") ? { playDirection: direction } : {}) };
      const request = options(ctx, design, undefined, intent).experienceReviewRequest;
      const v3 = await turn(id + "-" + scenario, probe, request, { broken: id });
      const result = replay.editReplayFeedback(base, v3.ev, v3.sourceRev, v3.artifactDigestHex, true, intent);
      expect(result.rows.find(row => row.id === id)?.verdict, result.detail)
        .toBe(final || scenario === "drop metric" ? "outcome_lost" : "different_outcome");
      expect(result.lossKey).toBeUndefined();
      expect(v3.opens).toEqual({ desktop: 1, mobile: 1 });
      expect(v3.ev.experienceReview?.prior?.samples).toHaveLength(scenario.startsWith("directed") ? 0 : 2);
      expect(result.detail).toContain('"folded" previously false -> true, now false -> false');
    });
  }
}

it("carries a media-free v2 into v3 and binds preservation only to the current request", async () => {
  const first = baseline((await turn("start", fold, { intent, audio: "unavailable" })).ev, 1);
  const v2 = await turn("ordinary", fold, options(first.ctx, { experienceProbe: fold }, undefined, intent).experienceReviewRequest);
  const { ctx, base } = baseline(v2.ev, 2, first.base);
  const promise = 'Upgrade the visuals and preserve "Fold the paper".';
  const probe = { ...fold, metric: light };
  const request = options(ctx, { experienceProbe: probe }, undefined, promise).experienceReviewRequest;
  const v3 = await turn("loss", probe, request, { broken: "mobile" });
  const feedback = (text: string) => replay.editReplayFeedback(base, v3.ev, v3.sourceRev, v3.artifactDigestHex, true, text);
  expect(feedback(promise)).toMatchObject({ verdict: "different_outcome", lossKey: expect.any(String) });
  expect(feedback(promise).detail).toContain('while "light" now false -> true');
  expect(feedback("Replace the fold with lighting").lossKey).toBeUndefined();
  expect(feedback("Keep the controls").lossKey).toBeUndefined();
  const delayed = await turn("late", probe, request, { delayMs: 450 });
  expect(replay.editReplayFeedback(base, delayed.ev, delayed.sourceRev, delayed.artifactDigestHex, true, promise))
    .toMatchObject({ verdict: "preserved" });
  v3.ev.experienceReview!.prior!.evidenceId = first.base.evidence.evidenceId;
  expect(feedback(promise).verdict).toBe("unverified");
  v3.ev.experienceReview!.prior!.evidenceId = base.evidence.evidenceId;
  v3.ev.environments.pop();
  expect(feedback(promise).verdict).toBe("unverified");
});

it("does not duplicate locked replays or block a deliberate desktop remap", async () => {
  const { ctx, base } = parents.get(fold)!;
  const probe = { ...fold, ...remap("desktop") };
  const request = options(ctx, { experienceProbe: probe }, undefined, intent).experienceReviewRequest;
  const locked = await turn("locked", probe, request, { regression: fold });
  expect(locked.opens).toEqual({ desktop: 0, mobile: 0 });
  const ordinary = await turn("remapped", probe, request, { remapped: true });
  expect(ordinary.opens).toEqual({ desktop: 1, mobile: 1 });
  const result = replay.editReplayFeedback(base, ordinary.ev, ordinary.sourceRev, ordinary.artifactDigestHex, true, "Remap F to E");
  expect(result.lossKey).toBeUndefined();
  expect(result.rows).toMatchObject([{ id: "desktop", verdict: "outcome_lost" }, { id: "mobile", verdict: "preserved" }]);
  const directed = await turn("directed-remap", probe,
    options(ctx, { experienceProbe: probe, playDirection: direction }, undefined, intent).experienceReviewRequest, { remapped: true });
  expect(directed.opens).toEqual({ desktop: 2, mobile: 1 });
  expect(directed.ev.experienceReview?.samples?.find(s => s.viewportId === "desktop")?.metrics)
    .toContainEqual({ name: "folded", from: false, to: true });
  expect(directed.ev.experienceReview?.prior?.samples.map(s => s.viewportId)).toEqual(["desktop"]);
  expect(replay.editReplayFeedback(base, directed.ev, directed.sourceRev, directed.artifactDigestHex, true,
    "Preserve Fold the paper").lossKey).toBeUndefined();
});

it("takes exactly one same-path fallback when only the touch primary is unavailable", async () => {
  const { ctx, base } = parents.get(fold)!;
  const probe = { ...fold, metric: light };
  const request = options(ctx, { experienceProbe: probe, playDirection: direction }, undefined, intent).experienceReviewRequest;
  const run = await turn("fallback", probe, request, { broken: "mobile", unavailablePrimary: "mobile" });
  expect(run.opens).toEqual({ desktop: 1, mobile: 2 });
  expect(run.ev.experienceReview?.prior?.samples.map(s => s.viewportId)).toEqual(["mobile"]);
  const result = replay.editReplayFeedback(base, run.ev, run.sourceRev, run.artifactDigestHex, true, intent);
  expect(result.rows).toMatchObject([{ verdict: "preserved" }, { verdict: "different_outcome" }]);
});

it("allows a delayed dropped final state after the current check succeeds", async () => {
  const { ctx, base } = parents.get(withFinal)!;
  const probe = { ...fold, metric: withFinal.metric };
  const request = options(ctx, { experienceProbe: probe }, undefined, intent).experienceReviewRequest;
  const run = await turn("late-final", probe, request, { delayMs: 450 });
  expect(run.opens).toEqual({ desktop: 1, mobile: 1 });
  const result = replay.editReplayFeedback(base, run.ev, run.sourceRev, run.artifactDigestHex, true, "Preserve Fold the paper");
  expect(result.verdict).toBe("preserved");
  expect(result.lossKey).toBeUndefined();
});

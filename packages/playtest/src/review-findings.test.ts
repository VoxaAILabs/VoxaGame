import { expect, it } from "vitest";
import { reviewFindings } from "./review-findings.js";
import { directionFeedback, isWindowContrast, PlaytestEvidenceSchema, type ExperienceReviewView } from "@pressmake/protocol";

type Frame = ExperienceReviewView["frames"][number];
const frame = (role: Frame["role"], atMs: number, run: Frame["run"] = "primary"): Frame => ({
  role, run, atMs, uncertaintyMs: 24, path: "test.png", sha256Hex: "a".repeat(64), tick: atMs + 100, phase: "playing",
  changes: role==="before" ? [] : [{name:"committed",from:false,to:true}], events: [],
  changedFraction: role==="before" ? 0 : 0.1,
});
function example(): Parameters<typeof reviewFindings>[0] {
  const sequence = [{ type: "key" as const, code: "Space", holdMs: 80 }];
  return {
    view: {
      viewportId: "desktop", width: 400, height: 600, action: "commit", expected: "decision changes", findings: [],
      frames: [frame("before",-40),frame("during",40),frame("after",75),frame("repeat",180),
        frame("before",-40,"alternative"),frame("during",30,"alternative"),frame("alternative",80,"alternative")],
      inputs: [{run:"primary",atMs:0,step:0,control:"Space"},{run:"primary",atMs:130,step:1,control:"Space"},
        {run:"alternative",atMs:0,step:0,control:"Space"}],
      audio: {status:"silent-intent",tracks:[],windows:[]},
    },
    probe: { action: "commit", expected:"decision changes", metric:{name:"committed",equals:true},
      desktop:sequence, mobile:[{type:"tap",at:{target:"apply"}}] },
    sequence, request:{audio:"silent-intent",coreLoop:"compare routes",keyChoices:["save fuel or arrive early"]},
    primaryCompleted:true,otherCompleted:true,omitted:true,
    assertions:["real_input_moves_player","representative_action_replayed"].map(id=>({
      id, name:id, viewportId:"desktop", mandatory:true,passed:true,
    })),terminals:[],
  };
}

it("distinguishes frozen feedback from a verified bypass or a real failure",()=>{
  const findings=reviewFindings(example());
  expect(Object.fromEntries(findings.map(f=>[f.aspect,f.status]))).toEqual({
    intent:"insufficient",feedback:"observed",pacing:"concern",choice:"insufficient",skip:"insufficient",
    "failure-restart":"insufficient",audio:"not-applicable",
  });
  expect(findings.find(f=>f.aspect==="choice")!.suggestion).toContain("save fuel");
});

it("does not upgrade idle animation, missing captures or self-reported outcomes",()=>{
  const data=example();
  data.view.frames=data.view.frames.filter(f=>f.role!=="during");
  expect(reviewFindings(data).find(f=>f.aspect==="feedback")!.status).toBe("insufficient");
  const unrelated=example();
  unrelated.assertions[0]!.passed=false;
  const gaps=reviewFindings(unrelated);
  expect(gaps.find(f=>f.aspect==="feedback")!.status).toBe("concern");
  expect(gaps.find(f=>f.aspect==="pacing")!.status).toBe("insufficient");
  expect(gaps.find(f=>f.aspect==="skip")!.status).toBe("insufficient");
});

it("keeps missing assertions and unobservable omitted outcomes inconclusive", () => {
  const data = example();
  data.assertions.length = 0;
  expect(reviewFindings(data).find(f => f.aspect === "feedback")!.status).toBe("insufficient");
  const alt = example();
  const outcome = alt.view.frames.find(f => f.role === "alternative")!;
  outcome.phase = outcome.tick = null;
  outcome.changes = [];
  expect(reviewFindings(alt).find(f => f.aspect === "skip")!.status).toBe("insufficient");
});

it("does not attribute state drift to identical controls or a missing alternative state", () => {
  const data = example();
  data.omitted = false;
  const outcome = data.view.frames.find(f => f.role === "alternative")!;
  outcome.changes.push({ name: "wind", from: 0, to: 1 });
  expect(reviewFindings(data).find(f => f.aspect === "choice")!.status).toBe("insufficient");
  data.view.inputs.at(-1)!.control = "Enter";
  data.distinctInputs = true;
  expect(reviewFindings(data).find(f => f.aspect === "choice")!.status).toBe("insufficient");
  outcome.phase = "failed";
  // A different phase alone cannot verify the effect on the named outcome.
  expect(reviewFindings(data).find(f => f.aspect === "choice")!.status).toBe("insufficient");
  outcome.phase = outcome.tick = null;
  expect(reviewFindings(data).find(f => f.aspect === "choice")!.status).toBe("insufficient");
});

it("compares delivered holds and the same metric, without equating a shorter sample with a repair", () => {
  const data = example();
  data.omitted = false;
  data.view.alternative = "Release a held control early";
  data.sequence = [{ type: "key", code: "Space", holdMs: 410 }];
  data.request.alternative = { ...data.probe, action: data.view.alternative, desktop: [{ type: "key", code: "Space", holdMs: 30 }] };
  const snapshot = (tick: number, committed: boolean) => ({
    schemaVersion: 1 as const, seed: 1, sceneId: "main", tick, phase: "playing" as const,
    metrics: { committed }, objects: [], recentEvents: [],
  });
  const primary = { start: snapshot(1, false), end: snapshot(7, true), delivered: true, holds: [410], horizonMs: 510 };
  const other = { ...primary, holds: [35], outcome: "sampled" as const };
  const status = (patch: Partial<typeof other>) => reviewFindings({ ...data,
    primary, alternate: { sample: { ...other, ...patch }, probe: data.request.alternative! } })
    .find(f => f.observation.startsWith("Input comparison"));
  expect(status({})).toMatchObject({ status: "concern", observation: expect.stringContaining("410 vs 35 ms") });
  expect(status({ holds: [405] })?.status).toBe("insufficient");
  expect(status({ delivered: false })?.status).toBe("insufficient");
  expect(status({ end: { ...other.end, seed: 2 } })?.status).toBe("insufficient");
  expect(status({ start: snapshot(1, true) })?.status).toBe("insufficient");
  expect(status({ horizonMs: 150 })?.status).toBe("insufficient");
  const earlier = data.view.frames.find(f => f.run === "alternative" && f.role === "during")!;
  data.view.frames.find(f => f.role === "alternative")!.changes = [];
  expect(status({ end: snapshot(7, false) })).toMatchObject({ status: "insufficient",
    observation: expect.stringContaining("also reached") });
  earlier.changes = [{ name: "other", from: false, to: true }];
  expect(status({ end: snapshot(7, false) })?.status).toBe("observed");
  data.view.inputs.at(-1)!.control = "Enter";
  expect(status({ end: snapshot(7, false) })?.status).toBe("insufficient");
  data.view.inputs.at(-1)!.control = "Space";
  data.otherCompleted = false;
  expect(status({})?.status).toBe("insufficient");
});

function puzzle(key = "battery") {
  const data = example();
  data.omitted = false;
  data.view.alternative = "Release a held control early";
  data.probe.metric = { name: "score", equals: 1 };
  data.probe.finalState = { name: key, equals: 1 };
  data.sequence = data.probe.desktop = [{ type: "key", code: "Space", holdMs: 410 }];
  data.probe.mobile = [{ type: "tap", at: { target: "apply" }, holdMs: 410 }];
  const alternate = { ...data.probe, action: data.view.alternative, metric: undefined, finalState: undefined,
    mobile: [{ type: "tap" as const, at: { target: "apply" }, holdMs: 30 }],
    desktop: [{ type: "key" as const, code: "Space", holdMs: 30 }] };
  for (const f of data.view.frames) {
    if (f.role !== "before") f.changes = [{ name: "score", from: 0, to: 1 }];
    if (f.role === "repeat") f.sha256Hex = "d".repeat(64);
  }
  const snapshot = (tick: number, score: number, value: number) => ({
    schemaVersion: 1 as const, seed: 1, sceneId: "main", tick, phase: "playing" as const,
    metrics: { score, [key]: value }, objects: [], recentEvents: [],
  });
  const primary = { start: snapshot(1, 0, 4), end: snapshot(7, 1, 1), delivered: true, holds: [410],
    horizonMs: 510, repeat: snapshot(12, 1, 0) };
  const sample = { start: snapshot(1, 0, 4), end: snapshot(7, 1, 3), delivered: true, holds: [35],
    horizonMs: 520, outcome: "reached" as const };
  return { ...data, primary, alternate: { sample, probe: alternate } };
}

it("surfaces equal puzzle scores and different battery readings before truncation without changing the replay", () => {
  const data = puzzle();
  data.request.alternative = data.alternate.probe;
  const original = structuredClone(data);
  const findings = reviewFindings(data);
  expect(data).toEqual(original);
  expect(findings.filter(isWindowContrast)).toHaveLength(1);
  const paired = findings.find(isWindowContrast)!;
  const fact = '"battery" primary 1 vs alternative 3';
  expect(paired.observation).toContain(fact);
  expect(paired.observation).toContain('Same reported outcome for "score" 1 vs 1');
  expect(paired.observation).not.toContain('"battery" 4→0');
  paired.observation += "x".repeat(600) + "tail";
  const artifactDigestHex = "b".repeat(64);
  const ev = PlaytestEvidenceSchema.parse({
    evidenceId: "puzzle", artifactDigestHex, testSuiteVersion: "1", seed: 1, startSceneId: "main",
    createdAt: "2026-01-01T00:00:00.000Z", verificationTrack: "full_gate", hookDetected: true,
    verificationLevel: "gameplay_verified", promotable: true, pageErrors: [], consoleErrors: [], durationMs: 900,
    assertions: data.assertions, contactSheetPaths: [], experienceProbe: data.probe,
    environments: [{ viewportId: "desktop", viewportWidth: 400, viewportHeight: 600, browserName: "chromium",
      browserVersion: "test", gpuBackend: "webgl2", renderMode: "hardware", webgl2Available: true }],
    experienceReview: { version: 1, seed: 1, sceneId: "main", artifactDigestHex, views: [{ ...data.view, findings }] },
  });
  const design = { experienceProbe: data.probe, playDirection: {
    aim: "Open", chosen: "Hold", over: "Tap", keep: "Light", compare: "quick" as const,
  } };
  const feedback = directionFeedback(design, ev);
  expect(feedback.slice(0, 240)).toContain(fact);
  expect(feedback.split(fact)).toHaveLength(2);
  expect(feedback).toContain('Check the "battery" cue in the normal play view on Space');
  expect(feedback).not.toMatch(/tail|advantage|superior|better|penalty/i);
  for (const invalidate of [
    (r: NonNullable<typeof ev.experienceReview>) => { Object.assign(r, { version: 2 }); },
    (r: NonNullable<typeof ev.experienceReview>) => { r.seed++; },
    (r: NonNullable<typeof ev.experienceReview>) => { r.sceneId = "another"; },
    (r: NonNullable<typeof ev.experienceReview>) => { r.artifactDigestHex = "c".repeat(64); },
    (r: NonNullable<typeof ev.experienceReview>) => { r.views[0]!.width++; },
    (r: NonNullable<typeof ev.experienceReview>) => { r.views[0]!.inputs.at(-1)!.control = "Enter"; },
  ]) {
    const stale = structuredClone(ev);
    invalidate(stale.experienceReview!);
    expect(directionFeedback(design, stale)).not.toContain(fact);
  }
});

it("keeps a valid quicker regression neutral, even if it preserves more resources", () => {
  const data = puzzle();
  const findings = reviewFindings(data);
  expect(findings.find(isWindowContrast)).toMatchObject({
    status: "observed", observation: expect.stringContaining("410 vs 35 ms held"),
    suggestion: expect.stringContaining("Preserve intentional shortcuts"),
  });
  expect(findings.some(f => f.status === "concern")).toBe(false);
  expect(findings.map(f => f.status)).toEqual(reviewFindings(data, false).map(f => f.status));
});

it.each([
  ["availableMoves", 5, 0, 2],
  ["atRisk", false, true, false],
  ["threatLevel", "low", "high", "low"],
] as const)("reports %s verbatim without guessing which value wins", (key, initial, a, b) => {
  const data = puzzle(key);
  const { primary, alternate: { sample } } = data;
  data.probe.finalState = { name: key, equals: a };
  Object.assign(primary.start.metrics, { [key]: initial, elapsedMs: 100 });
  Object.assign(sample.start.metrics, { [key]: initial, elapsedMs: 110 });
  Object.assign(primary.end.metrics, { [key]: a });
  Object.assign(sample.end.metrics, { [key]: b });
  const choice = reviewFindings(data).find(isWindowContrast)!;
  expect(choice.observation).toContain(JSON.stringify(key) + " primary " + JSON.stringify(a) + " vs alternative " + JSON.stringify(b));
  expect(choice.observation).not.toMatch(/better|worse|advantage|penalty/i);
});

it.each(["clock", "elapsedMs", "frameCount", "passiveTicks", "turnTimer", "animationFrame",
  "batteryGlow", "batteryTimeLeft", "decorativeEnergy", "autoCharge", "audioPeakDelta", "unknownValue"])(
  "does not treat %s as a strategy state", key => {
    const data = puzzle(key);
    const observation = reviewFindings(data).find(f => f.aspect === "choice")!.observation;
    expect(observation).toContain("Same reported outcome");
    expect(observation).not.toContain(key);
  });

it("omits aborted, mismatched, undelivered, missing or identical secondary readings", () => {
  const changes: ((data: ReturnType<typeof puzzle>) => void)[] = [
    d => { d.otherCompleted = false; },
    d => { d.primaryCompleted = false; },
    d => { d.alternate.sample.delivered = false; },
    d => { d.alternate.sample.horizonMs = 100; },
    d => { d.alternate.sample.start.seed++; },
    d => { d.alternate.sample.end.sceneId = "other"; },
    d => { d.alternate.sample.start.metrics.battery = 2; },
    d => { d.alternate.sample.start.metrics.level = 2; },
    d => { d.alternate.sample.end.metrics.battery = 1; },
    d => { delete d.primary.end.metrics.battery; },
    d => { delete d.alternate.sample.end.metrics.battery; },
  ];
  for (const change of changes) {
    const data = puzzle();
    change(data);
    expect(reviewFindings(data).some(isWindowContrast)).toBe(false);
  }
});

it("reports a reverted goal at the common endpoint without crediting an earlier success", () => {
  const data = puzzle();
  data.alternate.sample.end.metrics.score = 0;
  const choice = reviewFindings(data).find(f => f.aspect === "choice")!;
  expect(choice.status).toBe("insufficient");
  expect(choice.observation).toContain('Different end values for "score" 1 vs 0');
  expect(choice.observation).not.toMatch(/battery|advantage|Same reported/);
});

it("does not mine incidental counters when the probe only specifies the primary score", () => {
  const data = puzzle();
  delete data.probe.finalState;
  delete data.primary.repeat.metrics.battery;
  const choice = reviewFindings(data).find(f => f.aspect === "choice")!;
  expect(choice.observation).toContain('Same reported outcome for "score" 1 vs 1');
  expect(choice.observation).not.toMatch(/battery|undefined|at window end/);
  for (const sample of [data.primary, data.alternate.sample]) {
    delete sample.start.metrics.battery;
    delete sample.end.metrics.battery;
  }
  expect(reviewFindings(data).find(f => f.aspect === "choice")).toEqual(choice);
  data.probe.finalState = data.probe.metric;
  expect(reviewFindings(data).some(isWindowContrast)).toBe(false);
});

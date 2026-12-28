import { expect, it } from "vitest";
import { reviewFindings } from "./review-findings.js";
import type { ExperienceReviewView } from "@pressmake/protocol";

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

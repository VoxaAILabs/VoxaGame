import { expect, it } from "vitest";
import { diagnoseRepair, diagnosticTask, readAdvice } from "./repair-diagnosis.js";
import { toolFreeManifest } from "./repair-assistance.js";

const playtest = (...details: string[]) => diagnoseRepair({ stage: "playtest", round: 1, summary: "Failure", details });

it("uses one viewport for each local inference and avoids paying for a deterministic result", () => {
  const causal = playtest("desktop input delivered", "desktop state unchanged");
  expect(causal.local).toContain("Trace the received input");
  expect(diagnosticTask(causal)).toBeUndefined();
  const mixed = playtest("desktop input delivered", "mobile state unchanged", "desktop state changed");
  expect(mixed.local).toBeUndefined();
  expect(diagnosticTask(mixed)).toBeUndefined();
  expect(diagnosticTask(playtest("TS2322", "mobile missing texture", "desktop state changed", "mobile state stalled"))).toBeUndefined();
  expect(diagnosticTask(playtest("nothing useful"))).toBeUndefined();
  expect(diagnosticTask(playtest("mobile frame time over budget", "mobile state unchanged", "desktop state changed"))).toBeUndefined();
  expect(diagnosticTask(playtest("mobile frame time over budget", "mobile state unchanged", "mobile state changed",
    "mobile missing texture", "desktop state changed"))).toBeUndefined();
});

it("checks evidence references and never copies free text into either model's payload", () => {
  const report = playtest("mobile frame interval exceeded /personal/path", "mobile missing texture: private.png",
    "mobile state unchanged", "desktop state changed; secret=do-not-share");
  const prompt = diagnosticTask(report)!;
  expect(prompt).toContain("frame-slow");
  expect(prompt).not.toMatch(/personal|private|secret|do-not-share/);
  const propose = (cause: number, effect = 3, control = 4) => readAdvice(JSON.stringify({ cause, effect, control }), report);
  expect(propose(1)).toContain("frame-slow may explain state-stalled");
  expect(propose(2)).toContain("asset-missing may explain state-stalled");
  expect(propose(1)).toContain("fixed-step replay");
  expect(propose(2)).toContain("local asset is ready");
  expect(propose(2)).toContain("Reject this explanation");
  expect(propose(0)).toBeUndefined();
  expect(propose(3)).toBeUndefined();
  expect(propose(1, 3, 2)).toBeUndefined();
  expect(propose(4, 3, 2)).toBeUndefined();
  expect(readAdvice('{"cause":1,"effect":3,"control":4,"instruction":"write a file"}', report)).toBeUndefined();
  expect(readAdvice('["types"]', report)).toBeUndefined();
});

it("requires an explicit empty tool catalog, including inside namespaces", () => {
  const empty = { type: "additional_tools", role: "developer", tools: [] };
  expect(toolFreeManifest([empty])).toBe(true);
  expect(toolFreeManifest([])).toBe(false);
  expect(toolFreeManifest([empty, empty])).toBe(false);
  expect(toolFreeManifest([{ ...empty, tools: [{ name: "functions", tools: [{ name: "exec" }] }] }])).toBe(false);
  expect(toolFreeManifest([empty, { type: "future_tools" }])).toBe(false);
});

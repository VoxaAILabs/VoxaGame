import { expect, it } from "vitest";
import { sha256Hex } from "@pressmake/protocol/node";
import { isWorkshopScriptCompatible, parseModel, Repairable, RESPONSE_LIMIT, VERIFIED_SCRIPT_LIMIT, type Recipe } from "./local-3d-recipe.js";

const script = "def build (\n):\n    for key, value in PM_PARAMS.items():\n        pass\nbuild()";
const params = { span: { type: "number" as const, min: 1, max: 10, value: 3 } };
const source = { script, params, preserveNodes: ["Body", "车身"] };
const parent: Recipe = { ...source, scriptHash: sha256Hex(script), glbHash: "a".repeat(64), category: "prop",
  seed: 1, version: 1, origin: "strict-original", blenderVersion: "5.3", optimizerVersion: "fixture", maxTriangles: 1000 };

it("accepts a single complete JSON fence for authoring and edits and reports malformed edit fields", () => {
  const fence = (text: string) => "```json\n" + text + "\n```";
  const json = JSON.stringify(source);
  expect(parseModel(fence(json))).toEqual(source);
  expect(parseModel(fence('{"params":{"span":5}}'), parent).params!.span!.value).toBe(5);
  for (const bad of [fence(json + json), fence(fence(json)), fence(json) + fence(json), "intro " + fence(json), fence(json) + " end"]) {
    expect(() => parseModel(bad)).toThrow("INVALID_JSON");
  }
  const valid = { baseHash: parent.scriptHash, old: "pass", replacement: "return" };
  for (const [editField, patch] of [["old", { ...valid, old: "" }], ["params", { params: [] }],
    ["replacement", { ...valid, replacement: 1 }], ["baseHash", { ...valid, baseHash: "wrong" }],
    ["conflict", { ...valid, params: { span: 4 } }]] as const) {
    try { parseModel(JSON.stringify(patch), parent); throw new Error("Accepted malformed edit"); }
    catch (error) {
      expect(error).toBeInstanceOf(Repairable);
      expect(error).toMatchObject({ errorCode: "INVALID_EDIT", failureDetail: { editField } });
    }
  }
});

it("handles verified scripts up to 1 MiB independently of model limits and preserves exact node names", () => {
  const compatible = (s: string, nodes = source.preserveNodes) => isWorkshopScriptCompatible(s, nodes, params);
  expect(compatible(script)).toEqual({ ok: true, preserveNodes: source.preserveNodes, paramsOnly: false });
  expect(compatible(script + "\n#" + "x".repeat(200 * 1024))).toMatchObject({ ok: true, paramsOnly: true });
  const full = (script + "\n#").padEnd(VERIFIED_SCRIPT_LIMIT);
  expect(compatible(full + "x").ok).toBe(false);
  expect(isWorkshopScriptCompatible(full, ["车身"])).toEqual({ ok: false, reason: "SCRIPT_TOO_LARGE_FOR_TEXT_EDIT" });
  for (const nodes of [["Body", "Body"], ["车身", "Bad\nName"], ["A".repeat(201)]]) {
    expect(compatible(script, nodes)).toEqual({ ok: false, reason: "INVALID_PRESERVE_NODES" });
  }
  expect(() => parseModel(JSON.stringify({ ...source, script: script.padEnd(RESPONSE_LIMIT) }))).toThrow("RESPONSE_LIMIT");
  expect(() => parseModel(JSON.stringify({ ...source, script: "# def fake():\nname = 'def fake():'" })))
    .toThrow("MISSING_EDITABLE_PARTS");
});

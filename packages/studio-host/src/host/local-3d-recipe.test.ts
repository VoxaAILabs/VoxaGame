import { expect, it } from "vitest";
import { sha256Hex } from "@pressmake/protocol/node";
import { isWorkshopScriptCompatible, parseModel, Repairable, RESPONSE_LIMIT, systemPrompt, VERIFIED_SCRIPT_LIMIT, type Recipe } from "./local-3d-recipe.js";

const script = "def build (\n):\n    for key, value in PM_PARAMS.items():\n        pass\nbuild()";
const params = { span: { type: "number" as const, min: 1, max: 10, value: 3 } };
const source = { script, params, preserveNodes: ["Body", "车身"] };
const parent: Recipe = { ...source, scriptHash: sha256Hex(script), glbHash: "a".repeat(64), category: "prop",
  seed: 1, version: 1, origin: "strict-original", blenderVersion: "5.3", optimizerVersion: "fixture", maxTriangles: 1000 };

it("targets Blender 4.1 and newer with current shading, material and host export APIs", () => {
  const req = { projectId: "p", sessionId: "s", idempotencyKey: "k", category: "vehicle" as const, prompt: "car" };
  for (const version of ["4.1", "4.10.0", "5.3.0", undefined]) {
    const prompt = systemPrompt(req, true, version);
    expect(prompt).toContain(version ?? "4.1+/5.x");
    for (const api of ["Mesh.use_auto_smooth", "Mesh.calc_normals_split()", "mesh.shade_smooth()", "edge.smooth = False",
      "Specular IOR Level", "Coat Weight", "Transmission Weight", "Emission Color", "Emission Strength",
      "Leave finished objects in the scene", "never call bpy.ops.export_scene.gltf()"]) expect(prompt).toContain(api);
  }
  for (const version of ["3.6.0", "4.0.2"]) {
    expect(systemPrompt(req, false, version)).not.toContain("4.1+ removed");
  }
});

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

it("shares the 1 MiB limit across verified and generated scripts and preserves exact node names", () => {
  const compatible = (s: string, nodes = source.preserveNodes) => isWorkshopScriptCompatible(s, nodes, params);
  expect(compatible(script)).toEqual({ ok: true, preserveNodes: source.preserveNodes });
  expect(compatible(script + "\n#" + "x".repeat(200 * 1024))).toMatchObject({ ok: true, preserveNodes: source.preserveNodes });
  const full = (script + "\n#").padEnd(VERIFIED_SCRIPT_LIMIT);
  expect(compatible(full + "x").ok).toBe(false);
  expect(isWorkshopScriptCompatible(full, ["车身"])).toEqual({ ok: true, preserveNodes: ["车身"] });
  for (const nodes of [["Body", "Body"], ["车身", "Bad\nName"], ["A".repeat(201)]]) {
    expect(compatible(script, nodes)).toEqual({ ok: false, reason: "INVALID_PRESERVE_NODES" });
  }
  expect(() => parseModel(JSON.stringify({ ...source, script: script.padEnd(RESPONSE_LIMIT) }))).toThrow("RESPONSE_LIMIT");
  expect(() => parseModel(JSON.stringify({ ...source, script: "# def fake():\nname = 'def fake():'" })))
    .toThrow("MISSING_EDITABLE_PARTS");
});

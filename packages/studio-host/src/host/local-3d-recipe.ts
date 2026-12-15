import { z } from "zod";
import {
  DEFAULT_BLENDER_MAX_OUTPUT_BYTES,
  Local3dParamsSchema, Local3dOverridesSchema,
  type Local3dWorkerStart, type Local3dMeshChecks, type Local3dStats, type BlenderAssetJobReceipt,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import {
  ACTOR_ROLE_BUDGETS,
  inspectGlbBufferAsync, assessGlbRuntimeIntakeAsync, collectGltfSceneNodes,
  decodeAndAnalyzeActorGlb, preflightAndFitHumanoidPose,
  readGlbDocument, checkBlenderPythonScriptSafety,
} from "@pressmake/core";

export const RESPONSE_LIMIT = 128 * 1024;
export const PATCH_SNIPPET_LIMIT = 32 * 1024;
export const GLB_LIMIT = DEFAULT_BLENDER_MAX_OUTPUT_BYTES;
export const triangles = (category: Local3dWorkerStart["category"]) =>
  category === "prop" ? ACTOR_ROLE_BUDGETS.environment_prop.maxTriangles : ACTOR_ROLE_BUDGETS.hero.maxTriangles;
export const maxRuntimeBytes = (category: Local3dWorkerStart["category"]) =>
  category === "prop" ? ACTOR_ROLE_BUDGETS.environment_prop.maxBytes : ACTOR_ROLE_BUDGETS.hero.maxBytes;
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const recipe = z.object({
  params: Local3dParamsSchema,
  preserveNodes: z.array(z.string().regex(/^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/)).min(1).max(64)
    .refine(names => names.length === new Set(names).size),
}).strict();
const generated = recipe.extend({ script: z.string().min(1).max(RESPONSE_LIMIT) });
export const savedRecipe = recipe.extend({
  version: z.literal(1), category: z.enum(["prop", "character", "vehicle"]),
  seed: z.number().int().safe(), scriptHash: hash, glbHash: hash, parentHash: hash.optional(),
  referenceHash: hash.optional(), origin: z.enum(["strict-original", "user-reference"]),
  blenderVersion: z.string().max(120), optimizerVersion: z.string().max(120),
  maxTriangles: z.number().int().positive(),
});
export type Recipe = z.infer<typeof savedRecipe> & { script: string };
export type ModelOutput = z.infer<typeof generated>;
const patch = z.union([
  z.object({ params: Local3dOverridesSchema }).strict(),
  z.object({
    baseHash: hash,
    old: z.string().min(1).max(PATCH_SNIPPET_LIMIT),
    replacement: z.string().max(PATCH_SNIPPET_LIMIT),
  }).strict(),
]);

export class Repairable extends Error {}
export function parseModel(text: string, parent?: Recipe): ModelOutput {
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new Repairable("INVALID_JSON"); }
  if (parent) {
    const delta = patch.safeParse(value);
    if (!delta.success) throw new Error("INVALID_EDIT");
    if ("params" in delta.data) return override(parent, delta.data.params);
    const { baseHash, old, replacement } = delta.data;
    const offset = parent.script.indexOf(old);
    if (baseHash !== parent.scriptHash || sha256Hex(parent.script) !== baseHash ||
        offset < 0 || offset !== parent.script.lastIndexOf(old)) throw new Error("PATCH_BASE_CONFLICT");
    return validate({ script: parent.script.slice(0, offset) + replacement + parent.script.slice(offset + old.length),
      params: parent.params, preserveNodes: parent.preserveNodes });
  }
  const result = generated.safeParse(value);
  if (!result.success) throw new Repairable("INVALID_RECIPE");
  return validate(result.data);
}

export function override(parent: Recipe, values: NonNullable<Local3dWorkerStart["paramOverrides"]>): ModelOutput {
  const params = structuredClone(parent.params);
  for (const [key, value] of Object.entries(values)) {
    if (!Object.hasOwn(params, key)) throw new Error("UNKNOWN_PARAMETER");
    Object.assign(params[key]!, { value });
  }
  if (!Local3dParamsSchema.safeParse(params).success) throw new Error("INVALID_PARAMETER");
  return validate({ script: parent.script, params, preserveNodes: parent.preserveNodes });
}

function validate(output: ModelOutput) {
  const { script } = output;
  if (Buffer.byteLength(script) > RESPONSE_LIMIT) throw new Error("RESPONSE_LIMIT");
  const safety = checkBlenderPythonScriptSafety(script, sha256Hex(script));
  if (!safety.ok || /(?:^|[;\n])\s*(?:from|import)\s+|PM_OUTPUT_DIR|bpy\.ops\.(?:export|wm|render)|\bfilepath\b/.test(script)) {
    throw new Error("SCRIPT_SECURITY_REJECTED");
  }
  if (!/^def \w+\(/m.test(script) || !script.includes("PM_PARAMS") ||
      !Object.keys(output.params).every(key => script.includes('"' + key + '"') || script.includes("'" + key + "'"))) {
    throw new Repairable("MISSING_EDITABLE_PARTS");
  }
  return output;
}

export function systemPrompt(req: Local3dWorkerStart, editing: boolean) {
  return [
    "Design an original game model in Blender using the supplied brief only. Return exactly one JSON object, no fences.",
    "Use bpy, bmesh, Vector, Euler, Matrix, random, math already in scope. No imports, I/O, paths, network, export or tools.",
    "Use random.seed(PM_SEED) for randomness. Build distinct named parts in functions and call them, use independent named materials, bevels and readable proportions.",
    "Use stable ASCII node names, meters, Z up, ground at z=0, front -Y. Host exports glTF. Preserve salient silhouette and 2-3 identifying features.",
    req.category === "character" ? "Character in neutral T-pose, separated arms, no promised rig." :
      req.category === "vehicle" ? "Vehicle with separate wheels and axle pivots when applicable." : "Static prop.",
    "Triangle limit " + triangles(req.category) + ". PM_PARAMS maps keys to raw values, not descriptors. Use bracket lookup for every exposed key.",
    editing ? 'Edit only requested parts. Prefer {"params":{"width":1.2}} using existing keys and bounds. Otherwise return {"baseHash":"<scriptHash>","old":"<unique exact snippet>","replacement":"<new snippet>"}. Preserve all other parts and names.' :
      'Return {"script":"...","params":{"width":{"type":"number","value":1,"min":0.1,"max":4},"paint":{"type":"color","value":"#ea3245"},"trim":{"type":"boolean","value":true}},"preserveNodes":["Body"]}. Choose relevant parameters, 1-48 in total. Use exact exported node names.',
  ].join("\n");
}

export function checkReceipt(receipt: BlenderAssetJobReceipt) {
  if (receipt.status === "completed" && receipt.sandboxMode === "os-sandbox-verified" &&
      receipt.mode === "sandboxed-script" && receipt.validation.zeroExternalUris &&
      receipt.validation.zeroSymlinkEscapes && receipt.validation.boundsFinite) return;
  if (receipt.status === "failed" && receipt.errorCode === "BLENDER_EXIT_NONZERO") {
    const trace = receipt.errorMessage ?? "";
    const cause = /\b(SyntaxError|IndentationError|TypeError|NameError|AttributeError|KeyError|IndexError|ZeroDivisionError|ValueError)\b/.exec(trace);
    const line = /(?:model\.py:|<sandboxed-script>", line )(\d+)/.exec(trace);
    if (cause && line && !/permission|forbidden|timeout|memory|sandbox_violation/i.test(trace)) {
      throw new Repairable(cause[1] + "_LINE_" + line[1]);
    }
  }
  throw new Error(receipt.status === "timed_out" ? "BLENDER_TIMEOUT" :
    receipt.status === "sandbox_rejected" ? "SANDBOX_REJECTED" : "BLENDER_FAILED");
}

export async function inspectCandidate(bytes: Buffer, category: Local3dWorkerStart["category"],
  preserve: string[], signal: AbortSignal): Promise<Local3dStats> {
  const mesh: Local3dMeshChecks = { zeroAreaFaces: 0, invalidNormals: 0, mirroredPrimitives: 0,
    inconsistentEdges: 0, inwardClosedComponents: 0, openComponents: 0 };
  const maxTriangles = triangles(category);
  const maxBytes = maxRuntimeBytes(category);
  const inspection = await inspectGlbBufferAsync(bytes, { signal, maxFileBytes: GLB_LIMIT,
    strictGeometry: { maxTriangles, maxVertices: 600_000, meshChecks: mesh } });
  const intake = await assessGlbRuntimeIntakeAsync(bytes, {
    inspection,
    maxTriangles,
    maxBytes,
    profile: category === "prop" ? "static" : category === "character" ? "static-humanoid" : "articulated-vehicle",
    role: category === "prop" ? "environment_prop" : category === "character" ? "humanoid_actor" : "vehicle_prop",
    budgetTier: category === "prop" ? "environment_prop" : "hero",
  });
  if (!inspection.valid || !inspection.selfContained || !inspection.bounds || inspection.geometryVerified === false ||
      inspection.bounds.size.some(n => !Number.isFinite(n)) || !inspection.triangleCount ||
      mesh.zeroAreaFaces >= inspection.triangleCount) throw new Repairable("EMPTY_GEOMETRY");
  const scene = [...collectGltfSceneNodes(readGlbDocument(bytes).doc).values()];
  const nodes: Local3dStats["nodes"] = preserve.map(name => {
    const found = scene.filter(({ node }) => node.name === name);
    if (found.length !== 1) throw new Repairable("MISSING_PRESERVED_NODE");
    const m = found[0]!.matrix;
    const scale = (axis: number) => Math.hypot(m[axis]!, m[axis+1]!, m[axis+2]!);
    return { name, translation: [m[12]!,m[13]!,m[14]!], scale: [scale(0),scale(4),scale(8)] };
  });
  let pose: Local3dStats["pose"];
  if (category === "character") {
    pose = "unknown";
    if (!inspection.skinCount && !inspection.animationCount) {
      const decoded = await decodeAndAnalyzeActorGlb(bytes, { signal, budgets: { maxTriangles } });
      if (decoded.ok) {
        const fit = preflightAndFitHumanoidPose(decoded.geometry, { signal });
        if (fit.ok) pose = fit.detectedPose === "t-pose" ? "t-pose" : "other";
      }
    } else {
      // For authored rigs check the hands against the shoulders in the GLB rest scene.
      const joints = scene.filter(({ node }) => inspection.jointNames.includes(String(node.name)));
      const arms = joints.filter(({ node }) => /shoulder|upper.?arm/i.test(String(node.name)));
      const hands = joints.filter(({ node }) => /hand|wrist/i.test(String(node.name)));
      const h = inspection.heightMeters ?? 0;
      if (h > 0 && arms.length >= 2 && hands.length >= 2) {
        pose = [-1,1].every(side => hands.some(hand => arms.some(arm => {
          const dx = (hand.matrix[12]! - arm.matrix[12]!) * side;
          return dx > h * 0.22 && Math.abs(hand.matrix[13]! - arm.matrix[13]!) < h * 0.075 &&
            Math.abs(hand.matrix[14]! - arm.matrix[14]!) < h * 0.1 && arm.matrix[12]! * side > 0;
        }))) ? "t-pose" : "other";
      }
    }
  }
  return { sha256: sha256Hex(bytes), intake, mesh, size: inspection.bounds.size,
    grounded: inspection.pivotGrounded, materials: inspection.materialCount,
    playableClips: inspection.playableAnimationCount ?? 0, nodeNames: preserve, nodes, ...(pose ? { pose } : {}) };
}

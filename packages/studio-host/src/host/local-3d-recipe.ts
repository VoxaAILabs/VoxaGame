import { z } from "zod";
import {
  BlenderLibraryRecipeIdSchema,
  DEFAULT_BLENDER_MAX_OUTPUT_BYTES,
  Local3dParamsSchema, Local3dOverridesSchema,
  type BlenderLibraryRecipeId,
  type Local3dParams,
  type Local3dWorkerStart, type Local3dMeshChecks, type Local3dStats, type BlenderAssetJobReceipt,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import {
  ACTOR_ROLE_BUDGETS,
  inspectGlbBufferAsync, assessGlbRuntimeIntakeAsync, collectGltfSceneNodes,
  decodeAndAnalyzeActorGlb, preflightAndFitHumanoidPose,
  readGlbDocument, checkBlenderPythonScriptSafety, resolveBlenderParams,
} from "@pressmake/core";

export const RESPONSE_LIMIT = 128 * 1024;
export const PATCH_SNIPPET_LIMIT = 32 * 1024;
export const GLB_LIMIT = DEFAULT_BLENDER_MAX_OUTPUT_BYTES;
export const PRESERVE_NODE_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/;
const WORKSHOP_FORBIDDEN_RE =
  /(?:^|[;\n])\s*(?:from|import)\s+|PM_OUTPUT_DIR|PM_INPUTS|bpy\.ops\.(?:export|wm|render)|\bfilepath(?:_raw)?\b|\b(?:open|input|globals|locals|vars|dir|getattr|setattr|delattr|help|breakpoint|memoryview)\s*\(|\.\s*(?:save_as_mainfile|save_render|export_scene|export_mesh|import_scene|import_mesh|wm|libraries|scripts|addons|handlers|timers|driver_add|render_write)\b|(?:^|[^\w])__[A-Za-z0-9_]*__/;

export const triangles = (category: Local3dWorkerStart["category"]) =>
  category === "prop" ? ACTOR_ROLE_BUDGETS.environment_prop.maxTriangles : ACTOR_ROLE_BUDGETS.hero.maxTriangles;
export const maxRuntimeBytes = (category: Local3dWorkerStart["category"]) =>
  category === "prop" ? ACTOR_ROLE_BUDGETS.environment_prop.maxBytes : ACTOR_ROLE_BUDGETS.hero.maxBytes;
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const preserveNodesSchema = z.array(z.string().regex(PRESERVE_NODE_NAME_RE)).min(1).max(64)
  .refine(names => names.length === new Set(names).size);
const recipe = z.object({
  params: Local3dParamsSchema,
  preserveNodes: preserveNodesSchema,
}).strict();
const generated = recipe.extend({ script: z.string().min(1).max(RESPONSE_LIMIT) });
export const savedRecipe = z.object({
  version: z.literal(1),
  mode: z.literal("sandboxed-script").optional(),
  category: z.enum(["prop", "character", "vehicle"]),
  seed: z.number().int().safe(),
  scriptHash: hash,
  glbHash: hash,
  parentHash: hash.optional(),
  referenceHash: hash.optional(),
  origin: z.enum(["strict-original", "user-reference"]),
  blenderVersion: z.string().max(120),
  optimizerVersion: z.string().max(120),
  maxTriangles: z.number().int().positive(),
  params: Local3dParamsSchema.optional(),
  preserveNodes: preserveNodesSchema,
}).strict();
export const savedLibraryRecipe = z.object({
  version: z.literal(1),
  mode: z.literal("parametric-library"),
  recipeId: BlenderLibraryRecipeIdSchema,
  rawRecipeParams: z.record(z.string(), z.unknown()),
  category: z.enum(["prop", "character", "vehicle"]),
  seed: z.number().int().safe(),
  glbHash: hash,
  parentHash: hash.optional(),
  referenceHash: hash.optional(),
  origin: z.enum(["strict-original", "user-reference"]),
  blenderVersion: z.string().max(120),
  optimizerVersion: z.string().max(120),
  maxTriangles: z.number().int().positive(),
  params: Local3dParamsSchema,
  preserveNodes: preserveNodesSchema,
}).strict();
export type Recipe = z.infer<typeof savedRecipe> & { script: string };
export type LibraryRecipe = z.infer<typeof savedLibraryRecipe>;
export type EditableRecipe =
  | ({ kind: "script" } & Recipe)
  | ({ kind: "library" } & LibraryRecipe);
export type ModelOutput = {
  script: string;
  params?: Local3dParams;
  preserveNodes: string[];
};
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
    return validate({
      script: parent.script.slice(0, offset) + replacement + parent.script.slice(offset + old.length),
      ...(parent.params ? { params: parent.params } : {}),
      preserveNodes: parent.preserveNodes,
    }, Boolean(parent.params));
  }
  const result = generated.safeParse(value);
  if (!result.success) throw new Repairable("INVALID_RECIPE");
  return validate(result.data, true);
}

export function override(parent: Recipe, values: NonNullable<Local3dWorkerStart["paramOverrides"]>): ModelOutput {
  if (!parent.params) throw new Error("UNKNOWN_PARAMETER");
  const params = structuredClone(parent.params);
  for (const [key, value] of Object.entries(values)) {
    if (!Object.hasOwn(params, key)) throw new Error("UNKNOWN_PARAMETER");
    Object.assign(params[key]!, { value });
  }
  if (!Local3dParamsSchema.safeParse(params).success) throw new Error("INVALID_PARAMETER");
  return validate({ script: parent.script, params, preserveNodes: parent.preserveNodes }, true);
}

function validate(output: ModelOutput, requireParams = true) {
  const { script } = output;
  if (Buffer.byteLength(script) > RESPONSE_LIMIT) throw new Error("RESPONSE_LIMIT");
  const safety = checkBlenderPythonScriptSafety(script, sha256Hex(script));
  if (!safety.ok || WORKSHOP_FORBIDDEN_RE.test(script)) {
    throw new Error("SCRIPT_SECURITY_REJECTED");
  }
  const hasParams = Boolean(output.params && Object.keys(output.params).length > 0);
  if (!/^def \w+\(/m.test(script)) {
    throw new Repairable("MISSING_EDITABLE_PARTS");
  }
  if ((requireParams || hasParams) && (!script.includes("PM_PARAMS") || !output.params ||
      !Object.keys(output.params).every(key => script.includes('"' + key + '"') || script.includes("'" + key + "'")))) {
    throw new Repairable("MISSING_EDITABLE_PARTS");
  }
  return output;
}

export function isWorkshopScriptCompatible(
  script: string,
  preserveNodes: readonly string[],
  params?: Local3dParams,
): { readonly ok: true; readonly preserveNodes: string[] } | { readonly ok: false; readonly reason: string } {
  if (!script.trim() || Buffer.byteLength(script, "utf8") > RESPONSE_LIMIT) {
    return { ok: false, reason: "RESPONSE_LIMIT" };
  }
  const safety = checkBlenderPythonScriptSafety(script, sha256Hex(script));
  if (!safety.ok || WORKSHOP_FORBIDDEN_RE.test(script)) {
    return { ok: false, reason: "SCRIPT_SECURITY_REJECTED" };
  }
  if (!/^def \w+\(/m.test(script)) {
    return { ok: false, reason: "MISSING_EDITABLE_PARTS" };
  }
  const cleanedNodes = [...new Set(preserveNodes.map(n => n.trim()).filter(n => PRESERVE_NODE_NAME_RE.test(n)))];
  if (cleanedNodes.length === 0 || cleanedNodes.length > 64) {
    return { ok: false, reason: "INVALID_PRESERVE_NODES" };
  }
  if (params !== undefined) {
    if (!Local3dParamsSchema.safeParse(params).success) {
      return { ok: false, reason: "INVALID_PARAMS" };
    }
    if (!script.includes("PM_PARAMS") ||
        !Object.keys(params).every(key => script.includes('"' + key + '"') || script.includes("'" + key + "'"))) {
      return { ok: false, reason: "MISSING_EDITABLE_PARTS" };
    }
  }
  return { ok: true, preserveNodes: cleanedNodes };
}

function rgbTupleToHex(raw: unknown): string | null {
  if (!Array.isArray(raw) || raw.length !== 3 ||
      !raw.every(v => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1)) {
    return null;
  }
  const toByte = (v: number) => Math.max(0, Math.min(255, Math.round(v * 255))).toString(16).padStart(2, "0");
  return `#${toByte(raw[0]!)}${toByte(raw[1]!)}${toByte(raw[2]!)}`;
}

function hexToRgbTuple(hex: string): [number, number, number] {
  const r = Number((parseInt(hex.slice(1, 3), 16) / 255).toFixed(4));
  const g = Number((parseInt(hex.slice(3, 5), 16) / 255).toFixed(4));
  const b = Number((parseInt(hex.slice(5, 7), 16) / 255).toFixed(4));
  return [r, g, b];
}

export function buildEditableParamsFromLibrary(
  recipeId: BlenderLibraryRecipeId,
  actualParams: Record<string, unknown> = {},
): Local3dParams | undefined {
  const { adoptedParams, supportedParams } = resolveBlenderParams({
    jobId: "probe",
    slotId: "probe",
    mode: "parametric-library",
    originMode: "strict-original",
    seed: 1,
    recipeId,
    recipeParams: actualParams,
    wallClockLimitSec: 60,
    maxOutputBytes: DEFAULT_BLENDER_MAX_OUTPUT_BYTES,
    offlineOnly: true,
  });
  const effectiveVariant =
    typeof adoptedParams.variant === "string"
      ? adoptedParams.variant
      : typeof supportedParams.variant?.default === "string"
        ? supportedParams.variant.default
        : undefined;
  const editable: Record<string, Local3dParams[string]> = {};
  for (const [paramKey, rule] of Object.entries(supportedParams)) {
    if (rule.whenVariant && effectiveVariant !== rule.whenVariant) continue;
    const current = Object.hasOwn(adoptedParams, paramKey) ? adoptedParams[paramKey] : rule.default;
    if ((rule.type === "number" || rule.type === "integer") &&
        typeof rule.min === "number" && typeof rule.max === "number" && rule.min < rule.max) {
      const numeric = typeof current === "number" && Number.isFinite(current)
        ? current
        : typeof rule.default === "number" ? rule.default : rule.min;
      const clamped = Math.max(rule.min, Math.min(rule.max, numeric));
      editable[paramKey] = { type: "number", value: clamped, min: rule.min, max: rule.max };
    } else if (rule.type === "boolean") {
      editable[paramKey] = { type: "boolean", value: typeof current === "boolean" ? current : Boolean(rule.default) };
    } else if (rule.type === "rgb") {
      const hex = rgbTupleToHex(current) ?? rgbTupleToHex(rule.default);
      if (hex) editable[paramKey] = { type: "color", value: hex };
    }
  }
  const parsed = Local3dParamsSchema.safeParse(editable);
  return parsed.success ? parsed.data : undefined;
}

export function applyParamOverridesToLibraryParams(
  recipeId: BlenderLibraryRecipeId,
  baseActualParams: Record<string, unknown>,
  overrides: NonNullable<Local3dWorkerStart["paramOverrides"]>,
): { readonly rawRecipeParams: Record<string, unknown>; readonly editableParams: Local3dParams } {
  const { adoptedParams, supportedParams } = resolveBlenderParams({
    jobId: "probe",
    slotId: "probe",
    mode: "parametric-library",
    originMode: "strict-original",
    seed: 1,
    recipeId,
    recipeParams: baseActualParams,
    wallClockLimitSec: 60,
    maxOutputBytes: DEFAULT_BLENDER_MAX_OUTPUT_BYTES,
    offlineOnly: true,
  });
  const effectiveVariant =
    typeof adoptedParams.variant === "string"
      ? adoptedParams.variant
      : typeof supportedParams.variant?.default === "string"
        ? supportedParams.variant.default
        : undefined;
  const merged: Record<string, unknown> = { ...adoptedParams };
  for (const [paramKey, rawVal] of Object.entries(overrides)) {
    const rule = Object.hasOwn(supportedParams, paramKey) ? supportedParams[paramKey] : undefined;
    if (!rule || rule.type === "enum" || (rule.whenVariant && effectiveVariant !== rule.whenVariant)) {
      throw new Error("UNKNOWN_PARAMETER");
    }
    if (rule.type === "boolean") {
      if (typeof rawVal !== "boolean") throw new Error("INVALID_PARAMETER");
      merged[paramKey] = rawVal;
    } else if (rule.type === "rgb") {
      if (typeof rawVal !== "string" || !/^#[a-fA-F0-9]{6}$/.test(rawVal)) throw new Error("INVALID_PARAMETER");
      merged[paramKey] = hexToRgbTuple(rawVal);
    } else if (rule.type === "integer" || rule.type === "number") {
      if (typeof rawVal !== "number" || !Number.isFinite(rawVal) ||
          rawVal < rule.min! || rawVal > rule.max!) {
        throw new Error("INVALID_PARAMETER");
      }
      const value = rule.type === "integer" ? Math.round(rawVal) : rawVal;
      if (value < rule.min! || value > rule.max!) throw new Error("INVALID_PARAMETER");
      merged[paramKey] = value;
    } else {
      throw new Error("UNKNOWN_PARAMETER");
    }
  }
  const validated = resolveBlenderParams({
    jobId: "validate",
    slotId: "validate",
    mode: "parametric-library",
    originMode: "strict-original",
    seed: 1,
    recipeId,
    recipeParams: merged,
    wallClockLimitSec: 60,
    maxOutputBytes: DEFAULT_BLENDER_MAX_OUTPUT_BYTES,
    offlineOnly: true,
  });
  const editableParams = buildEditableParamsFromLibrary(recipeId, validated.adoptedParams);
  if (!editableParams) throw new Error("INVALID_PARAMETER");
  return { rawRecipeParams: validated.adoptedParams, editableParams };
}

export function synthesizeEditableScriptParams(
  script: string,
  actualParams: Record<string, unknown> | undefined,
): Local3dParams | undefined {
  if (!actualParams || !script.includes("PM_PARAMS")) return undefined;
  const editable: Record<string, Local3dParams[string]> = {};
  for (const [paramKey, val] of Object.entries(actualParams)) {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,47}$/.test(paramKey) ||
        Object.hasOwn(Object.prototype, paramKey) || paramKey === "prototype") continue;
    if (!script.includes('"' + paramKey + '"') && !script.includes("'" + paramKey + "'")) continue;
    if (typeof val === "number" && Number.isFinite(val) && val >= -1e6 && val <= 1e6) {
      let min: number;
      let max: number;
      if (val > 0) {
        min = Math.max(-1e6, Number((val * 0.25).toFixed(4)));
        max = Math.min(1e6, Number(Math.max(val * 4, val + 1).toFixed(4)));
      } else if (val < 0) {
        min = Math.max(-1e6, Number(Math.min(val * 4, val - 1).toFixed(4)));
        max = Math.min(1e6, Number((val * 0.25).toFixed(4)));
      } else {
        min = -10;
        max = 10;
      }
      if (min < max && val >= min && val <= max) {
        editable[paramKey] = { type: "number", value: val, min, max };
      }
    } else if (typeof val === "string" && /^#[a-fA-F0-9]{6}$/.test(val)) {
      editable[paramKey] = { type: "color", value: val };
    } else if (typeof val === "boolean") {
      editable[paramKey] = { type: "boolean", value: val };
    }
    if (Object.keys(editable).length >= 48) break;
  }
  const parsed = Local3dParamsSchema.safeParse(editable);
  return parsed.success ? parsed.data : undefined;
}

export function inferLocal3dCategory(hints: {
  readonly recipeId?: string;
  readonly actorRole?: string;
  readonly preserveNodes?: readonly string[];
  readonly slotId?: string;
  readonly slotLabel?: string;
  readonly glbRelPath?: string;
}): Local3dWorkerStart["category"] {
  if (hints.recipeId === "hero-sports-car-lod0") return "vehicle";
  if (hints.recipeId === "hero-character-rigged") return "character";
  if (hints.recipeId === "architectural-facade-block" ||
      hints.recipeId === "street-prop-hero" ||
      hints.recipeId === "terrain-cliff-setpiece") return "prop";
  if (hints.actorRole === "vehicle_prop") return "vehicle";
  if (hints.actorRole === "humanoid_actor") return "character";
  if (hints.actorRole === "environment_prop") return "prop";
  const nodes = hints.preserveNodes ?? [];
  const wheelNodes = nodes.filter(n => /(?:^|[_-])wheel(?:$|[_0-9-])|^wheel/i.test(n));
  if (wheelNodes.length >= 2) return "vehicle";
  if (nodes.some(n => /\b(?:armature|humanoid|pelvis|hips|spine)\b|hero_armature|hero_body/i.test(n))) {
    return "character";
  }
  const text = [hints.slotId ?? "", hints.slotLabel ?? "", hints.glbRelPath ?? ""].join(" ");
  if (/(?:^|[^a-z0-9])(?:car|kart|vehicle|truck|bike|gt|racer|chassis|sedan|coupe|supercar)(?:$|[^a-z0-9])/i.test(text)) {
    return "vehicle";
  }
  if (/(?:^|[^a-z0-9])(?:character|humanoid|driver|avatar|soldier|knight|hero_char|player_char)(?:$|[^a-z0-9])/i.test(text)) {
    return "character";
  }
  return "prop";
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
  if (receipt.status === "completed" &&
      (receipt.mode === "parametric-library"
        ? (receipt.sandboxMode === "os-sandbox-verified" || receipt.sandboxMode === "library-only")
        : (receipt.mode === "sandboxed-script" && receipt.sandboxMode === "os-sandbox-verified")) &&
      receipt.validation.zeroExternalUris &&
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

import { z } from "zod";
import {
  BlenderLibraryRecipeIdSchema,
  DEFAULT_BLENDER_MAX_OUTPUT_BYTES,
  Local3dFailureReasonCodeSchema,
  Local3dParamsSchema, Local3dOverridesSchema, Local3dPreserveNodesSchema,
  type BlenderLibraryRecipeId,
  type Local3dFailureDetail,
  type Local3dFailureReasonCode,
  type Local3dFailureRuleId,
  type Local3dFailureStage,
  type Local3dParams,
  type Local3dPythonExceptionType,
  type Local3dWorkerStart, type Local3dMeshChecks, type Local3dStats, type BlenderAssetJobReceipt,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import {
  ACTOR_ROLE_BUDGETS,
  inspectGlbBufferAsync, assessGlbRuntimeIntakeAsync, collectGltfSceneNodes,
  decodeAndAnalyzeActorGlb, preflightAndFitHumanoidPose,
  readGlbDocument, checkBlenderPythonScriptSafety, normalizeStaticViolationRuleId, resolveBlenderParams,
  sanitizeBlockedModuleName,
} from "@pressmake/core";

export const RESPONSE_LIMIT = 128 * 1024;
export const VERIFIED_SCRIPT_LIMIT = 1024 * 1024;
export const PATCH_SNIPPET_LIMIT = 32 * 1024;
export const GLB_LIMIT = DEFAULT_BLENDER_MAX_OUTPUT_BYTES;
const materialStyle = z.enum(["pbr", "flat", "vertex-color"]).optional();

export const triangles = (category: Local3dWorkerStart["category"]) =>
  category === "prop" ? ACTOR_ROLE_BUDGETS.environment_prop.maxTriangles : ACTOR_ROLE_BUDGETS.hero.maxTriangles;
export const maxRuntimeBytes = (category: Local3dWorkerStart["category"]) =>
  category === "prop" ? ACTOR_ROLE_BUDGETS.environment_prop.maxBytes : ACTOR_ROLE_BUDGETS.hero.maxBytes;
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const preserveNodesSchema = Local3dPreserveNodesSchema.refine(names => names.length > 0);
const recipe = z.object({
  materialStyle,
  params: Local3dParamsSchema,
  preserveNodes: preserveNodesSchema,
}).strict();
const generated = recipe.extend({ script: z.string().min(1).max(RESPONSE_LIMIT) });
export const savedRecipe = z.object({
  version: z.literal(1),
  displayOnly: z.boolean().optional(),
  mode: z.literal("sandboxed-script").optional(),
  materialStyle,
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
  displayOnly: z.boolean().optional(),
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
  materialStyle?: Recipe["materialStyle"];
  params?: Local3dParams;
  preserveNodes: string[];
};
const paramPatch = z.object({ params: Local3dOverridesSchema }).strict();
const textPatch = z.object({
  baseHash: hash,
  old: z.string().min(1).max(PATCH_SNIPPET_LIMIT),
  replacement: z.string().max(PATCH_SNIPPET_LIMIT),
}).strict();

export class Local3dStructuredError extends Error {
  readonly errorCode: string;
  readonly failureDetail: Local3dFailureDetail;
  constructor(errorCode: string, failureDetail: Local3dFailureDetail) {
    super(errorCode);
    this.name = "Local3dStructuredError";
    this.errorCode = errorCode;
    this.failureDetail = failureDetail;
  }
}

export class Repairable extends Local3dStructuredError {
  readonly repairSignature: string;
  readonly repairHint?: string;
  constructor(
    repairSignature: string,
    options?: {
      readonly errorCode?: string;
      readonly failureDetail?: Local3dFailureDetail;
      readonly repairHint?: string;
    },
  ) {
    const wireCode =
      options?.errorCode ?? (/^[A-Z0-9_]{1,80}$/.test(repairSignature) ? repairSignature : "BLENDER_FAILED");
    const parsedReason = Local3dFailureReasonCodeSchema.safeParse(wireCode);
    const detail: Local3dFailureDetail = options?.failureDetail ?? {
      stage: "model_generation",
      reasonCode: parsedReason.success ? parsedReason.data : "LOCAL_3D_FAILED",
    };
    super(wireCode, detail);
    this.name = "Repairable";
    this.repairSignature = repairSignature;
    if (options?.repairHint) this.repairHint = options.repairHint;
  }
}

export function parseModel(text: string, parent?: Recipe): ModelOutput {
  let value: unknown;
  if (Buffer.byteLength(text) > RESPONSE_LIMIT) throw new Local3dStructuredError("RESPONSE_LIMIT", {
    stage: "model_generation", reasonCode: "RESPONSE_LIMIT",
  });
  const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(text.trim());
  try { value = JSON.parse(fenced?.[1] ?? text); } catch {
    throw new Repairable("INVALID_JSON", {
      errorCode: "INVALID_JSON",
      failureDetail: { stage: "model_generation", reasonCode: "INVALID_JSON" },
    });
  }
  if (parent) {
    const fields = value && typeof value === "object" && !Array.isArray(value) ? Object.keys(value) : [];
    const byParams = fields.includes("params");
    const delta = (byParams ? paramPatch : textPatch).safeParse(value);
    if (!delta.success) {
      const field = delta.error.issues[0]?.path[0];
      const editField = byParams && fields.some(key => Object.hasOwn(textPatch.shape, key)) ? "conflict"
        : field === "params" || field === "baseHash" || field === "old" || field === "replacement" ? field : "object";
      throw new Repairable("INVALID_EDIT_" + editField.toUpperCase(), {
        errorCode: "INVALID_EDIT",
        failureDetail: { stage: "model_generation", reasonCode: "INVALID_EDIT", editField },
        repairHint: "Invalid edit field " + editField +
          ". Return only params OR one baseHash, old, replacement patch. Use the exact source hash and unique snippet.",
      });
    }
    if ("params" in delta.data) return override(parent, delta.data.params);
    const { baseHash, old, replacement } = delta.data;
    const offset = parent.script.indexOf(old);
    if (baseHash !== parent.scriptHash || sha256Hex(parent.script) !== baseHash ||
        offset < 0 || offset !== parent.script.lastIndexOf(old)) {
      throw new Local3dStructuredError("PATCH_BASE_CONFLICT", {
        stage: "model_generation",
        reasonCode: "PATCH_BASE_CONFLICT",
      });
    }
    return validate({
      script: parent.script.slice(0, offset) + replacement + parent.script.slice(offset + old.length),
      ...(parent.params ? { params: parent.params } : {}),
      preserveNodes: parent.preserveNodes, materialStyle: parent.materialStyle,
    });
  }
  const result = generated.safeParse(value);
  if (!result.success) {
    throw new Repairable("INVALID_RECIPE", {
      errorCode: "INVALID_RECIPE",
      failureDetail: { stage: "model_generation", reasonCode: "INVALID_RECIPE" },
    });
  }
  return validate(result.data);
}

export function override(parent: Recipe, values: NonNullable<Local3dWorkerStart["paramOverrides"]>): ModelOutput {
  if (!parent.params) {
    throw new Local3dStructuredError("UNKNOWN_PARAMETER", { stage: "capability", reasonCode: "UNKNOWN_PARAMETER" });
  }
  const params = structuredClone(parent.params);
  for (const [key, value] of Object.entries(values)) {
    if (!Object.hasOwn(params, key)) {
      throw new Local3dStructuredError("UNKNOWN_PARAMETER", { stage: "capability", reasonCode: "UNKNOWN_PARAMETER" });
    }
    Object.assign(params[key]!, { value });
  }
  if (!Local3dParamsSchema.safeParse(params).success) {
    throw new Local3dStructuredError("INVALID_PARAMETER", { stage: "capability", reasonCode: "INVALID_PARAMETER" });
  }
  return validate({ script: parent.script, params, preserveNodes: parent.preserveNodes, materialStyle: parent.materialStyle },
    VERIFIED_SCRIPT_LIMIT);
}

function validate(output: ModelOutput, limit = RESPONSE_LIMIT) {
  const { script } = output;
  if (Buffer.byteLength(script) > limit) {
    throw new Local3dStructuredError("RESPONSE_LIMIT", {
      stage: "model_generation",
      reasonCode: "RESPONSE_LIMIT",
    });
  }
  const safety = checkBlenderPythonScriptSafety(script, sha256Hex(script), { workshopScope: true });
  if (!safety.ok) {
    const ruleId =
      safety.firstRuleId ??
      (safety.violations[0] ? normalizeStaticViolationRuleId(safety.violations[0]) : undefined);
    const blockedModule = safety.firstBlockedModule;
    const onlyUnlistedImports =
      safety.hasHighRiskViolation !== true &&
      safety.violations.length > 0 &&
      safety.violations.every((v) => v.startsWith("WORKSHOP_UNLISTED_IMPORT:"));
    if (onlyUnlistedImports) {
      throw new Repairable(`UNLISTED_IMPORT_${(blockedModule ?? "MODULE").replace(/[^a-zA-Z0-9_]/g, "_").toUpperCase()}`, {
        errorCode: "SCRIPT_SECURITY_REJECTED",
        failureDetail: {
          stage: "static_check",
          reasonCode: "SCRIPT_SECURITY_REJECTED",
          ruleId: "workshop_forbidden_import",
          ...(blockedModule ? { blockedModule } : {}),
          ...(safety.firstViolationLine !== undefined ? { lineNumber: safety.firstViolationLine } : {}),
        },
        repairHint: blockedModule
          ? `Module "${blockedModule}" is not available in the local Blender workshop sandbox. Remove it and re-implement using allowed modules (bpy, bmesh, mathutils, numpy, bl_math, math, or safe bpy_extras.* submodules).`
          : "Remove unlisted module imports and use only allowed modules (bpy, bmesh, mathutils, numpy, bl_math, math, or safe bpy_extras.* submodules).",
      });
    }
    throw new Local3dStructuredError("SCRIPT_SECURITY_REJECTED", {
      stage: "static_check",
      reasonCode: "SCRIPT_SECURITY_REJECTED",
      ...(ruleId ? { ruleId } : {}),
      ...(blockedModule ? { blockedModule } : {}),
      ...(safety.firstViolationLine !== undefined ? { lineNumber: safety.firstViolationLine } : {}),
    });
  }
  // The sandbox checks real function nodes and tracks reads, including dynamic keys.
  if (!safety.hasFunctionToken) {
    throw new Repairable("MISSING_EDITABLE_PARTS", {
      repairHint: "Define a Python function to build the model and call it.",
    });
  }
  return output;
}

export function isWorkshopScriptCompatible(
  script: string,
  preserveNodes: readonly string[],
  params?: Local3dParams,
): { readonly ok: true; readonly preserveNodes: string[]; readonly paramsOnly: boolean } | { readonly ok: false; readonly reason: string } {
  if (!script.trim() || Buffer.byteLength(script, "utf8") > VERIFIED_SCRIPT_LIMIT) {
    return { ok: false, reason: "RESPONSE_LIMIT" };
  }
  const safety = checkBlenderPythonScriptSafety(script, sha256Hex(script), { workshopScope: true });
  if (!safety.ok) {
    return { ok: false, reason: "SCRIPT_SECURITY_REJECTED" };
  }
  if (!safety.hasFunctionToken) return { ok: false, reason: "MISSING_EDITABLE_PARTS" };
  const nodes = preserveNodesSchema.safeParse(preserveNodes);
  if (!nodes.success) return { ok: false, reason: "INVALID_PRESERVE_NODES" };
  if (params !== undefined && !Local3dParamsSchema.safeParse(params).success) {
    return { ok: false, reason: "INVALID_PARAMS" };
  }
  const paramsOnly = Buffer.byteLength(script) > RESPONSE_LIMIT;
  if (paramsOnly && !params) return { ok: false, reason: "SCRIPT_TOO_LARGE_FOR_TEXT_EDIT" };
  return { ok: true, preserveNodes: nodes.data, paramsOnly };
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
  if (!actualParams || !checkBlenderPythonScriptSafety(script, undefined, { workshopScope: true }).hasParamsToken) return undefined;
  const editable: Record<string, Local3dParams[string]> = {};
  for (const [paramKey, val] of Object.entries(actualParams)) {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,47}$/.test(paramKey) ||
        Object.hasOwn(Object.prototype, paramKey) || paramKey === "prototype") continue;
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

export function systemPrompt(req: Local3dWorkerStart, editing: boolean, blenderVersion?: string,
  boundSlot = Boolean(req.slotContext)) {
  const cleanVersion =
    blenderVersion && /^\d{1,3}(?:\.\d{1,3}){1,2}/.test(blenderVersion.trim())
      ? blenderVersion.trim()
      : undefined;
  return [
    "Design an original game model in Blender using the supplied brief only. Return exactly one JSON object, no fences.",
    cleanVersion
      ? `Target local Blender version: ${cleanVersion}. Do NOT use APIs removed in Blender 4.1+/5.x (such as mesh.use_auto_smooth, mesh.auto_smooth_angle, or mesh.calc_normals_split()). Prefer bmesh and direct bpy.data APIs over context-sensitive bpy.ops operators (e.g., bpy.ops.object.modifier_apply or mode switches) that fail with poll() context errors.`
      : "Target Blender 4.1+/5.x compatibility. Do NOT use removed APIs (such as mesh.use_auto_smooth, mesh.auto_smooth_angle, or mesh.calc_normals_split()). Prefer bmesh and direct bpy.data APIs over context-sensitive bpy.ops operators that fail with poll() context errors.",
    "bpy, bmesh, Vector, Euler, Matrix, random, math are preloaded; standard modeling/math imports (bpy, bmesh, mathutils, bl_math, numpy and numpy.* math submodules, safe bpy_extras submodules mesh_utils/object_utils/node_shader_utils/bmesh_utils/view3d_utils/anim_utils/armature_utils, math, cmath, random, colorsys, itertools, functools, operator, collections, dataclasses, typing, enum, copy, statistics, bisect, heapq, array, re, json, fractions, decimal, numbers, string, abc, contextlib, struct, hashlib, uuid, textwrap, unicodedata, pprint), collections/sub-collections (.objects.link/.children.link), shader node_tree.links.new, and helper classes are allowed. Never use OS/file/network/subprocess/dynamic-eval imports or APIs (os, sys, subprocess, socket, pathlib, shutil, bpy_extras.io_utils, open, eval, exec, bpy.ops.wm, bpy.data.libraries, filepath). Host owns file I/O and glTF export.",
    "Use random.seed(PM_SEED) for randomness. Build distinct named parts in functions and call them, use independent named materials, bevels and readable proportions.",
    "Use stable, unique Unicode node names without control characters, meters, Z up, ground at z=0, front -Y. Host exports glTF. Preserve salient silhouette and 2-3 identifying features.",
    !boundSlot ? "Static display model. Honor the brief's pose, anatomy and wheel layout." :
      req.category === "character" ? "Character in neutral T-pose, separated arms, no promised rig." :
      req.category === "vehicle" ? "For this vehicle slot, preserve separate wheels and centered axle pivots." : "Static prop.",
    "Triangle limit " + triangles(req.category) + ". PM_PARAMS maps keys to raw values, not descriptors. Read every exposed value by subscript, get or items. Pure math and iteration builtins including divmod, next and iter are available.",
    editing ? 'Edit only requested parts. Prefer {"params":{"width":1.2}} using existing keys and bounds. Otherwise return {"baseHash":"<scriptHash>","old":"<unique exact snippet>","replacement":"<new snippet>"}. Preserve all other parts and names.' :
      'Return {"script":"...","params":{"width":{"type":"number","value":1,"min":0.1,"max":4},"paint":{"type":"color","value":"#ea3245"},"trim":{"type":"boolean","value":true}},"preserveNodes":["Body"]}. Choose relevant parameters, 1-48 in total. Use exact exported node names. For solid or vertex colors add top-level "materialStyle":"flat" or "materialStyle":"vertex-color" to preserve authored colors. Default is "pbr".',
  ].join("\n");
}

const STANDARD_REPAIRABLE_PYTHON_EXCEPTIONS: ReadonlySet<Local3dPythonExceptionType> = new Set([
  "SyntaxError",
  "IndentationError",
  "TypeError",
  "NameError",
  "AttributeError",
  "KeyError",
  "IndexError",
  "ZeroDivisionError",
  "ValueError",
  "ImportError",
  "ModuleNotFoundError",
]);

const NON_REPAIRABLE_SECURITY_OR_RESOURCE_RE =
  /PermissionError|Operation not permitted|AST_FORBIDDEN_|SCRIPT_SHA256_MISMATCH|SANDBOX_VIOLATION|MemoryError|\b(?:permission|forbidden|timeout|timed_out|memory|out of memory)\b/i;

const SECURITY_RULE_IDS: ReadonlySet<Local3dFailureRuleId> = new Set([
  "ast_forbidden_attr_link",
  "ast_forbidden_import",
  "ast_forbidden_call",
  "ast_forbidden_attr",
  "ast_forbidden_dunder",
  "ast_forbidden_abs_path",
  "ast_forbidden_workshop_operation",
  "script_sha256_mismatch",
  "empty_script",
  "sandbox_os_permission_denied",
  "workshop_forbidden_builtin",
  "workshop_forbidden_attr",
  "workshop_forbidden_dunder",
  "workshop_forbidden_host_var",
  "workshop_forbidden_ops",
  "workshop_forbidden_filepath",
]);

const RUNTIME_CONTEXT_OR_GEOMETRY_RE =
  /Operator\s+[^\n]+poll\(\)\s*failed|context is incorrect|\bbmesh\b|\bmesh\b|\bmodifier\b|\bobject\b|\bgeometry\b|\bfaces?\b|\bverts?\b|\bedges?\b|\bnormal\b|\bboolean\b|\bmanifold\b|\bextrude\b|\bbevel\b/i;

function deriveFailureDetailFromReceipt(receipt: BlenderAssetJobReceipt): Local3dFailureDetail {
  const trace = receipt.errorMessage ?? "";
  const existing = receipt.failureDetail;
  const parsedReason = Local3dFailureReasonCodeSchema.safeParse(existing?.reasonCode ?? receipt.errorCode);
  let reasonCode: Local3dFailureReasonCode = parsedReason.success
    ? parsedReason.data
    : receipt.status === "timed_out"
      ? "BLENDER_TIMEOUT"
      : receipt.status === "sandbox_rejected"
        ? "SANDBOX_REJECTED"
        : "BLENDER_FAILED";

  let stage: Local3dFailureStage = existing?.stage ?? (
    reasonCode === "MISSING_UV" ? "pbr_bake" :
    reasonCode === "MISSING_PRESERVED_NODE" || reasonCode === "MAX_OUTPUT_BYTES_EXCEEDED" ? "lod_optimize" :
    reasonCode === "OUTPUT_SCAN_REJECTED" || reasonCode === "MISSING_RAW_GLB" ? "output_scan" :
    reasonCode === "SCRIPT_SECURITY_REJECTED" || reasonCode === "MISSING_SCRIPT_SOURCE" ? "static_check" :
    reasonCode === "SANDBOX_MODE_REJECTED" ? "capability" :
    "blender_exec"
  );

  let ruleId: Local3dFailureRuleId | undefined = existing?.ruleId;
  if (!ruleId) {
    if (/Missing Blender UVs/i.test(trace)) {
      reasonCode = "MISSING_UV";
      stage = "pbr_bake";
      ruleId = "missing_uv";
    } else if (/Multi-LOD\s+LOD\d+\s+lost required preserved nodes/i.test(trace)) {
      reasonCode = "MISSING_PRESERVED_NODE";
      stage = "lod_optimize";
      ruleId = "missing_preserved_node";
    } else if (/AST_FORBIDDEN_ATTR_CALL:link\b/.test(trace)) {
      ruleId = "ast_forbidden_attr_link";
    } else if (/AST_UNLISTED_WORKSHOP_IMPORT:[a-zA-Z0-9_.]+/.test(trace) && !/AST_FORBIDDEN_/.test(trace)) {
      ruleId = "workshop_forbidden_import";
    } else if (/\buse_auto_smooth\b/.test(trace) && /AttributeError|has no attribute/i.test(trace)) {
      ruleId = "deprecated_use_auto_smooth";
    } else if (/\bcalc_normals_split\b/.test(trace) && /AttributeError|has no attribute/i.test(trace)) {
      ruleId = "deprecated_calc_normals_split";
    } else if (/Operator\s+[^\n]+poll\(\)\s*failed|context is incorrect/i.test(trace)) {
      ruleId = "operator_context_error";
    }
  }

  let blockedModule: string | undefined = existing?.blockedModule;
  if (!blockedModule) {
    const modMatch =
      /(?:AST_FORBIDDEN_IMPORT|AST_UNLISTED_WORKSHOP_IMPORT|FORBIDDEN_IMPORT|WORKSHOP_UNLISTED_IMPORT):([a-zA-Z0-9_.]+)/.exec(trace) ??
      /No module named ['"]([a-zA-Z0-9_.]+)['"]/.exec(trace);
    if (modMatch?.[1]) {
      blockedModule = sanitizeBlockedModuleName(modMatch[1]);
    }
  }

  let exceptionType: Local3dPythonExceptionType | undefined = existing?.exceptionType;
  if (!exceptionType) {
    const match = /\b(SyntaxError|IndentationError|TypeError|NameError|AttributeError|KeyError|IndexError|ZeroDivisionError|ValueError|ImportError|ModuleNotFoundError|RuntimeError|PermissionError|MemoryError)\b/.exec(trace);
    if (match?.[1]) exceptionType = match[1] as Local3dPythonExceptionType;
  }

  let lineNumber: number | undefined = existing?.lineNumber;
  if (lineNumber === undefined) {
    const lineMatch = /(?:model\.py:|<sandboxed-script>(?:", line |:))(\d+)/.exec(trace);
    if (lineMatch?.[1]) {
      const parsed = Number(lineMatch[1]);
      if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 1_000_000) lineNumber = parsed;
    }
  }

  return {
    stage,
    reasonCode,
    receiptStatus: receipt.status,
    ...(ruleId ? { ruleId } : {}),
    ...(blockedModule ? { blockedModule } : {}),
    ...(exceptionType ? { exceptionType } : {}),
    ...(lineNumber !== undefined ? { lineNumber } : {}),
    ...(existing?.exitCode !== undefined ? { exitCode: existing.exitCode } : {}),
  };
}

export function checkReceipt(receipt: BlenderAssetJobReceipt) {
  if (receipt.status === "completed" &&
      (receipt.mode === "parametric-library"
        ? (receipt.sandboxMode === "os-sandbox-verified" || receipt.sandboxMode === "library-only")
        : (receipt.mode === "sandboxed-script" && receipt.sandboxMode === "os-sandbox-verified")) &&
      receipt.validation.zeroExternalUris &&
      receipt.validation.zeroSymlinkEscapes && receipt.validation.boundsFinite) return;

  const detail = deriveFailureDetailFromReceipt(receipt);
  const trace = receipt.errorMessage ?? "";

  if (receipt.status === "failed" && (detail.reasonCode === "MAX_OUTPUT_BYTES_EXCEEDED" ||
      detail.ruleId === "output_files_exceeded")) {
    throw new Local3dStructuredError(detail.ruleId === "output_files_exceeded" ?
      "MAX_OUTPUT_FILES_EXCEEDED" : "MAX_OUTPUT_BYTES_EXCEEDED", detail);
  }
  if (receipt.status === "failed" && detail.reasonCode === "MISSING_EDITABLE_PARTS") {
    const missing = /PM_MISSING_EDITABLE_PARTS:params:([a-zA-Z0-9_,]+)/.exec(trace)?.[1];
    throw new Repairable("MISSING_EDITABLE_PARTS", {
      failureDetail: detail,
      repairHint: missing ? "Read these PM_PARAMS values when building the model: " + missing :
        "Define a model-building function and consume every declared PM_PARAMS value.",
    });
  }
  // Never retry high-risk security/sandbox rejections; allow bounded auto-repair only for non-dangerous unlisted imports
  if (receipt.status === "sandbox_rejected") {
    if (receipt.errorCode === "MAX_OUTPUT_BYTES_EXCEEDED" || detail.reasonCode === "MAX_OUTPUT_BYTES_EXCEEDED") {
      throw new Local3dStructuredError("MAX_OUTPUT_BYTES_EXCEEDED", {
        ...detail,
        reasonCode: "MAX_OUTPUT_BYTES_EXCEEDED",
        ruleId: "output_bytes_exceeded",
      });
    }
    if (
      detail.ruleId === "workshop_forbidden_import" &&
      !/AST_FORBIDDEN_|FORBIDDEN_IMPORT:|FORBIDDEN_OS_CALL|FORBIDDEN_EXEC_OR_EVAL|FORBIDDEN_DUNDER_ESCAPE|FORBIDDEN_HARDCODED_ABS_PATH|WORKSHOP_FORBIDDEN_(?:HOST_VAR|OPS|FILEPATH|BUILTIN|ATTR)/i.test(trace)
    ) {
      const blockedMod = detail.blockedModule;
      throw new Repairable(`UNLISTED_IMPORT_${(blockedMod ?? "MODULE").replace(/[^a-zA-Z0-9_]/g, "_").toUpperCase()}`, {
        errorCode: receipt.errorCode === "SCRIPT_SECURITY_REJECTED" ? "SCRIPT_SECURITY_REJECTED" : "SANDBOX_REJECTED",
        failureDetail: detail,
        repairHint: blockedMod
          ? `Module "${blockedMod}" is not available in the local Blender workshop sandbox. Remove it and re-implement using allowed modules (bpy, bmesh, mathutils, numpy, bl_math, math, or safe bpy_extras.* submodules).`
          : "Remove unlisted module imports and use only allowed modules (bpy, bmesh, mathutils, numpy, bl_math, math, or safe bpy_extras.* submodules).",
      });
    }
    if (receipt.errorCode === "SCRIPT_SECURITY_REJECTED" || detail.reasonCode === "SCRIPT_SECURITY_REJECTED") {
      throw new Local3dStructuredError("SCRIPT_SECURITY_REJECTED", {
        ...detail,
        reasonCode: "SCRIPT_SECURITY_REJECTED",
      });
    }
    throw new Local3dStructuredError("SANDBOX_REJECTED", detail);
  }

  if (receipt.status === "timed_out") {
    throw new Local3dStructuredError("BLENDER_TIMEOUT", {
      ...detail,
      stage: detail.stage ?? "blender_exec",
      reasonCode: detail.reasonCode === "BLENDER_IN_PROGRESS_TIMEOUT" ? "BLENDER_IN_PROGRESS_TIMEOUT" : "BLENDER_TIMEOUT",
    });
  }

  if (receipt.status === "failed") {
    if (detail.reasonCode === "MISSING_UV") {
      throw new Local3dStructuredError("MISSING_UV", {
        ...detail,
        stage: "pbr_bake",
        reasonCode: "MISSING_UV",
        ruleId: "missing_uv",
      });
    }
    if (detail.reasonCode === "MISSING_PRESERVED_NODE") {
      throw new Repairable("MISSING_PRESERVED_NODE", {
        errorCode: "MISSING_PRESERVED_NODE",
        failureDetail: {
          ...detail,
          stage: "lod_optimize",
          reasonCode: "MISSING_PRESERVED_NODE",
          ruleId: "missing_preserved_node",
        },
        repairHint: "Ensure every node name in preserveNodes matches an exported Blender object with non-empty geometry.",
      });
    }
    if (detail.reasonCode === "MISSING_RAW_GLB") {
      throw new Local3dStructuredError("MISSING_RAW_GLB", {
        ...detail,
        stage: "output_scan",
        reasonCode: "MISSING_RAW_GLB",
        ruleId: "missing_raw_glb",
      });
    }

    if (
      (receipt.errorCode === "BLENDER_EXIT_NONZERO" || detail.reasonCode === "BLENDER_EXIT_NONZERO") &&
      detail.exceptionType &&
      detail.lineNumber !== undefined &&
      !NON_REPAIRABLE_SECURITY_OR_RESOURCE_RE.test(trace) &&
      !(detail.ruleId && SECURITY_RULE_IDS.has(detail.ruleId))
    ) {
      const isStandardRepairable = STANDARD_REPAIRABLE_PYTHON_EXCEPTIONS.has(detail.exceptionType);
      const isSafeRuntimeRepairable =
        detail.exceptionType === "RuntimeError" &&
        detail.ruleId !== "gltf_export_failed" &&
        !/Blender glTF export did not finish/i.test(trace) &&
        (detail.ruleId === "operator_context_error" || RUNTIME_CONTEXT_OR_GEOMETRY_RE.test(trace));

      if (isStandardRepairable || isSafeRuntimeRepairable) {
        const repairHint =
          detail.ruleId === "deprecated_use_auto_smooth" || detail.ruleId === "deprecated_calc_normals_split"
            ? "Remove Blender 3.x/4.0 removed mesh smooth/normal APIs (e.g. use_auto_smooth, calc_normals_split)."
            : detail.exceptionType === "ModuleNotFoundError" || detail.exceptionType === "ImportError"
              ? detail.blockedModule
                ? `Module "${detail.blockedModule}" is not installed in local Blender. Remove it and re-implement using bpy, bmesh, mathutils, numpy, bl_math, or math.`
                : "Replace the missing Python import with bpy, bmesh, mathutils, numpy, bl_math, or math."
              : detail.ruleId === "operator_context_error" || detail.exceptionType === "RuntimeError"
                ? "Replace context-sensitive bpy.ops operators with bmesh or direct bpy.data APIs."
                : undefined;
        throw new Repairable(`${detail.exceptionType}_LINE_${detail.lineNumber}`, {
          errorCode: "BLENDER_FAILED",
          failureDetail: detail,
          ...(repairHint ? { repairHint } : {}),
        });
      }
    }
  }

  throw new Local3dStructuredError("BLENDER_FAILED", detail);
}

export async function inspectCandidate(bytes: Buffer, category: Local3dWorkerStart["category"],
  preserve: string[], signal: AbortSignal, boundSlot = false): Promise<Local3dStats> {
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
    profile: category === "character" ? "static-character" :
      category === "vehicle" && boundSlot ? "articulated-vehicle" : "static",
    role: category === "prop" ? "environment_prop" : category === "character" ? "humanoid_actor" : "vehicle_prop",
    budgetTier: category === "prop" ? "environment_prop" : "hero",
  });
  if (!inspection.valid || !inspection.selfContained || !inspection.bounds || inspection.geometryVerified === false ||
      inspection.bounds.size.some(n => !Number.isFinite(n)) || !inspection.triangleCount ||
      mesh.zeroAreaFaces >= inspection.triangleCount) {
    throw new Repairable("EMPTY_GEOMETRY", {
      errorCode: "EMPTY_GEOMETRY",
      failureDetail: {
        stage: "intake",
        reasonCode: "EMPTY_GEOMETRY",
        ruleId: "empty_geometry",
        ...(intake.issues.length > 0 ? { intakeIssues: [...intake.issues] } : {}),
      },
    });
  }
  const scene = [...collectGltfSceneNodes(readGlbDocument(bytes).doc).values()];
  const nodes: Local3dStats["nodes"] = preserve.map(name => {
    const found = scene.filter(({ node }) => node.name === name);
    if (found.length !== 1) {
      throw new Repairable("MISSING_PRESERVED_NODE", {
        errorCode: "MISSING_PRESERVED_NODE",
        failureDetail: {
          stage: "intake",
          reasonCode: "MISSING_PRESERVED_NODE",
          ruleId: "missing_preserved_node",
          ...(intake.issues.length > 0 ? { intakeIssues: [...intake.issues] } : {}),
        },
      });
    }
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

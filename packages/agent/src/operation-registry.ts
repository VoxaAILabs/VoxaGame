import { effectiveMediaRules, mediaBlocked, blockedMediaKinds, proceduralAudioBlocked } from "@pressmake/protocol";
import { ACTOR_ROLE_BUDGETS, KITBASH_RECIPES } from "@pressmake/core";
import { Errors } from "typebox/schema";
import {
  AssetOriginModeSchema, InteractiveInputSchema,
  BlenderJobModeSchema,
  BlenderLibraryRecipeIdSchema,
  DEFAULT_BLENDER_LOD1_MAX_TRIS,
  DEFAULT_BLENDER_LOD2_MAX_TRIS,
  DEFAULT_BLENDER_MAX_OUTPUT_BYTES,
  DEFAULT_BLENDER_WALL_CLOCK_SEC,
  MAX_BLENDER_WALL_CLOCK_SEC,
  MODEL3D_ASSET_TIERS,
  EnvironmentArchetypeSchema,
  EnvironmentLodTierSchema,
  EnvironmentSlotColliderKindSchema,
  MAX_BLENDER_OUTPUT_BYTES,
  ACTOR_BUDGET_TIERS,
  AMBIENTCG_ASSET_TYPES,
  AMBIENTCG_FORMATS,
  AMBIENTCG_MAX_LIMIT,
  AMBIENTCG_RESOLUTIONS,
  AMBIENTCG_SORT_MODES,
  GLB_RUNTIME_PROFILES,
  INFLATE_3D_BACKGROUND_MODES,
  INFLATE_3D_BACK_MODES,
  INFLATE_3D_LIMITS,
  INFLATE_3D_ORIENTATIONS,
  INFLATE_3D_PRESETS,
  INFLATE_3D_PROFILES,
  MAX_PIXEL_ART_TARGET_DIMENSION,
  MediaOperationKindSchema,
  PROP_3D_PRESETS,
  SimulationStrategySchema,
  ViewportIdSchema,
  assertInflate3DModelsOutputPath,
  formatAudioOrMediaEnumHint,
  formatGenerate3dModelSchemaHint,
  formatInflateImageTo3dSchemaHint,
  formatPbrMaterialSchemaHint,
  type CreatorToolSurface,
  type EditImpactScope,
  type MediaOperationKind,
} from "@pressmake/protocol";
import { AUDIO_PRESETS } from "./media-tools.js";
import { gameplayEncoding, playtestHelp, tuningHelp } from "./authoring-help.js";
import type {
  CodexDynamicToolSpec,
  UnifiedHostToolCallbacks,
  UnifiedHostToolContext,
  UnifiedHostToolResult,
} from "./host-tools.js";
import {
  QUARANTINED_UNIFIED_TOOL_NAMES,
  assertNoNewLegacyDualWrite,
  getQuarantinedAliasForOperation,
  isQuarantinedLegacyToolName,
  resolveToolSurface,
  type HostToolSurface,
  type QuarantinedUnifiedToolTarget,
} from "./legacy-compat-quarantine.js";

// ============================================================================
// Canonical OperationRegistry (ADR-006)
// Single authoritative source of truth for input/result JSON schemas,
// permission boundaries, impactScope, idempotency, cancellation/error
// normalization, execution routing, and transport projections across
// Unified Tools, MCP, Pi/BYOK, Codex, ACP, and Quarantined Legacy Surface.
// ============================================================================

export type OperationPermissionBoundary =
  | "read_only"
  | "workspace_write"
  | "external_media"
  | "verification"
  | "plan_workflow"
  | "engine_plugin";

export type OperationImpactScope = EditImpactScope | "read_only" | "verification" | "plan";

export type OperationTransportKind = "unified" | "codex" | "mcp" | "pi" | "acp";

export type OperationCallbackRequirement =
  | "generateImage"
  | "generateModel3d"
  | "resumeMediaOperation"
  | "generateSfx"
  | "generateMusic"
  | "generateTts"
  | "playtestCandidate"
  | "playSession"
  | "simulateGame"
  | "godot.exportWeb";

export type OperationAvailabilityContext = {
  readonly mode: UnifiedHostToolContext["mode"];
  readonly audioProviders?: UnifiedHostToolCallbacks["audioProviders"];
  readonly engineId?: string | undefined;
  readonly toolSurface?: HostToolSurface | undefined;
  mediaPolicy?: import("@pressmake/protocol").CreatorMediaPolicy | undefined;
  readonly blockedMediaKinds?: readonly MediaOperationKind[] | undefined;
  readonly callbacks?:
    | (Partial<Record<keyof UnifiedHostToolCallbacks, unknown>> & {
        readonly godot?: { probeStatus?: unknown; runHeadless?: unknown; exportWeb?: unknown } | undefined;
        readonly toolSurface?: HostToolSurface | undefined;
        readonly audioProviders?: UnifiedHostToolCallbacks["audioProviders"];
      })
    | undefined;
};

export type OperationJsonSchemaBranch = Readonly<{
  type?: "object";
  oneOf?: readonly { required: readonly string[] }[];
  properties?: Readonly<Record<string, Record<string, unknown>>>;
  required?: readonly string[];
  additionalProperties?: boolean;
}>;

export type OperationJsonSchema = Readonly<{
  type: "object";
  properties: Readonly<Record<string, Record<string, unknown>>>;
  required?: readonly string[];
  additionalProperties?: boolean;
  oneOf?: readonly OperationJsonSchemaBranch[];
  anyOf?: readonly OperationJsonSchemaBranch[];
}>;

export type OperationExecutor = (
  ctx: UnifiedHostToolContext,
  args: Record<string, unknown>,
  invocation: ResolvedOperationInvocation,
) => Promise<UnifiedHostToolResult>;

export interface CanonicalOperationSpecInput {
  readonly operationId: string;
  readonly unifiedTool: QuarantinedUnifiedToolTarget;
  readonly action?: string;
  readonly legacyAlias?: string;
  /** Pre-registry, unadvertised programmatic calls. Never projected as legacy tools. */
  readonly directInvocationName?: string;
  readonly timeoutMs?: number;
  readonly permission: OperationPermissionBoundary;
  readonly readOnly: boolean;
  readonly allowedInModes: readonly ("execute" | "plan")[];
  readonly engineConstraint: "all" | "godot-4" | "three-3d";
  readonly impactScope: OperationImpactScope;
  readonly idempotent: boolean;
  readonly longRunning: boolean;
  readonly requiredCallback?: OperationCallbackRequirement;
  readonly description: string;
  readonly unifiedActionDoc?: string;
  readonly legacyDescription?: string;
  readonly inputSchema?: OperationJsonSchema;
  readonly resultSchema?: OperationJsonSchema;
  readonly executor?: OperationExecutor;
}

export interface CanonicalOperationSpec extends CanonicalOperationSpecInput {
  readonly inputSchema: OperationJsonSchema;
  readonly resultSchema: OperationJsonSchema;
  readonly legacyInputSchema?: OperationJsonSchema;
}

export interface ResolvedOperationInvocation {
  readonly operation: CanonicalOperationSpec;
  readonly operationId: string;
  readonly unifiedToolName: QuarantinedUnifiedToolTarget;
  readonly action?: string;
  readonly legacyToolName?: string;
  readonly normalizedArgs: Record<string, unknown>;
  readonly readOnly: boolean;
  readonly permission: OperationPermissionBoundary;
  readonly impactScope: OperationImpactScope;
  readonly viaQuarantinedLegacySurface: boolean;
}

export type OperationPermissionCheckResult =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly code:
        | "TEXT_MODE_DISABLED"
        | "PLAN_MODE_READ_ONLY"
        | "PLAN_MODE_REQUIRED"
        | "ENGINE_MISMATCH"
        | "CREATOR_MEDIA_RESTRICTED"
        | "CALLBACK_UNAVAILABLE";
      readonly reason: string;
    };

export type OperationErrorCode =
  | "ABORTED"
  | "TEXT_MODE_DISABLED"
  | "PLAN_MODE_READ_ONLY"
  | "PLAN_MODE_REQUIRED"
  | "ENGINE_MISMATCH"
  | "CREATOR_MEDIA_RESTRICTED"
  | "CALLBACK_UNAVAILABLE"
  | "UNSUPPORTED_TOOL"
  | "INVALID_ARGUMENTS"
  | "EXECUTION_ERROR";

export interface OperationExecutionResult extends UnifiedHostToolResult {
  readonly operationId: string | null;
  readonly impactScope: OperationImpactScope | "unknown";
  readonly permission: OperationPermissionBoundary | "denied";
  readonly idempotent: boolean;
  readonly viaQuarantinedLegacySurface: boolean;
  readonly cancelled?: boolean;
  readonly errorCode?: OperationErrorCode;
}

export interface TransportProjectedToolDescriptor {
  readonly transport: OperationTransportKind;
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly readOnly: boolean;
  readonly longRunning: boolean;
  readonly operationIds: readonly string[];
}

const UNIFIED_TOOL_SET: ReadonlySet<string> = new Set<string>(QUARANTINED_UNIFIED_TOOL_NAMES);

const DEFAULT_EMPTY_INPUT_SCHEMA: OperationJsonSchema = Object.freeze({
  type: "object" as const,
  properties: Object.freeze({}),
});

const DEFAULT_RESULT_SCHEMA: OperationJsonSchema = Object.freeze({
  type: "object" as const,
  properties: Object.freeze({
    ok: { type: "boolean", description: "Whether the canonical operation succeeded." },
    text: { type: "string", description: "Structured JSON or concise human-readable operation output." },
    images: {
      type: "array",
      items: {
        type: "object",
        properties: {
          dataUrl: { type: "string" },
          mediaType: { type: "string", enum: ["image/png", "image/jpeg", "image/webp"] },
        },
        required: ["dataUrl", "mediaType"],
      },
    },
    details: { type: "object", additionalProperties: true },
    notices: { type: "array", items: { type: "string" } },
  }),
  required: Object.freeze(["ok", "text"]),
});

function makeResultSchema(
  summary: string,
  detailProperties?: Record<string, Record<string, unknown>>,
): OperationJsonSchema {
  return deepFreeze({
    type: "object" as const,
    properties: {
      ok: { type: "boolean", description: "Whether the operation succeeded." },
      text: { type: "string", description: summary },
      ...(detailProperties
        ? {
            details: {
              type: "object",
              properties: detailProperties,
              additionalProperties: true,
            },
          }
        : { details: { type: "object", additionalProperties: true } }),
      images: DEFAULT_RESULT_SCHEMA.properties.images!,
      notices: { type: "array", items: { type: "string" } },
    },
    required: ["ok", "text"],
  });
}

function deepFreeze<T>(value: T): T {
  if (!value || typeof value !== "object") return value;
  for (const child of Object.values(value as Record<string, unknown>)) {
    deepFreeze(child);
  }
  return Object.freeze(value);
}

const SAFE_ARGUMENT_NAME_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,47}$/;
const SENSITIVE_ARGUMENT_NAME_RE =
  /(?:secret|token|password|passwd|passphrase|pwd|api[_-]?key|access[_-]?key|private[_-]?key|auth[_-]?key|bearer|authorization|credential|cookie|session[_-]?key|jwt|sk-[a-z0-9]|ghp_|gho_|xox[baprs]-)/i;
const MAX_REPORTED_UNKNOWN_FIELDS = 12;
const MAX_REPORTED_FIELD_ISSUES = 10;

interface SchemaFieldIssue {
  readonly path: string;
  readonly field: string;
  readonly message: string;
}

interface SchemaMissingRequired {
  readonly key: string;
  readonly expected?: string;
}

interface SchemaViolationSummary {
  readonly unknownFields: readonly string[];
  readonly missingRequired: readonly SchemaMissingRequired[];
  readonly fieldIssues: readonly SchemaFieldIssue[];
  readonly effectiveSchema: OperationJsonSchema;
  readonly branchLabel?: string;
  readonly branchGuide?: string;
  readonly firstField: string;
  readonly firstPath: string;
}

interface ResolvedSchemaBranch {
  readonly effectiveSchema: OperationJsonSchema;
  readonly validationSchema: OperationJsonSchema;
  readonly unionAllowedKeys: ReadonlySet<string>;
  readonly branchLabel?: string;
  readonly branchGuide?: string;
}

function formatUnknownFieldLabel(key: string): string {
  if (!SAFE_ARGUMENT_NAME_RE.test(key) || SENSITIVE_ARGUMENT_NAME_RE.test(key)) {
    return "<redacted>";
  }
  return key;
}

function sanitizeUnknownFieldLabels(keys: readonly string[]): string[] {
  const seen = new Set<string>();
  const labels: string[] = [];
  for (const key of keys) {
    const label = formatUnknownFieldLabel(key);
    if (!seen.has(label)) {
      seen.add(label);
      labels.push(label);
    }
  }
  return labels;
}

function formatUnknownFieldList(keys: readonly string[], maxItems = MAX_REPORTED_UNKNOWN_FIELDS): string {
  const labels = sanitizeUnknownFieldLabels(keys);
  if (labels.length <= maxItems) return labels.join(", ");
  return `${labels.slice(0, maxItems).join(", ")} (+${labels.length - maxItems} more)`;
}

function unescapeJsonPointerSegment(segment: string): string {
  return segment.replace(/~1/g, "/").replace(/~0/g, "~");
}

function describePropertyExpectation(propSchema: Record<string, unknown> | undefined): string | undefined {
  if (!propSchema) return undefined;
  if (propSchema.const !== undefined) {
    return JSON.stringify(propSchema.const);
  }
  if (Array.isArray(propSchema.enum) && propSchema.enum.length > 0) {
    return `one of: ${propSchema.enum.map((v) => JSON.stringify(v)).join(" | ")}`;
  }
  const unionVariants = Array.isArray(propSchema.anyOf)
    ? propSchema.anyOf
    : Array.isArray(propSchema.oneOf)
      ? propSchema.oneOf
      : undefined;
  if (unionVariants && unionVariants.length > 0) {
    const parts = Array.from(
      new Set(
        unionVariants
          .map((variant) => describePropertyExpectation(asRecord(variant) ?? undefined))
          .filter((part): part is string => Boolean(part)),
      ),
    );
    if (parts.length > 0) return parts.join(" | ");
  }
  const type = typeof propSchema.type === "string" ? propSchema.type : undefined;
  if (!type) return undefined;

  if (type === "array") {
    const itemSchema = asRecord(propSchema.items);
    let base = "array";
    if (itemSchema) {
      if (Array.isArray(itemSchema.enum) && itemSchema.enum.length > 0) {
        base = `array of ${itemSchema.enum.map((v) => JSON.stringify(v)).join(" | ")}`;
      } else if (typeof itemSchema.type === "string") {
        base = `array of ${itemSchema.type}`;
      }
    }
    const bounds: string[] = [];
    if (typeof propSchema.minItems === "number") bounds.push(`minItems ${propSchema.minItems}`);
    if (typeof propSchema.maxItems === "number") bounds.push(`maxItems ${propSchema.maxItems}`);
    if (propSchema.uniqueItems === true) bounds.push("unique");
    return bounds.length > 0 ? `${base} (${bounds.join(", ")})` : base;
  }

  if (type === "object") {
    const req = Array.isArray(propSchema.required)
      ? propSchema.required.filter((k): k is string => typeof k === "string")
      : [];
    return req.length > 0 && req.length <= 6 ? `object { ${req.join(", ")} }` : "object";
  }

  const bounds: string[] = [];
  if (type === "string") {
    const minLen = typeof propSchema.minLength === "number" ? propSchema.minLength : undefined;
    const maxLen = typeof propSchema.maxLength === "number" ? propSchema.maxLength : undefined;
    if (minLen !== undefined && maxLen !== undefined) {
      bounds.push(minLen === maxLen ? `length ${minLen}` : `length ${minLen}..${maxLen}`);
    } else if (minLen !== undefined) {
      bounds.push(`minLength ${minLen}`);
    } else if (maxLen !== undefined) {
      bounds.push(`maxLength ${maxLen}`);
    }
    if (typeof propSchema.pattern === "string") bounds.push(`pattern ${propSchema.pattern}`);
  } else if (type === "number" || type === "integer") {
    if (typeof propSchema.minimum === "number" && propSchema.minimum > Number.MIN_SAFE_INTEGER) {
      bounds.push(`>= ${propSchema.minimum}`);
    }
    if (typeof propSchema.exclusiveMinimum === "number") bounds.push(`> ${propSchema.exclusiveMinimum}`);
    if (typeof propSchema.maximum === "number" && propSchema.maximum < Number.MAX_SAFE_INTEGER) {
      bounds.push(`<= ${propSchema.maximum}`);
    }
    if (typeof propSchema.exclusiveMaximum === "number") bounds.push(`< ${propSchema.exclusiveMaximum}`);
  }
  return bounds.length > 0 ? `${type} (${bounds.join(", ")})` : type;
}

function extractBranchLiteralValues(prop: Record<string, unknown> | undefined): unknown[] | null {
  if (!prop) return null;
  if (prop.const !== undefined) return [prop.const];
  if (Array.isArray(prop.enum) && prop.enum.length > 0) return prop.enum;
  return null;
}

function buildBranchSchema(
  parent: OperationJsonSchema,
  branch: OperationJsonSchemaBranch,
): OperationJsonSchema {
  const branchProps = branch.properties ?? {};
  const narrowsProperties = branch.additionalProperties === false && Object.keys(branchProps).length > 0;
  const mergedProps: Record<string, Record<string, unknown>> = {};
  if (narrowsProperties) {
    for (const [key, prop] of Object.entries(branchProps)) {
      const parentProp = Object.hasOwn(parent.properties, key) ? parent.properties[key] : undefined;
      mergedProps[key] = parentProp && prop.const === undefined && prop.enum === undefined
        ? { ...parentProp, ...prop }
        : prop;
    }
  } else {
    for (const [key, prop] of Object.entries(parent.properties)) {
      mergedProps[key] = prop;
    }
    for (const [key, prop] of Object.entries(branchProps)) {
      mergedProps[key] = mergedProps[key] ? { ...mergedProps[key], ...prop } : prop;
    }
  }
  const required = Array.from(
    new Set([...(parent.required ?? []), ...(branch.required ?? [])]),
  ).filter((key) => Object.hasOwn(mergedProps, key));
  const additionalProperties =
    branch.additionalProperties !== undefined ? branch.additionalProperties : parent.additionalProperties;
  return {
    type: "object",
    properties: mergedProps,
    ...(required.length > 0 ? { required } : {}),
    ...(additionalProperties !== undefined ? { additionalProperties } : {}),
  };
}

function resolveSchemaBranch(
  schema: OperationJsonSchema,
  record: Record<string, unknown> | null,
): ResolvedSchemaBranch {
  const branches = schema.oneOf ?? schema.anyOf;
  if (!branches || branches.length === 0) {
    return {
      effectiveSchema: schema,
      validationSchema: schema,
      unionAllowedKeys: new Set(Object.keys(schema.properties)),
    };
  }

  // Build union of all known keys across parent + all branches (for missing/invalid discriminator diagnostics)
  const unionAllowedKeys = new Set<string>(Object.keys(schema.properties));
  const unionProperties: Record<string, Record<string, unknown>> = { ...schema.properties };
  for (const branch of branches) {
    for (const [key, prop] of Object.entries(branch.properties ?? {})) {
      unionAllowedKeys.add(key);
      if (!Object.hasOwn(unionProperties, key)) {
        unionProperties[key] = prop;
      }
    }
  }

  // Detect a clean discriminator key (const or disjoint enum values present in every branch)
  const candidateKeys = Array.from(
    new Set(branches.flatMap((branch) => Object.keys(branch.properties ?? {}))),
  );
  let discriminatorKey: string | undefined;
  let discriminatorMap: Array<{ readonly values: readonly unknown[]; readonly branch: OperationJsonSchemaBranch }> = [];
  for (const key of candidateKeys) {
    const seenValues = new Set<string>();
    const entries: Array<{ readonly values: readonly unknown[]; readonly branch: OperationJsonSchemaBranch }> = [];
    let validDiscriminator = true;
    for (const branch of branches) {
      const values = extractBranchLiteralValues(branch.properties?.[key]);
      if (!values || values.length === 0) {
        validDiscriminator = false;
        break;
      }
      for (const val of values) {
        const serialized = JSON.stringify(val);
        if (seenValues.has(serialized)) {
          validDiscriminator = false;
          break;
        }
        seenValues.add(serialized);
      }
      if (!validDiscriminator) break;
      entries.push({ values, branch });
    }
    if (validDiscriminator && entries.length === branches.length) {
      discriminatorKey = key;
      discriminatorMap = entries;
      break;
    }
  }

  if (discriminatorKey) {
    const allowedValues = discriminatorMap.flatMap((entry) => entry.values);
    const callerVal = record && Object.hasOwn(record, discriminatorKey) ? record[discriminatorKey] : undefined;
    const matched = callerVal !== undefined
      ? discriminatorMap.find((entry) => entry.values.includes(callerVal))
      : undefined;

    if (matched) {
      const effectiveSchema = buildBranchSchema(schema, matched.branch);
      return {
        effectiveSchema,
        validationSchema: effectiveSchema,
        unionAllowedKeys: new Set(Object.keys(effectiveSchema.properties)),
        branchLabel: `${discriminatorKey}=${JSON.stringify(callerVal)}`,
      };
    }

    // Discriminator missing or invalid: validate against base schema (without branch noise) and guide valid branches
    const baseRequired = Array.from(
      new Set([
        ...(schema.required ?? []),
        ...(branches.every((b) => b.required?.includes(discriminatorKey!)) ? [discriminatorKey] : []),
      ]),
    );
    const existingDiscProp = unionProperties[discriminatorKey] ?? {};
    const discProp: Record<string, unknown> = {
      ...existingDiscProp,
      enum: Array.isArray(existingDiscProp.enum) ? existingDiscProp.enum : allowedValues,
    };
    const baseProperties: Record<string, Record<string, unknown>> = {
      ...unionProperties,
      [discriminatorKey]: discProp,
    };
    const baseSchema: OperationJsonSchema = {
      type: "object",
      properties: baseProperties,
      ...(baseRequired.length > 0 ? { required: baseRequired } : {}),
      ...(schema.additionalProperties !== undefined ? { additionalProperties: schema.additionalProperties } : {}),
    };
    const baseReqSet = new Set(baseRequired);
    const branchHints = discriminatorMap
      .map(({ values, branch }) => {
        const label = values.map((v) => JSON.stringify(v)).join("|");
        const extraReq = (branch.required ?? []).filter((k) => !baseReqSet.has(k));
        if (branch.oneOf) extraReq.push(branch.oneOf.map(option => option.required.join(", ")).join(" or "));
        return extraReq.length > 0 ? `${label} requires ${extraReq.join(", ")}` : `${label}`;
      })
      .join("; ");
    return {
      effectiveSchema: baseSchema,
      validationSchema: baseSchema,
      unionAllowedKeys,
      ...(branchHints ? { branchGuide: `Branches by ${discriminatorKey}: ${branchHints}` } : {}),
    };
  }

  // Fallback for non-discriminated oneOf/anyOf: pick the branch with the fewest errors
  let bestBranchSchema = buildBranchSchema(schema, branches[0]!);
  let bestErrorCount = Number.POSITIVE_INFINITY;
  for (const branch of branches) {
    const candidate = buildBranchSchema(schema, branch);
    const [ok, errs] = Errors(candidate, record ?? {});
    if (ok) {
      return {
        effectiveSchema: candidate,
        validationSchema: candidate,
        unionAllowedKeys: new Set(Object.keys(candidate.properties)),
      };
    }
    if (errs.length < bestErrorCount) {
      bestErrorCount = errs.length;
      bestBranchSchema = candidate;
    }
  }
  return {
    effectiveSchema: bestBranchSchema,
    validationSchema: bestBranchSchema,
    unionAllowedKeys: new Set(Object.keys(bestBranchSchema.properties)),
  };
}

function formatSingleTypeBoxError(
  validationSchema: OperationJsonSchema,
  value: unknown,
  error: {
    readonly keyword?: string;
    readonly schemaPath?: string;
    readonly instancePath: string;
  },
  rootMissingSet: ReadonlySet<string>,
  rootUnknownSet: ReadonlySet<string>,
): SchemaFieldIssue | null {
  if (error.keyword === "boolean" && error.schemaPath?.endsWith("/additionalProperties")) {
    return null;
  }

  const rawSegments = error.instancePath
    ? error.instancePath.split("/").slice(1, 9).map(unescapeJsonPointerSegment)
    : [];

  if (rawSegments.length === 0) {
    if (error.keyword === "required" || error.keyword === "additionalProperties") {
      return null;
    }
    if (error.keyword === "oneOf" || error.keyword === "anyOf") {
      return null;
    }
    if (error.keyword === "type") {
      return { path: "/", field: "", message: "/: invalid type (expected object)" };
    }
    return null;
  }

  const topSegment = rawSegments[0]!;
  if (rawSegments.length === 1 && (rootMissingSet.has(topSegment) || rootUnknownSet.has(topSegment))) {
    return null;
  }

  // Walk schema safely without interpolating arbitrary untrusted map keys
  let propSchema: Record<string, unknown> | undefined = Object.hasOwn(validationSchema.properties, topSegment)
    ? validationSchema.properties[topSegment]
    : undefined;
  if (!propSchema) {
    return null;
  }
  const field = topSegment;
  let path = `/${topSegment}`;
  let currentValue: unknown = asRecord(value)?.[topSegment];

  for (const segment of rawSegments.slice(1)) {
    const properties = asRecord(propSchema?.properties);
    const isArrayIndex = propSchema?.type === "array" && /^(?:0|[1-9][0-9]{0,5})$/.test(segment);
    if (properties && Object.hasOwn(properties, segment)) {
      propSchema = asRecord(properties[segment]) ?? undefined;
      path += `/${segment}`;
      currentValue = asRecord(currentValue)?.[segment];
      continue;
    }
    if (isArrayIndex) {
      propSchema = asRecord(propSchema?.items) ?? undefined;
      path += `/${segment}`;
      currentValue = Array.isArray(currentValue) ? currentValue[Number(segment)] : undefined;
      continue;
    }
    const additionalSchema = asRecord(propSchema?.additionalProperties);
    if (additionalSchema) {
      propSchema = additionalSchema;
      path += `/${formatUnknownFieldLabel(segment)}`;
      currentValue = asRecord(currentValue)?.[segment];
      continue;
    }
    break;
  }

  // Nested missing required properties (aggregated at the parent object path)
  if (error.keyword === "required" && Array.isArray(propSchema?.required)) {
    const currentRecord = asRecord(currentValue) ?? {};
    const nestedProps = asRecord(propSchema.properties);
    const nestedMissing = propSchema.required
      .filter(
        (key): key is string =>
          typeof key === "string" && (!Object.hasOwn(currentRecord, key) || currentRecord[key] === undefined),
      )
      .map((key) => {
        const nestedPropSchema = nestedProps && Object.hasOwn(nestedProps, key)
          ? (asRecord(nestedProps[key]) ?? undefined)
          : undefined;
        const exp = describePropertyExpectation(nestedPropSchema);
        return exp ? `${key} (${exp})` : key;
      });
    if (nestedMissing.length > 0) {
      return {
        path,
        field,
        message: `${path}: Missing required argument(s): ${nestedMissing.join(", ")}`,
      };
    }
  }

  // Nested unknown properties (additionalProperties: false)
  if (error.keyword === "additionalProperties") {
    const currentRecord = asRecord(currentValue);
    const nestedProps = asRecord(propSchema?.properties) ?? {};
    const nestedUnknown = currentRecord
      ? Object.keys(currentRecord).filter((key) => !Object.hasOwn(nestedProps, key))
      : [];
    if (nestedUnknown.length > 0) {
      return {
        path,
        field,
        message: `${path}: Unknown argument(s): ${formatUnknownFieldList(nestedUnknown)}`,
      };
    }
    return { path, field, message: `${path}: contains unsupported additional properties` };
  }

  const expected = describePropertyExpectation(propSchema);
  const guidance = propSchema?.validationMessage;
  let reason = "invalid value";
  if (typeof guidance === "string") {
    reason = guidance;
  } else if (error.keyword === "enum" || error.keyword === "const") {
    reason = "must be equal to one of the allowed values";
  } else if (error.keyword === "type") {
    reason = "invalid type";
  } else if (
    error.keyword === "minimum" ||
    error.keyword === "maximum" ||
    error.keyword === "exclusiveMinimum" ||
    error.keyword === "exclusiveMaximum"
  ) {
    reason = "out of range";
  } else if (error.keyword === "minItems" && typeof propSchema?.minItems === "number") {
    reason = `must not have fewer than ${propSchema.minItems} items`;
  } else if (error.keyword === "maxItems" && typeof propSchema?.maxItems === "number") {
    reason = `must not have more than ${propSchema.maxItems} items`;
  } else if (error.keyword === "uniqueItems") {
    reason = "items must be unique";
  } else if (error.keyword === "minLength" || error.keyword === "maxLength") {
    reason = "invalid string length";
  } else if (error.keyword === "pattern") {
    reason = "invalid format";
  } else if (error.keyword === "required") {
    reason = "Missing required argument";
  }

  const suffix = expected && error.keyword !== "uniqueItems" ? ` (expected ${expected})` : "";
  return { path, field, message: `${path}: ${reason}${suffix}` };
}

function analyzeSchemaViolations(
  schema: OperationJsonSchema,
  value: unknown,
  options?: { readonly rejectUnknownTopLevel?: boolean },
): SchemaViolationSummary | null {
  const record = asRecord(value);
  const resolved = resolveSchemaBranch(schema, record);
  const { effectiveSchema, validationSchema, unionAllowedKeys, branchLabel, branchGuide } = resolved;

  if (!record) {
    return {
      unknownFields: [],
      missingRequired: [],
      fieldIssues: [{ path: "/", field: "", message: "/: invalid type (expected object)" }],
      effectiveSchema,
      ...(branchLabel ? { branchLabel } : {}),
      ...(branchGuide ? { branchGuide } : {}),
      firstField: "",
      firstPath: "/",
    };
  }

  const strictTopLevel =
    effectiveSchema.additionalProperties === false || Boolean(options?.rejectUnknownTopLevel);
  const rawUnknownKeys = strictTopLevel
    ? Object.keys(record).filter((key) => {
        if (unionAllowedKeys.has(key)) return false;
        return effectiveSchema.additionalProperties === false ? true : record[key] !== undefined;
      })
    : [];
  const unknownFields = sanitizeUnknownFieldLabels(rawUnknownKeys);
  const rootUnknownSet = new Set(rawUnknownKeys);

  const missingRequired: SchemaMissingRequired[] = [];
  const rootMissingSet = new Set<string>();
  for (const key of effectiveSchema.required ?? []) {
    if (!Object.hasOwn(record, key) || record[key] === undefined) {
      rootMissingSet.add(key);
      const expected = describePropertyExpectation(effectiveSchema.properties[key]);
      missingRequired.push(expected ? { key, expected } : { key });
    }
  }

  const [branchValid, rawErrors] = Errors(validationSchema, value);
  const [schemaValid] = validationSchema === schema ? [branchValid] : Errors(schema, value);

  if (branchValid && schemaValid && rawUnknownKeys.length === 0 && missingRequired.length === 0) {
    return null;
  }

  const fieldIssues: SchemaFieldIssue[] = [];
  const seenMessages = new Set<string>();
  for (const error of rawErrors) {
    const formatted = formatSingleTypeBoxError(
      validationSchema,
      value,
      error,
      rootMissingSet,
      rootUnknownSet,
    );
    if (formatted && !seenMessages.has(formatted.message)) {
      seenMessages.add(formatted.message);
      fieldIssues.push(formatted);
    }
  }

  // Fallback safeguard if schema failed for an unhandled keyword without any collected issues
  if (unknownFields.length === 0 && missingRequired.length === 0 && fieldIssues.length === 0) {
    fieldIssues.push({ path: "/", field: "", message: "/: invalid arguments for operation schema" });
  }

  const firstSafeUnknown = unknownFields.find((label) => label !== "<redacted>");
  const firstField = fieldIssues[0]?.field || missingRequired[0]?.key || firstSafeUnknown || "";
  const firstPath =
    fieldIssues[0]?.path ||
    (missingRequired[0] ? `/${missingRequired[0].key}` : undefined) ||
    (firstSafeUnknown ? `/${firstSafeUnknown}` : "/");

  return {
    unknownFields,
    missingRequired,
    fieldIssues,
    effectiveSchema,
    ...(branchLabel ? { branchLabel } : {}),
    ...(branchGuide ? { branchGuide } : {}),
    firstField,
    firstPath,
  };
}

function formatValidArgumentsList(
  actionLabel: string,
  schema: OperationJsonSchema,
  options?: { readonly branchLabel?: string; readonly branchGuide?: string },
): string {
  const reqKeys = [...(schema.required ?? [])];
  const reqSet = new Set(reqKeys);
  const optKeys = Object.keys(schema.properties).filter((key) => !reqSet.has(key));
  const header = `Valid arguments for ${actionLabel}${options?.branchLabel ? ` (${options.branchLabel})` : ""}`;
  let body: string;
  if (reqKeys.length === 0 && optKeys.length === 0) {
    body = `${header}: (no additional arguments)`;
  } else if (reqKeys.length > 0 && optKeys.length > 0) {
    body = `${header}: required: ${reqKeys.join(", ")}; optional: ${optKeys.join(", ")}`;
  } else if (reqKeys.length > 0) {
    body = `${header}: required: ${reqKeys.join(", ")}; optional: (none)`;
  } else {
    body = `${header}: required: (none); optional: ${optKeys.join(", ")}`;
  }
  return options?.branchGuide ? `${body}. ${options.branchGuide}` : body;
}

function formatSchemaViolationParts(summary: SchemaViolationSummary): string[] {
  const parts: string[] = [];
  if (summary.unknownFields.length > 0) {
    const rendered =
      summary.unknownFields.length <= MAX_REPORTED_UNKNOWN_FIELDS
        ? summary.unknownFields.join(", ")
        : `${summary.unknownFields.slice(0, MAX_REPORTED_UNKNOWN_FIELDS).join(", ")} (+${summary.unknownFields.length - MAX_REPORTED_UNKNOWN_FIELDS} more)`;
    parts.push(`Unknown argument(s): ${rendered}`);
  }
  if (summary.missingRequired.length > 0) {
    const rendered = summary.missingRequired
      .map((item) => (item.expected ? `${item.key} (${item.expected})` : item.key))
      .join(", ");
    parts.push(`Missing required argument(s): ${rendered}`);
  }
  if (summary.fieldIssues.length > 0) {
    const capped = summary.fieldIssues.slice(0, MAX_REPORTED_FIELD_ISSUES).map((issue) => issue.message);
    const overflow = summary.fieldIssues.length - capped.length;
    parts.push(overflow > 0 ? `${capped.join("; ")} (+${overflow} more error(s))` : capped.join("; "));
  }
  return parts;
}

function joinDiagnosticSentences(parts: readonly (string | null | undefined)[]): string {
  return parts
    .map((part) => (part ? part.trim().replace(/\.+$/, "") : ""))
    .filter(Boolean)
    .join(". ");
}

function schemaViolation(schema: OperationJsonSchema, value: unknown): string | null {
  const summary = analyzeSchemaViolations(schema, value);
  if (!summary) return null;
  return joinDiagnosticSentences(formatSchemaViolationParts(summary));
}

function formatOperationValidationHint(
  invocation: ResolvedOperationInvocation,
  details: { readonly field?: string; readonly path?: string; readonly unknownKeys?: readonly string[] },
): string | null {
  const surface: CreatorToolSurface = invocation.viaQuarantinedLegacySurface ? "legacy" : "unified";
  const fieldPath = details.path || (details.field ? `/${details.field}` : undefined);
  const unknown = details.unknownKeys ?? [];
  switch (invocation.operationId) {
    case "verify.playtest_candidate":
      if (details.field === "roundCheck") return "Send roundCheck as one JSON string. See describe_action.";
      return details.field === "gameplayCheck" ? gameplayEncoding : null;
    case "asset.generate_3d_model":
      return formatGenerate3dModelSchemaHint({
        surface,
        ...(fieldPath ? { fieldPath } : {}),
        mentionsStylePreset: unknown.includes("stylePreset"),
        mentionsAssetProfile: details.field === "assetProfile" || unknown.includes("assetProfile"),
      });
    case "asset.inflate_image_to_3d":
      return formatInflateImageTo3dSchemaHint({
        surface,
        ...(fieldPath ? { fieldPath } : {}),
      }).replace("under assets/models/*.glb", "a runtime .glb under assets/");
    case "asset.process_3d_actor": {
      const payload =
        surface === "unified"
          ? { action: "process_3d_actor", inputPath: "art-source/player-car.glb", role: "vehicle_prop", stylePreset: "pbr" }
          : { inputPath: "art-source/player-car.glb", role: "vehicle_prop", stylePreset: "pbr" };
      return `process_3d_actor${fieldPath ? ` (path: ${fieldPath})` : ""}: accepts stylePreset ("pbr"|"cel-stylized"), role, budgetTier, maxTriangles/maxGameTriangles. Minimal valid call: ${JSON.stringify(payload)}`;
    }
    case "asset.resume_media":
      return formatAudioOrMediaEnumHint({
        operation: "asset.resume_media",
        surface,
        ...(fieldPath ? { fieldPath } : {}),
      });
    case "asset.library_search":
      if (details.field === "kind" || unknown.length > 0) {
        return formatAudioOrMediaEnumHint({
          operation: "asset.library_search",
          surface,
          ...(fieldPath ? { fieldPath } : {}),
        });
      }
      return null;
    case "asset.search_pbr_materials":
    case "asset.fetch_pbr_material":
      return formatPbrMaterialSchemaHint({
        operation: invocation.operationId,
        ...(fieldPath ? { fieldPath } : {}),
      });
    case "audio.procedural":
    case "audio.sfx":
    case "audio.music":
    case "audio.tts":
      return formatAudioOrMediaEnumHint({
        operation: invocation.operationId,
        surface,
        ...(fieldPath ? { fieldPath } : {}),
      });
    default:
      return null;
  }
}

function readActionString(rawArgs: Record<string, unknown>): string {
  return typeof rawArgs.action === "string" ? rawArgs.action.trim() : "";
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function isAbortLikeError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (err && typeof err === "object") {
    const name = (err as { name?: unknown }).name;
    if (name === "AbortError") return true;
    const code = (err as { code?: unknown }).code;
    if (code === "ABORT_ERR") return true;
  }
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /\b(?:aborted|cancelled|canceled)\b/i.test(msg);
}

const GENERATED_MEDIA_BY_CALLBACK: Partial<Record<OperationCallbackRequirement, MediaOperationKind>> = {
  generateImage: "image",
  generateModel3d: "model3d",
  generateSfx: "sfx",
  generateMusic: "music",
  generateTts: "speech",
};

export function audioPresetKind(preset: string): "music" | "sfx" {
  return preset.startsWith("bgm_") ? "music" : "sfx";
}

function blockedMediaKind(
  ctx: OperationAvailabilityContext,
  operation: CanonicalOperationSpec,
  args?: Record<string, unknown>,
): MediaOperationKind | undefined {
  const policy = ctx.mediaPolicy;
  if (mediaBlocked(policy, "downloads") && ["asset.search_pbr_materials", "asset.fetch_pbr_material"].includes(operation.operationId)) return "image";
  const slotId = typeof args?.slotId === "string" ? args.slotId.trim() : undefined;
  if (operation.operationId === "asset.run_blender_asset_job" &&
      (args ? mediaBlocked(policy, "local", { slot: slotId }) :
        effectiveMediaRules(policy).some(r => r.source === "local" && r.effect === "deny" && !r.slot))) return "model3d";
  if ((operation.action === "sfx" || operation.action === "music") && operation.unifiedTool === "pressmake_audio" &&
      audioRoute(ctx, operation.action) === "built-in" && proceduralAudioBlocked(policy, operation.action,
        typeof args?.outputPath === "string" ? args.outputPath.trim() : undefined)) return operation.action;
  if (operation.operationId === "audio.procedural" || operation.operationId === "audio.sfx") {
    // The preset determines which local synthesizer would run. A filename or
    // a different action label cannot turn a music preset into a sound effect.
    const outputPath = typeof args?.outputPath === "string" ? args.outputPath.trim() : undefined;
    if (typeof args?.preset === "string") {
      const kind = audioPresetKind(args.preset.trim());
      if (proceduralAudioBlocked(policy, kind, outputPath)) return kind;
    }
    if (operation.operationId === "audio.procedural" &&
        proceduralAudioBlocked(policy, "sfx", outputPath) && proceduralAudioBlocked(policy, "music", outputPath)) return "sfx";
  }
  if (operation.permission !== "external_media") return;
  const blocked = blockedMediaKinds(policy, ctx.blockedMediaKinds);
  const callback = operation.requiredCallback;
  const kind = callback === "resumeMediaOperation"
    ? MediaOperationKindSchema.safeParse(args?.kind).data
    : callback && GENERATED_MEDIA_BY_CALLBACK[callback];
  if (!kind) return MediaOperationKindSchema.options.every(k => blocked.includes(k)) ? "image" : undefined;
  if (blocked.includes(kind)) return kind;
  if (args) {
    const provider = typeof args.providerId === "string" ? args.providerId : undefined;
    const path = typeof args.outputPath === "string" ? args.outputPath : undefined;
    // A conflicting output name must never override a blocked manifest slot (or vice versa).
    if (mediaBlocked(policy, kind, { provider, slot: path ?? slotId }) ||
        (slotId && mediaBlocked(policy, kind, { provider, slot: slotId }))) return kind;
  }
  return;
}

function hasRequiredCallback(
  ctx: OperationAvailabilityContext,
  req?: OperationCallbackRequirement,
): boolean {
  if (!req) return true;
  if (req === "godot.exportWeb") {
    return Boolean(ctx.callbacks?.godot?.exportWeb);
  }
  return Boolean(ctx.callbacks?.[req]);
}

function isEngineAllowed(
  ctx: Pick<OperationAvailabilityContext, "engineId" | "callbacks">,
  constraint: CanonicalOperationSpec["engineConstraint"],
): boolean {
  if (constraint === "all") return true;
  if (constraint === "three-3d") {
    return ctx.engineId === "three-3d";
  }
  if (ctx.engineId !== undefined) {
    return ctx.engineId === "godot-4";
  }
  return Boolean(ctx.callbacks?.godot);
}

// ============================================================================
// Shared Authoritative JSON Schema Building Blocks (Single Source of Truth)
// ============================================================================

export const BLENDER_CAPABILITIES_UNIFIED_DOC =
  "`blender_capabilities` (probe controlled Blender and glTF, verificationStatus and allowed modes. Wait for os-sandbox-verified before sandboxed-script)";

export const RUN_BLENDER_ASSET_JOB_UNIFIED_DOC =
  "`run_blender_asset_job` (choose a supported `parametric-library` recipe for the intended geometry. Use `sandboxed-script` only after OS sandbox verification)";

export const BLENDER_CAPABILITIES_INPUT_PROPERTIES: Readonly<Record<string, Record<string, unknown>>> =
  Object.freeze({
    verifySandbox: {
      type: "boolean",
      description:
        "blender_capabilities: optional flag requesting active OS sandbox verification probe.",
    },
  });

const RECIPE_FIELDS: Record<typeof BlenderLibraryRecipeIdSchema.options[number], readonly string[]> = {
  "architectural-facade-block": ["stories", "bays", "width", "depth", "storyHeight", "groundHeight"],
  "hero-character-rigged": ["heightMeters"],
  "street-prop-hero": ["variant", "spanMeters", "heightMeters"],
  "terrain-cliff-setpiece": ["width", "depth", "cliffHeight", "strataCount", "hasWaterfall", "hasRiverbank"],
  "hero-sports-car-lod0": ["subsurfLevels", "wheelSegments", "paintColor"],
};

export const RUN_BLENDER_ASSET_JOB_INPUT_PROPERTIES: Readonly<Record<string, Record<string, unknown>>> =
  Object.freeze({
    jobId: {
      type: "string",
      minLength: 1,
      maxLength: 120,
      description: "run_blender_asset_job: optional deterministic job ID (auto-generated if omitted).",
    },
    slotId: {
      type: "string",
      minLength: 1,
      maxLength: 120,
      description: "run_blender_asset_job: target asset slot ID (direct writes default to assets/blender/<slotId>/).",
    },
    mode: {
      type: "string",
      enum: [...BlenderJobModeSchema.options],
      description:
        'run_blender_asset_job: controlled Blender job mode ("parametric-library" in library-only/os-sandbox-verified, or "sandboxed-script" strictly in os-sandbox-verified).',
    },
    originMode: {
      type: "string",
      enum: [...AssetOriginModeSchema.options],
      description:
        'run_blender_asset_job: provenance mode ("strict-original" | "platform-licensed"; auto-locked to "strict-original" in strict zero-external-asset projects).',
    },
    seed: {
      type: "integer",
      description: "run_blender_asset_job: deterministic integer seed for reproducible geometry.",
    },
    recipeId: {
      type: "string",
      enum: [...BlenderLibraryRecipeIdSchema.options],
      description:
        "run_blender_asset_job: required for parametric-library. Select a supported recipe by geometry, scale and articulation.",
    },
    recipeParams: {
      type: "object",
      description: "Parametric fields depend on recipeId. Facade uses stories (2–12), bays (2–8), width, depth, storyHeight, groundHeight. Terrain uses width, depth, cliffHeight, strataCount (3–10), hasWaterfall, hasRiverbank. Rig uses heightMeters (1.2–2.4). Street prop uses variant (street-lamp, vending-machine or traffic-gantry), spanMeters and heightMeters for gantries. Articulated body uses subsurfLevels, wheelSegments, paintColor [r,g,b]. Scripts receive their own parameter bag.",
    },
    scriptPath: { type: "string", minLength: 1, description: "Workspace-relative .py source instead of scriptSource." },
    inputs: { type: "object", additionalProperties: { type: "string" },
      description: "Map logical PM_INPUTS names to workspace-relative files." },
    params: { type: "object", description: "Overrides for recipeParams. Inspect adoptedParams and ignoredParams." },
    scriptSource: {
      type: "string",
      minLength: 1,
      description:
        'run_blender_asset_job: sandboxed Blender script source (only permitted when sandboxMode === "os-sandbox-verified"; hashed to scriptSourceSha256 if omitted).',
    },
    scriptSourceSha256: {
      type: "string",
      minLength: 64,
      maxLength: 64,
      description:
        'run_blender_asset_job: SHA-256 hex digest of scriptSource (auto-derived for mode="sandboxed-script").',
    },
    inputAssetHashes: {
      type: "object",
      additionalProperties: { type: "string" },
      description: "run_blender_asset_job: optional SHA-256 hex digests keyed by the logical names in inputs (e.g. inputs.data and inputAssetHashes.data).",
    },
    lodTargets: {
      type: "object",
      description:
        `run_blender_asset_job: triangle limits must be non-increasing. Omitted lod1MaxTris and lod2MaxTris default to ${DEFAULT_BLENDER_LOD1_MAX_TRIS} and ${DEFAULT_BLENDER_LOD2_MAX_TRIS}, each capped by the preceding level.`,
      additionalProperties: false,
      properties: {
        lod0MaxTris: { type: "integer", minimum: 1, maximum: 200_000 },
        lod1MaxTris: { type: "integer", minimum: 1, maximum: 200_000 },
        lod2MaxTris: { type: "integer", minimum: 1, maximum: 200_000 },
        preserveArticulatedNodes: { type: "boolean" },
      },
    },
    preserveNodes: {
      type: "array",
      maxItems: 256,
      items: { type: "string", minLength: 1, maxLength: 200 },
      description: "run_blender_asset_job: optional articulated node names to preserve (e.g. Wheel_FL/FR/RL/RR).",
    },
    wallClockLimitSec: {
      type: "integer",
      minimum: 30,
      maximum: MAX_BLENDER_WALL_CLOCK_SEC,
      description: `run_blender_asset_job: wall-clock budget in seconds (30-${MAX_BLENDER_WALL_CLOCK_SEC}, default ${DEFAULT_BLENDER_WALL_CLOCK_SEC}). An earlier outer deadline still applies.`,
    },
    maxOutputBytes: {
      type: "integer",
      minimum: 1,
      maximum: MAX_BLENDER_OUTPUT_BYTES,
      description: `run_blender_asset_job: maximum output artifact bytes (default ${DEFAULT_BLENDER_MAX_OUTPUT_BYTES}).`,
    },
    offlineOnly: {
      type: "boolean",
      description: "run_blender_asset_job: enforce offline-only execution (default true).",
    },
    outputDir: {
      type: "string",
      minLength: 1,
      maxLength: 256,
      description:
        "run_blender_asset_job: omit for staged jobs. The host assigns and returns outputDir and ignores this field. Direct writes only accept directories under assets/.",
    },
  });

export const COMPILE_ENVIRONMENT_ASSET_UNIFIED_DOC =
  "`compile_environment_asset` (offline street-block/road-corridor/terrain-chunk/signage-kit/landmark-prop/foliage-cluster with embedded PBR, LODs, XZ footprints and clearance)";

export const COMPILE_ENVIRONMENT_ASSET_INPUT_PROPERTIES: Readonly<Record<string, Record<string, unknown>>> =
  Object.freeze({
    orderId: {
      type: "string",
      minLength: 1,
      maxLength: 120,
      description: "compile_environment_asset: optional deterministic order ID (defaults to derived slot order ID).",
    },
    slotId: {
      type: "string",
      minLength: 1,
      maxLength: 120,
      description: "compile_environment_asset: target environment slot ID (direct writes default to assets/env/<slotId>/).",
    },
    archetype: {
      type: "string",
      enum: [...EnvironmentArchetypeSchema.options],
      description:
        "compile_environment_asset: environment archetype (street-block | road-corridor | terrain-chunk | landmark-prop | signage-kit | foliage-cluster).",
    },
    originMode: {
      type: "string",
      enum: [...AssetOriginModeSchema.options],
      description:
        'compile_environment_asset: provenance mode ("strict-original" | "platform-licensed"; automatically locked to "strict-original" in strict zero-external-asset projects).',
    },
    track: {
      type: "string",
      enum: ["zero-blender"],
      description: 'compile_environment_asset: production track (defaults to "zero-blender").',
    },
    seed: {
      type: "integer",
      description: "compile_environment_asset: deterministic integer seed for reproducible geometry & PBR maps.",
    },
    dimensionsMeters: {
      type: "object",
      description: "compile_environment_asset: target real-world dimensions in meters { width, height, depth }.",
      properties: {
        width: { type: "number", exclusiveMinimum: 0, maximum: 10_000 },
        height: { type: "number", exclusiveMinimum: 0, maximum: 10_000 },
        depth: { type: "number", exclusiveMinimum: 0, maximum: 10_000 },
      },
      required: ["width", "height", "depth"],
    },
    styleIntent: {
      type: "string",
      minLength: 1,
      maxLength: 500,
      description:
        "compile_environment_asset: architectural/biome style intent driving realistic PBR palette, wetness, and nocturnal lighting.",
    },
    materialHints: {
      type: "array",
      maxItems: 24,
      items: { type: "string", minLength: 1, maxLength: 120 },
      description: "compile_environment_asset: optional material cue keywords (e.g. wet-asphalt, concrete, basalt).",
    },
    lodBudget: {
      type: "object",
      description:
        "compile_environment_asset: optional LOD triangle & texture resolution caps ({ near0to30mMaxTris, mid30to120mMaxTris, far120mPlusMaxTris, nearTextureSize, midTextureSize, farTextureSize }).",
      properties: {
        near0to30mMaxTris: { type: "integer", minimum: 1, maximum: 2_000_000 },
        mid30to120mMaxTris: { type: "integer", minimum: 1, maximum: 1_000_000 },
        far120mPlusMaxTris: { type: "integer", minimum: 1, maximum: 500_000 },
        nearTextureSize: { type: "integer", minimum: 64, maximum: 4096 },
        midTextureSize: { type: "integer", minimum: 64, maximum: 4096 },
        farTextureSize: { type: "integer", minimum: 64, maximum: 4096 },
      },
    },
    colliderKind: {
      type: "string",
      enum: [...EnvironmentSlotColliderKindSchema.options],
      description:
        'compile_environment_asset: optional collider kind override ("none"|"box"|"heightfield"|"spline-ribbon"|"trimesh").',
    },
    variantCount: {
      type: "integer",
      minimum: 1,
      maximum: 16,
      description:
        "compile_environment_asset: number of structural building/tree variants (street-block defaults to >=3 distinct prototypes).",
    },
    strictZeroExternalAssets: {
      type: "boolean",
      description:
        "compile_environment_asset: enforce 100% offline procedural geometry + embedded PBR textures with zero external assets.",
    },
    streetLayout: {
      type: "object",
      description:
        "compile_environment_asset: optional street/road dimensions ({ roadWidthMeters, sidewalkWidthMeters, buildingStoriesMin, buildingStoriesMax, storefrontDepthMeters }).",
      properties: {
        roadWidthMeters: { type: "number", exclusiveMinimum: 0, maximum: 200 },
        sidewalkWidthMeters: { type: "number", minimum: 0, maximum: 50 },
        buildingStoriesMin: { type: "integer", minimum: 1, maximum: 120 },
        buildingStoriesMax: { type: "integer", minimum: 1, maximum: 120 },
        storefrontDepthMeters: { type: "number", exclusiveMinimum: 0, maximum: 100 },
      },
    },
    terrainLayout: {
      type: "object",
      description:
        "compile_environment_asset: optional terrain parameters ({ nearGridSpacingMeters, farGridSpacingMeters, cliffHeightMeters, hasWaterfall, hasRiverbank }).",
      properties: {
        nearGridSpacingMeters: { type: "number", exclusiveMinimum: 0, maximum: 100 },
        farGridSpacingMeters: { type: "number", exclusiveMinimum: 0, maximum: 500 },
        cliffHeightMeters: { type: "number", minimum: 0, maximum: 2000 },
        hasWaterfall: { type: "boolean" },
        hasRiverbank: { type: "boolean" },
      },
    },
    outputDir: {
      type: "string",
      minLength: 1,
      maxLength: 256,
      description:
        "compile_environment_asset: omit for staged jobs. The host assigns and returns outputDir and ignores this field. Direct writes only accept directories under assets/.",
    },
    lodTiers: {
      type: "array",
      minItems: 1,
      maxItems: 3,
      items: { type: "string", enum: [...EnvironmentLodTierSchema.options] },
      description:
        'compile_environment_asset: optional subset of LOD tiers to compile (defaults to ["near-0-30m", "mid-30-120m", "far-120m-plus"]).',
    },
  });

const mediaOperationProperty: Record<string, unknown> = {
  type: "string",
  description: "Stable operation ID from a previous response. Reuse it for the same request after a verified rejection.",
};

const mediaWaitSecondsProperty: Record<string, unknown> = {
  type: "number",
  minimum: 0,
  maximum: 90,
  description: "Optional wait window in seconds (0..90). 0 queues/peeks without blocking.",
};

const assetProfileProperty: Record<string, unknown> = {
  type: "string",
  enum: [...GLB_RUNTIME_PROFILES],
  description: "Intended runtime capability: static visual, skinned humanoid, or vehicle with 2/4/6/8 independent wheels.",
};

function budgetSummary(tier: keyof typeof ACTOR_ROLE_BUDGETS): string {
  const budget = ACTOR_ROLE_BUDGETS[tier];
  return `${budget.maxTriangles.toLocaleString("en-US")} tris / ${budget.maxTextureDimension}px / ${budget.maxBytes / (1024 * 1024)} MiB`;
}

const modelTierProperties = {
  assetTier: {
    type: "string",
    enum: [...MODEL3D_ASSET_TIERS],
    description: `Fidelity by intended use. Hero subjects use ${budgetSummary("hero")}. Standard limits depend on role (see budgetTier).`,
  },
  budgetTier: {
    type: "string",
    enum: [...ACTOR_BUDGET_TIERS],
    description: "Runtime limits by usage and role. " + ACTOR_BUDGET_TIERS.map(tier => `${tier} = ${budgetSummary(tier)}`).join(", "),
  },
};

const maxTextureDimensionProperty = { type: "integer", minimum: 256, maximum: 4096 };

const mediaOutcomeProperty = {
  type: "string",
  enum: ["completed", "pending", "failed", "unknown_outcome", "destination_modified_conflict",
    "game_asset_budget_rejected", "game_asset_role_rejected"],
};

const playSessionActionItemsSchema: Record<string, unknown> = {
  type: "object", additionalProperties: false,
  properties: {
    type: { type: "string", enum: ["click", "tap", "key", "chord", "drag", "wait", "viewport", "debug"] },
    actionId: { type: "string", maxLength: 96, description: "Optional design actionProbes id on timed controls. Diagnostic label only." },
    selector: { type: "string" },
    label: { type: "string" },
    x: { type: "number", minimum: 0, maximum: 1 },
    y: { type: "number", minimum: 0, maximum: 1 },
    button: { type: "string", enum: ["left", "right", "middle"] },
    doubleClick: { type: "boolean" },
    code: { type: "string", description: "KeyboardEvent.code e.g. ArrowRight, Space, KeyW" },
    codes: {
      type: "array", minItems: 1, maxItems: 4, items: { type: "string" },
      description: "chord: distinct physical key codes and/or desktop MouseLeft, MouseMiddle, MouseRight. Supply at for mouse. Modifiers first on ties. Default holdMs 120.",
    },
    at: {
      type: "object", required: ["x", "y"], additionalProperties: false,
      properties: { x: { type: "number", minimum: 0, maximum: 1 }, y: { type: "number", minimum: 0, maximum: 1 } },
      description: "Normalized mouse chord position. Example: codes [MouseRight,MouseLeft], at {x:0.5,y:0.5}, downMs [0,200], upMs [750,600], holdMs 750. Compare held samples before/during/after overlap and release, inspect trusted events and gameplay metrics.",
    },
    downMs: { type: "array", items: { type: "integer", minimum: 0, maximum: 4000 },
      description: "Press times per chord code from start, e.g. [0,80]. Default all 0." },
    upMs: { type: "array", items: { type: "integer", minimum: 0, maximum: 4000 },
      description: "Release times per chord code from start. Latest (default all) at holdMs." },
    holdMs: { type: "number", minimum: 0, maximum: 4000 },
    durationMs: { type: "integer", minimum: 0, maximum: 4000, description: "Drag travel time before holdMs." },
    samples: {
      type: "array",
      description: "Diagnostic key/chord/tap/drag snapshots in actionResults. Use tap with x,y for a timed touch or primary pointer. Request before, held, release and after to inspect delayed animation. Per act up to 25 samples, 4 images plus final. Offset from start for held, from release for after, zero for before/release.",
      items: { type: "object", required: ["phase"], additionalProperties: false, properties: {
        phase: { type: "string", enum: ["before", "held", "release", "after"] },
        offsetMs: { type: "integer", minimum: 0, maximum: 5000 },
        screenshot: { type: "boolean", default: true },
      } },
    },
    fromX: { type: "number", minimum: 0, maximum: 1 },
    fromY: { type: "number", minimum: 0, maximum: 1 },
    toX: { type: "number", minimum: 0, maximum: 1 },
    toY: { type: "number", minimum: 0, maximum: 1 },
    steps: { type: "integer", minimum: 1, maximum: 60 },
    ms: { type: "number", minimum: 0, maximum: 5000 },
    viewport: { type: "string", enum: ["desktop", "mobile", "mobile-landscape"] },
    command: { type: "string", enum: ["reset", "setSeed", "step", "warp"] },
    seed: { type: "number" },
    ticks: { type: "integer", minimum: 1, maximum: 1000 },
    input: { type: "object", additionalProperties: true },
    target: { anyOf: [{ type: "string" }, { type: "object" }], description: "Optional target ID or scene for debug.warp" },
    level: { anyOf: [{ type: "string" }, { type: "number" }], description: "Optional level identifier for debug.warp" },
    phase: { type: "string", description: "Optional target phase for debug.warp" },
    args: {},
  },
  required: ["type"],
};

const screenshotProperties = {
  screenshotMode: { type: "string", enum: ["compact", "original"], description: "Default original. Compact requests a 640px long-edge PNG preview. A crop always uses original pixels." },
  crop: {
    type: "object", additionalProperties: false, required: ["x", "y", "width", "height"],
    description: "Native-pixel PNG region. Origin is the upper left of the full frame.",
    properties: {
      x: { type: "integer", minimum: 0 }, y: { type: "integer", minimum: 0 },
      width: { type: "integer", minimum: 1 }, height: { type: "integer", minimum: 1 },
    },
  },
};

const playSessionSharedProps: Record<string, Record<string, unknown>> = {
  includeScreenshot: {
    type: "boolean", default: true,
    description: "Set false for a text-only open, act or inspect reply. Omit crop and screenshotMode. Capture requires images.",
  },
  sessionId: { type: "string", description: "play_session: session ID returned by open." },
  viewport: { type: "string", enum: ["desktop", "mobile", "mobile-landscape"], description: "play_session (open): desktop 1280×720, mobile 390×844 or mobile-landscape 844×390." },
  seed: { type: "number", description: "Optional deterministic seed for open." },
  sceneId: { type: "string", description: "Optional scene ID for open." },
  actions: {
    type: "array",
    minItems: 1,
    maxItems: 25,
    description: "play_session (act): sequential steps. For simultaneous desktop controls use chord with codes, downMs/upMs and normalized at for mouse buttons.",
    items: playSessionActionItemsSchema,
  },
  replayOnRefresh: { type: "boolean", description: "During refinement, replay previous successful inputs after rebuilding an edited session. Use the returned new sessionId." },
  ...screenshotProperties,
  burstCount: { type: "integer", minimum: 1, maximum: 4 },
  intervalMs: { type: "integer", minimum: 100, maximum: 1500 },
};

const LIBRARY_SEARCH_MAX_LIMIT = 50;

function formatSchemaNumericRange(schema: Record<string, unknown>): string | undefined {
  const min = typeof schema.minimum === "number" ? schema.minimum : undefined;
  const max = typeof schema.maximum === "number" ? schema.maximum : undefined;
  if (min !== undefined && max !== undefined) return `${min}–${max}`;
  if (min !== undefined) return `>= ${min}`;
  if (max !== undefined) return `<= ${max}`;
  return undefined;
}

function descriptionMentionsBounds(description: string, schema: Record<string, unknown>): boolean {
  const min = typeof schema.minimum === "number" ? String(schema.minimum) : undefined;
  const max = typeof schema.maximum === "number" ? String(schema.maximum) : undefined;
  if (min !== undefined && !description.includes(min)) return false;
  if (max !== undefined && !description.includes(max)) return false;
  return true;
}

function hasExplicitActionPrefix(description: string, action: string): boolean {
  const idx = description.indexOf(":");
  if (idx <= 0 || idx > 80) return false;
  const prefix = description.slice(0, idx);
  return prefix.includes(action);
}

function mergeUnifiedPropertySchemas(
  entries: readonly { readonly action: string; readonly schema: Record<string, unknown> }[],
): Record<string, unknown> {
  if (entries.length === 1) {
    return structuredClone(entries[0]!.schema);
  }

  const schemas = entries.map((e) => e.schema);
  const rawTypes = schemas.map((s) => (typeof s.type === "string" ? s.type : undefined));
  const uniqueTypes = Array.from(new Set(rawTypes));
  const allNumeric =
    uniqueTypes.length > 0 && uniqueTypes.every((t) => t === "integer" || t === "number");
  const uniformType =
    uniqueTypes.length === 1 && uniqueTypes[0] !== undefined
      ? uniqueTypes[0]
      : allNumeric
        ? "number"
        : undefined;

  // Build concise, non-lossy description combining differing per-action docs and constraints.
  const boundsDiffer =
    new Set(
      schemas.map(
        (s) =>
          `${String(s.minimum ?? "")}|${String(s.maximum ?? "")}|${String(s.minLength ?? "")}|${String(s.maxLength ?? "")}`,
      ),
    ).size > 1;
  const enumsDiffer =
    new Set(schemas.map((s) => (Array.isArray(s.enum) ? JSON.stringify(s.enum) : ""))).size > 1;

  const groupedNotes = new Map<string, { actions: string[]; alreadyPrefixed: boolean }>();
  for (const { action, schema } of entries) {
    const rawDesc = typeof schema.description === "string" ? schema.description.trim() : "";
    const rangeNote = boundsDiffer ? formatSchemaNumericRange(schema) : undefined;
    const needsRange = Boolean(rangeNote && (!rawDesc || !descriptionMentionsBounds(rawDesc, schema)));
    let note = rawDesc;
    if (needsRange && rangeNote) {
      note = note ? `${note} (${rangeNote})` : `range ${rangeNote}`;
    }
    if (!note && enumsDiffer && Array.isArray(schema.enum)) {
      note = `allowed: ${(schema.enum as unknown[]).map(String).join("|")}`;
    }
    if (!note) continue;
    const existingGroup = groupedNotes.get(note);
    if (existingGroup) {
      if (!existingGroup.actions.includes(action)) existingGroup.actions.push(action);
    } else {
      groupedNotes.set(note, {
        actions: [action],
        alreadyPrefixed: hasExplicitActionPrefix(note, action),
      });
    }
  }

  let mergedDescription: string | undefined;
  if (groupedNotes.size === 1) {
    const firstEntry = groupedNotes.entries().next();
    if (!firstEntry.done) mergedDescription = firstEntry.value[0];
  } else if (groupedNotes.size > 1) {
    const parts: string[] = [];
    for (const [note, group] of groupedNotes.entries()) {
      if (group.alreadyPrefixed && group.actions.length === 1) {
        parts.push(note);
      } else if (group.alreadyPrefixed && group.actions.every((a) => hasExplicitActionPrefix(note, a))) {
        parts.push(note);
      } else {
        parts.push(`${group.actions.join(" / ")}: ${note}`);
      }
    }
    mergedDescription = parts.join(" | ");
  }

  if (!uniformType) {
    const variants: Record<string, unknown>[] = [];
    const seen = new Set<string>();
    for (const schema of schemas) {
      const cloned = structuredClone(schema);
      const key = JSON.stringify(cloned);
      if (!seen.has(key)) {
        seen.add(key);
        variants.push(cloned);
      }
    }
    return {
      anyOf: variants,
      ...(mergedDescription ? { description: mergedDescription } : {}),
    };
  }

  const merged: Record<string, unknown> = { type: uniformType };

  // Union enum only when EVERY participating action defines an enum; otherwise leave unconstrained at top level.
  if (schemas.every((s) => Array.isArray(s.enum))) {
    merged.enum = Array.from(new Set(schemas.flatMap((s) => s.enum as unknown[])));
  }

  // Only propagate numeric/length/item bounds to the top-level merged schema when EVERY participating action
  // defines that bound, using the widest envelope (min of mins, max of maxes) so no action is falsely rejected.
  const propagateMin = (key: "minimum" | "minLength" | "minItems") => {
    if (schemas.every((s) => typeof s[key] === "number")) {
      merged[key] = Math.min(...schemas.map((s) => s[key] as number));
    }
  };
  const propagateMax = (key: "maximum" | "maxLength" | "maxItems") => {
    if (schemas.every((s) => typeof s[key] === "number")) {
      merged[key] = Math.max(...schemas.map((s) => s[key] as number));
    }
  };
  propagateMin("minimum");
  propagateMax("maximum");
  propagateMin("minLength");
  propagateMax("maxLength");
  propagateMin("minItems");
  propagateMax("maxItems");

  if (uniformType === "array") {
    const firstWithItems = schemas.find((s) => s.items !== undefined);
    if (firstWithItems) merged.items = structuredClone(firstWithItems.items);
    if (schemas.every((s) => s.uniqueItems === true)) merged.uniqueItems = true;
  } else if (uniformType === "object") {
    const firstWithProps = schemas.find((s) => s.properties !== undefined);
    if (firstWithProps) merged.properties = structuredClone(firstWithProps.properties);
    if (schemas.some((s) => s.additionalProperties === true)) {
      merged.additionalProperties = true;
    } else if (schemas.every((s) => s.additionalProperties !== undefined)) {
      merged.additionalProperties = structuredClone(schemas[0]!.additionalProperties);
    }
  }

  if (mergedDescription) {
    merged.description = mergedDescription;
  }
  return merged;
}

// Keep common flat arguments visible. All other action fields remain legal at the
// same level, including on clients replaying calls from a previous session.
const QUICK_FIELDS: Partial<Record<QuarantinedUnifiedToolTarget, ReadonlySet<string>>> = {
  pressmake_asset: new Set(["query", "kind", "limit", "assetId", "targetPath", "path", "inputPath", "outputPath",
    "prompt", "operationId", "mode", "slotId", "maxTriangles"]),
  pressmake_audio: new Set(["preset", "text", "prompt", "outputPath", "durationSec", "operationId"]),
};

function audioRoute(ctx: OperationAvailabilityContext, action: string) {
  if (action !== "music" && action !== "sfx") return;
  const providers = ctx.audioProviders ?? ctx.callbacks?.audioProviders;
  if (!providers) return "host callback, provider unconfirmed";
  const provider = providers[action];
  if (!provider || provider.intentState === "unavailable") return "unavailable";
  if (provider.intentState === "built-in" || provider.protocol === "procedural-wav" ||
      provider.providerId === "pressmake-procedural") return "built-in";
  return provider.intentState === "usable" ? "external" : "host callback, provider unconfirmed";
}

function actionIndex(tool: QuarantinedUnifiedToolTarget, ops: CanonicalOperationSpec[], ctx: OperationAvailabilityContext) {
  const signatures = ops.map(op => {
    const route = tool === "pressmake_audio" ? audioRoute(ctx, op.action!) : undefined;
    const access = route ?? (op.permission === "external_media" ? "media" : op.readOnly ? "read" : undefined);
    const fields = (op.inputSchema.required ?? []).filter(k => k !== "outputPath" || tool !== "pressmake_audio");
    return op.action + "(" + fields.join(",") + ")" + (access ? " [" + access + "]" : "");
  });
  const example = JSON.stringify({ action: "describe_action", tool, targetAction: "<action>" });
  return [
    tool === "pressmake_audio" ? "Audio. Always pass outputPath. Respect the selected provider."
      : ctx.mode === "plan" ? "Read-only asset inspection."
      : ops.some(op => op.action === "run_blender_asset_job") ? "Probe blender_capabilities before Blender jobs." : "Asset actions.",
    `Base requirements shown. For all options and conditional fields call pressmake_context with ${example}.`,
    "Pass fields beside action. Media may require authorization.",
    signatures.join(" "),
  ].join(" ");
}

const UNIFIED_TOOL_ORDER: readonly QuarantinedUnifiedToolTarget[] = [
  "pressmake_context",
  "pressmake_asset",
  "pressmake_audio",
  "pressmake_tuning",
  "pressmake_verify",
  "pressmake_plan",
  "pressmake_godot",
];

/**
 * Authoritative canonical operation registry (ADR-006).
 * Every host capability is registered ONCE with its inputSchema, resultSchema, permission
 * boundary, impactScope, idempotency, long-running classification, and optional executor;
 * all transports (Unified Tools, MCP, Pi/BYOK, Codex, ACP, and Quarantined Legacy Surface)
 * project directly from this single registry.
 */
export class OperationRegistry {
  private readonly byId = new Map<string, CanonicalOperationSpec>();
  private readonly byUnifiedKey = new Map<string, CanonicalOperationSpec>();
  private readonly byDirectName = new Map<string, CanonicalOperationSpec>();
  private readonly byLegacyAlias = new Map<string, CanonicalOperationSpec>();
  private readonly byUnifiedTool = new Map<QuarantinedUnifiedToolTarget, CanonicalOperationSpec[]>();
  private sealed = false;

  seal(): this {
    this.sealed = true;
    return this;
  }

  private static unifiedLookupKey(tool: string, action?: string): string {
    return `${tool}::${action ?? ""}`;
  }

  register(rawSpec: CanonicalOperationSpecInput): void {
    if (this.sealed) throw new Error("The host OperationRegistry is sealed");
    const operationId = rawSpec.operationId.trim();
    if (!operationId) {
      throw new Error("Canonical operationId must be non-empty");
    }
    if (this.byId.has(operationId)) {
      throw new Error(`Duplicate canonical operationId "${operationId}"`);
    }
    assertNoNewLegacyDualWrite(operationId, rawSpec.legacyAlias);
    const legacyAlias = getQuarantinedAliasForOperation(operationId, rawSpec.unifiedTool, rawSpec.action);

    const lookupKey = OperationRegistry.unifiedLookupKey(rawSpec.unifiedTool, rawSpec.action);
    if (this.byUnifiedKey.has(lookupKey)) {
      throw new Error(
        `Duplicate unified tool binding (${rawSpec.unifiedTool}, action="${rawSpec.action ?? ""}") for operation "${operationId}"`,
      );
    }

    const inputSchema = deepFreeze(structuredClone(rawSpec.inputSchema ?? DEFAULT_EMPTY_INPUT_SCHEMA));
    const resultSchema = deepFreeze(structuredClone(rawSpec.resultSchema ?? DEFAULT_RESULT_SCHEMA));
    let legacyInputSchema: OperationJsonSchema | undefined;
    if (operationId === "verify.play_session") {
      const { sessionAction, ...properties } = inputSchema.properties;
      if (!sessionAction) throw new Error("Play session input schema must declare sessionAction");
      legacyInputSchema = deepFreeze({
        ...inputSchema,
        properties: { action: sessionAction, ...properties },
        required: inputSchema.required?.map((key) => key === "sessionAction" ? "action" : key) ?? [],
      });
    }

    const frozen: CanonicalOperationSpec = Object.freeze({
      ...rawSpec,
      operationId,
      ...(legacyAlias ? { legacyAlias } : {}),
      allowedInModes: Object.freeze([...rawSpec.allowedInModes]),
      inputSchema,
      ...(legacyInputSchema ? { legacyInputSchema } : {}),
      resultSchema,
    });

    if (frozen.directInvocationName) {
      if (this.byDirectName.has(frozen.directInvocationName) || isQuarantinedLegacyToolName(frozen.directInvocationName) ||
          UNIFIED_TOOL_SET.has(frozen.directInvocationName)) throw new Error("Duplicate direct operation name");
      this.byDirectName.set(frozen.directInvocationName, frozen);
    }
    this.byId.set(operationId, frozen);
    this.byUnifiedKey.set(lookupKey, frozen);
    if (frozen.legacyAlias) {
      this.byLegacyAlias.set(frozen.legacyAlias, frozen);
    }
    const list = this.byUnifiedTool.get(frozen.unifiedTool) ?? [];
    list.push(frozen);
    this.byUnifiedTool.set(frozen.unifiedTool, list);
  }

  get(operationId: string): CanonicalOperationSpec | undefined {
    return this.byId.get(operationId);
  }

  listAll(): readonly CanonicalOperationSpec[] {
    return [...this.byId.values()];
  }

  listByUnifiedTool(toolName: QuarantinedUnifiedToolTarget): readonly CanonicalOperationSpec[] {
    return [...(this.byUnifiedTool.get(toolName) ?? [])];
  }

  listAvailable(ctx: OperationAvailabilityContext): readonly CanonicalOperationSpec[] {
    if (ctx.mode === "text") return [];
    const available = this.listAll().filter(
      (op) =>
        op.allowedInModes.includes(ctx.mode as "execute" | "plan") &&
        isEngineAllowed(ctx, op.engineConstraint) &&
        hasRequiredCallback(ctx, op.requiredCallback) &&
        !blockedMediaKind(ctx, op),
    );
    const blocked = blockedMediaKinds(ctx.mediaPolicy, ctx.blockedMediaKinds);
    const music = !proceduralAudioBlocked(ctx.mediaPolicy, "music");
    const sfx = !proceduralAudioBlocked(ctx.mediaPolicy, "sfx");
    if (!blocked.length && music && sfx) return available;
    return available.map(op => {
      if ((!music || !sfx) && (op.operationId === "audio.procedural" || op.operationId === "audio.sfx")) {
        const permitted = AUDIO_PRESETS.filter(p => audioPresetKind(p) === "music" ? music : sfx);
        const { preset, ...fields } = op.inputSchema.properties;
        const properties = permitted.length ? { ...fields, preset: {
          ...preset, enum: permitted, description: "Permitted audio presets for this session.",
        } } : fields;
        const description = op.operationId === "audio.procedural"
          ? "Synthesize a local WAV using an allowed " + (music ? "music" : "sound effect") + " preset."
          : op.description;
        return { ...op, description, unifiedActionDoc: description, legacyDescription: description,
          inputSchema: { ...op.inputSchema, properties } };
      }
      if (op.requiredCallback === "resumeMediaOperation" && blocked.length) {
        const kinds = MediaOperationKindSchema.options.filter(k => !blocked.includes(k));
        const kind = { type: "string", enum: kinds, description: "Permitted media operation kind." };
        return { ...op, inputSchema: { ...op.inputSchema, properties: { ...op.inputSchema.properties, kind } } };
      }
      if (op.requiredCallback === "generateModel3d" && blocked.includes("image")) {
        const doc = "generate_3d_model uses text or an authorized local reference only. No automatic images.";
        return { ...op, unifiedActionDoc: doc, legacyDescription: doc, description: doc,
          inputSchema: { ...op.inputSchema, properties: { ...op.inputSchema.properties,
            referencePath: { type: "string", description: "Authorized local reference." },
            skipReferenceImage: { type: "boolean", description: "Always true under current media policy." } } } };
      }
      return op;
    });
  }

  /** Resolve against the live, policy-filtered projection. Never consult hidden aliases or dispatch the target. */
  describeAction(ctx: OperationAvailabilityContext, tool: string, action: string) {
    const op = this.listAvailable(ctx).find(o => o.unifiedTool === tool && (o.action ?? "update") === action);
    if (!op) return;
    const route = tool === "pressmake_audio" ? audioRoute(ctx, action) : undefined;
    return {
      tool, action, readOnly: op.readOnly, permission: op.permission,
      ...(route ? { route } : {}),
      description: op.unifiedActionDoc ?? op.description,
      ...(op.operationId === "verify.playtest_candidate" && ctx.engineId !== "godot-4" ? playtestHelp() : {
        usage: op.action ? "Pass these fields alongside action at the top level." : "Pass these fields directly without action.",
        ...(op.operationId === "tuning.update" ? tuningHelp(ctx.engineId) : undefined),
      }),
      parameters: structuredClone(op.inputSchema),
    };
  }

  /**
   * Projects unified tool specs (`pressmake_context`, `pressmake_asset`, `pressmake_audio`,
   * `pressmake_tuning`, `pressmake_verify`, `pressmake_plan`, `pressmake_godot`) directly
   * from registered canonical operation `inputSchema`s — zero duplicated transport catalogs!
   */
  buildUnifiedToolSpecs(ctx: OperationAvailabilityContext): CodexDynamicToolSpec[] {
    if (ctx.mode === "text") return [];
    const available = this.listAvailable(ctx);
    const byTool = new Map<QuarantinedUnifiedToolTarget, CanonicalOperationSpec[]>();
    for (const op of available) {
      const list = byTool.get(op.unifiedTool) ?? [];
      list.push(op);
      byTool.set(op.unifiedTool, list);
    }

    const specs: CodexDynamicToolSpec[] = [];
    for (const toolName of UNIFIED_TOOL_ORDER) {
      const ops = byTool.get(toolName);
      if (!ops || ops.length === 0) continue;

      if (toolName === "pressmake_tuning") {
        const op = ops.find(o => !o.action)!;
        const schema = structuredClone(op.inputSchema);
        specs.push({
          type: "function",
          name: toolName,
          description: ops.map(o => o.description).join(" "),
          inputSchema: { ...schema, properties: {
            action: { type: "string", enum: ops.map(o => o.action ?? "update"), description: "Defaults to update." },
            patch: { type: "object", additionalProperties: true, description: "Tuning values or, for record_direction, {coreLoop,playDirection}." },
          } },
        });
        continue;
      }

      const actions = ops.map((op) => op.action).filter((a): a is string => Boolean(a));
      const actionDocs = ops.map((op) => op.unifiedActionDoc ?? `\`${op.action ?? op.operationId}\` (${op.description})`);
      const mergedProps: Record<string, Record<string, unknown>> = {
        action: {
          type: "string",
          enum: actions,
          description:
            toolName === "pressmake_context"
              ? "Inspection action to run (default: stage_context)."
              : toolName === "pressmake_asset"
                ? "Asset pipeline action to execute."
                : toolName === "pressmake_audio"
                  ? "Audio generation mode to execute."
                  : toolName === "pressmake_verify"
                    ? "Verification workflow to execute."
                    : toolName === "pressmake_plan"
                      ? "Planning workflow action to execute."
                      : "Godot 4 plugin action to execute.",
        },
      };

      const quick = QUICK_FIELDS[toolName];
      const propEntriesByKey = new Map<string, Array<{ action: string; schema: Record<string, unknown> }>>();
      for (const op of ops) {
        const actionLabel = op.action ?? op.operationId;
        for (const [propKey, propSchema] of Object.entries(op.inputSchema.properties)) {
          if (propKey === "action" || (quick && !quick.has(propKey))) continue;
          const list = propEntriesByKey.get(propKey) ?? [];
          list.push({ action: actionLabel, schema: propSchema });
          propEntriesByKey.set(propKey, list);
        }
      }
      for (const [propKey, entries] of propEntriesByKey.entries()) {
        const schema = mergeUnifiedPropertySchemas(entries);
        if (quick && !["limit", "kind", "maxTriangles", "durationSec"].includes(propKey) &&
            !(toolName === "pressmake_audio" && propKey === "outputPath")) delete schema.description;
        mergedProps[propKey] = schema;
      }

      const required: string[] = [];
      if (toolName === "pressmake_audio") {
        required.push("action", "outputPath");
      } else if (toolName !== "pressmake_context") {
        required.push("action");
      }

      const description = quick ? actionIndex(toolName, ops, ctx) :
        toolName === "pressmake_context"
          ? `Inspect project state and local offline creative tooling. Actions: ${actionDocs.join(", ")}.`
          : toolName === "pressmake_verify"
            ? `Unified candidate verification and playtest tool. Enabled actions: ${actionDocs.join("; ")}.`
            : toolName === "pressmake_plan"
              ? `Planning-mode workflow tool (read-only). Actions: ${actionDocs.join(" and ")}.`
              : `Optional Godot 4 engine plugin tool. Enabled actions: ${actionDocs.join("; ")}.`;

      specs.push({
        type: "function",
        name: toolName,
        description,
        inputSchema: {
          type: "object",
          properties: mergedProps,
          ...(quick ? { additionalProperties: true } : {}),
          ...(required.length > 0 ? { required } : {}),
        },
      });
    }
    return specs;
  }

  /**
   * Projects quarantined legacy tool specs directly from registered canonical operations
   * (eliminating hand-written duplicate schemas in `host-tools.ts`).
   */
  buildLegacyToolSpecs(ctx: OperationAvailabilityContext): CodexDynamicToolSpec[] {
    if (ctx.mode === "text") return [];
    const available = this.listAvailable(ctx);
    const specs: CodexDynamicToolSpec[] = [];
    for (const op of available) {
      if (!op.legacyAlias) continue;
      const schema = op.legacyInputSchema ?? op.inputSchema;
      specs.push({
        type: "function",
        name: op.legacyAlias,
        description: op.legacyDescription ?? op.description,
        inputSchema: structuredClone(schema) as Record<string, unknown>,
      });
    }
    return specs;
  }

  /**
   * Authoritative single entry point for projecting tool specs for the resolved surface
   * (`"unified"` vs quarantined `"legacy"`).
   */
  buildToolSpecsForSurface(
    ctx: OperationAvailabilityContext,
    options?: { readonly defaultSurface?: HostToolSurface },
  ): CodexDynamicToolSpec[] {
    if (ctx.mode === "text") return [];
    const requestedSurface = ctx.toolSurface ?? ctx.callbacks?.toolSurface;
    const surface = resolveToolSurface(
      requestedSurface,
      options?.defaultSurface ? { defaultSurface: options.defaultSurface } : undefined,
    );
    return surface === "unified"
      ? this.buildUnifiedToolSpecs(ctx)
      : this.buildLegacyToolSpecs(ctx);
  }

  isLongRunningTool(toolName: string): boolean {
    if (UNIFIED_TOOL_SET.has(toolName)) {
      const ops = this.byUnifiedTool.get(toolName as QuarantinedUnifiedToolTarget) ?? [];
      return ops.some((op) => op.longRunning);
    }
    const legacyOp = this.byLegacyAlias.get(toolName);
    return Boolean(legacyOp?.longRunning);
  }

  /**
   * Validates an execution result object against the canonical operation's registered `resultSchema`.
   */
  validateOperationResult(
    operationId: string,
    result: unknown,
  ): { readonly valid: boolean; readonly reason?: string } {
    const op = this.byId.get(operationId);
    if (!op) return { valid: false, reason: `Unknown canonical operationId "${operationId}"` };
    const error = schemaViolation(op.resultSchema, result);
    return error ? { valid: false, reason: error } : { valid: true };
  }

  private validateInvocationInput(invocation: ResolvedOperationInvocation): string | null {
    const { operation, normalizedArgs } = invocation;
    const isPlaySession = operation.operationId === "verify.play_session";
    const schemaToValidate =
      isPlaySession && invocation.viaQuarantinedLegacySurface
        ? (operation.legacyInputSchema ?? operation.inputSchema)
        : operation.inputSchema;
    const argsToValidate: Record<string, unknown> =
      isPlaySession && !invocation.viaQuarantinedLegacySurface
        ? (() => {
            const { action, ...rest } = normalizedArgs;
            return { ...rest, sessionAction: action };
          })()
        : normalizedArgs;
    const actionLabel = invocation.viaQuarantinedLegacySurface
      ? (invocation.legacyToolName ?? operation.operationId)
      : (operation.action ?? operation.operationId);

    const rejectUnknownTopLevel =
      operation.unifiedTool === "pressmake_asset" || operation.unifiedTool === "pressmake_audio" ||
      (operation.operationId === "verify.playtest_candidate" &&
        (argsToValidate.roundCheck !== undefined || argsToValidate.gameplayCheck !== undefined));
    const summary = analyzeSchemaViolations(schemaToValidate, argsToValidate, { rejectUnknownTopLevel });

    const semanticIssues: string[] = [];
    let semanticField = "";
    let semanticPath = "";
    const pushSemanticIssue = (issue: string, field: string, path: string) => {
      semanticIssues.push(issue);
      if (!semanticField) semanticField = field;
      if (!semanticPath) semanticPath = path;
    };

    if (isPlaySession && Array.isArray(normalizedArgs.actions)) {
      normalizedArgs.actions.forEach((value, i) => {
        const step = asRecord(value);
        if (!step || (step.samples === undefined && step.actionId === undefined && step.type !== "tap" && step.type !== "chord" && step.downMs === undefined &&
            step.upMs === undefined && step.codes === undefined && step.durationMs === undefined)) return;
        const parsed = InteractiveInputSchema.safeParse(step);
        if (!parsed.success) {
          pushSemanticIssue(`actions[${i}]: ${parsed.error.issues[0]?.message}`, "actions", `/actions/${i}`);
        }
      });
    }
    if (isPlaySession && normalizedArgs.includeScreenshot === false &&
        (normalizedArgs.action === "capture" || normalizedArgs.crop !== undefined || normalizedArgs.screenshotMode !== undefined)) {
      pushSemanticIssue("includeScreenshot=false conflicts with capture, crop or screenshotMode",
        "includeScreenshot", "/includeScreenshot");
    }
    if (
      operation.operationId === "asset.process_3d_actor" &&
      normalizedArgs.maxTriangles !== undefined &&
      normalizedArgs.maxGameTriangles !== undefined &&
      normalizedArgs.maxTriangles !== normalizedArgs.maxGameTriangles
    ) {
      pushSemanticIssue(
        "Conflicting triangle limits for process_3d_actor (path: /maxTriangles, /maxGameTriangles): maxTriangles and maxGameTriangles must be equal when both are provided",
        "maxTriangles",
        "/maxTriangles",
      );
    }
    if (operation.operationId === "asset.inspect_glb" &&
        normalizedArgs.assetTier !== undefined && normalizedArgs.budgetTier !== undefined &&
        (normalizedArgs.assetTier === "hero") !== (normalizedArgs.budgetTier === "hero")) {
      pushSemanticIssue("Conflicting assetTier and budgetTier for inspect_glb. Both must agree on hero usage.",
        "budgetTier", "/budgetTier");
    }
    if (operation.operationId === "asset.run_blender_asset_job" && normalizedArgs.mode === "sandboxed-script" &&
        (normalizedArgs.scriptSource === undefined) === (normalizedArgs.scriptPath === undefined)) {
      pushSemanticIssue("Specify exactly one of scriptSource or scriptPath", "scriptSource", "/scriptSource");
    }
    if (
      operation.operationId === "asset.run_blender_asset_job" &&
      normalizedArgs.mode === "sandboxed-script" &&
      typeof normalizedArgs.scriptSource === "string" &&
      normalizedArgs.scriptSource.length > 0 &&
      normalizedArgs.scriptSource.trim().length === 0
    ) {
      pushSemanticIssue(
        "/scriptSource: must be a non-empty string for mode=\"sandboxed-script\"",
        "scriptSource",
        "/scriptSource",
      );
    }
    if (operation.operationId === "asset.run_blender_asset_job" && normalizedArgs.mode === "parametric-library") {
      const recipe = BlenderLibraryRecipeIdSchema.safeParse(normalizedArgs.recipeId);
      const params = normalizedArgs.recipeParams;
      if (recipe.success && params && typeof params === "object" && !Array.isArray(params)) {
        const fields = RECIPE_FIELDS[recipe.data];
        // Validate variant-dependent fields against the same overrides passed to the executor.
        const effective = { ...asRecord(params), ...asRecord(normalizedArgs.params) };
        const variant = typeof effective.variant === "string" ? effective.variant.trim().toLowerCase() : "";
        const allowed = recipe.data === "street-prop-hero" && variant !== "traffic-gantry"
          ? ["variant"] : fields;
        if (Object.keys(params).some(key => !allowed.includes(key))) {
          pushSemanticIssue(`/recipeParams: unsupported field for ${recipe.data}. Supported fields are ${allowed.join(", ")}.`,
            "recipeParams", "/recipeParams");
        }
        if (recipe.data === "street-prop-hero" && "variant" in effective &&
            !["vending-machine", "street-lamp", "traffic-gantry"].includes(variant)) {
          pushSemanticIssue("/recipeParams/variant: choose street-lamp, vending-machine or traffic-gantry",
            "recipeParams", "/recipeParams/variant");
        }
      }
    }
    if (operation.operationId === "asset.inflate_image_to_3d") {
      if (normalizedArgs.widthMeters !== undefined && normalizedArgs.heightMeters !== undefined) {
        pushSemanticIssue(
          "Conflicting dimensions for inflate_image_to_3d (path: /widthMeters, /heightMeters): specify at most one of widthMeters or heightMeters",
          "widthMeters",
          "/widthMeters",
        );
      }
      if (normalizedArgs.thicknessMeters !== undefined && normalizedArgs.relativeThickness !== undefined) {
        pushSemanticIssue(
          "Conflicting thickness options for inflate_image_to_3d (path: /thicknessMeters, /relativeThickness): specify at most one of thicknessMeters or relativeThickness",
          "thicknessMeters",
          "/thicknessMeters",
        );
      }
      if (typeof normalizedArgs.outputPath === "string") {
        try {
          assertInflate3DModelsOutputPath(normalizedArgs.outputPath);
        } catch {
          pushSemanticIssue(
            "Invalid outputPath for inflate_image_to_3d (path: /outputPath): outputPath must be a safe runtime .glb path under assets/ and outside art-source/",
            "outputPath",
            "/outputPath",
          );
        }
      }
    }

    if (!summary && semanticIssues.length === 0) {
      return null;
    }

    const resolvedBranch = summary ? null : resolveSchemaBranch(schemaToValidate, argsToValidate);
    const effectiveSchema = summary?.effectiveSchema ?? resolvedBranch!.effectiveSchema;
    const branchLabel = summary?.branchLabel ?? resolvedBranch?.branchLabel;
    const branchGuide = summary?.branchGuide ?? resolvedBranch?.branchGuide;
    const validArgsFooter = formatValidArgumentsList(actionLabel, effectiveSchema, {
      ...(branchLabel ? { branchLabel } : {}),
      ...(branchGuide ? { branchGuide } : {}),
    });

    const hintField = summary?.firstField || semanticField || undefined;
    const hintPath = (summary && summary.firstPath !== "/" ? summary.firstPath : undefined) || semanticPath || "/";
    const hint = formatOperationValidationHint(invocation, {
      ...(hintField ? { field: hintField } : {}),
      path: hintPath,
      ...(summary && summary.unknownFields.length > 0 ? { unknownKeys: summary.unknownFields } : {}),
    });

    return joinDiagnosticSentences([
      ...(summary ? formatSchemaViolationParts(summary) : []),
      ...semanticIssues,
      validArgsFooter,
      hint,
    ]);
  }

  /**
   * Resolves a unified tool call `(toolName, rawArgs)` to its canonical operation record and normalized args.
   * Returns `null` when `toolName` is not a unified tool name (preserving transparent legacy compat lookup).
   */
  resolveUnifiedInvocation(
    toolName: string,
    rawArgs: Record<string, unknown>,
  ): ResolvedOperationInvocation | null {
    if (!UNIFIED_TOOL_SET.has(toolName)) {
      return null;
    }
    const unifiedToolName = toolName as QuarantinedUnifiedToolTarget;
    const { action: _rawAction, ...rest } = rawArgs;
    const toolOps = this.byUnifiedTool.get(unifiedToolName) ?? [];

    if (unifiedToolName === "pressmake_tuning" && (rawArgs.action === undefined || readActionString(rawArgs) === "update")) {
      const op = this.byUnifiedKey.get(OperationRegistry.unifiedLookupKey(unifiedToolName));
      if (!op) {
        throw new Error(`No canonical operation registered for ${unifiedToolName}`);
      }
      return {
        operation: op,
        operationId: op.operationId,
        unifiedToolName,
        ...(op.legacyAlias ? { legacyToolName: op.legacyAlias } : {}),
        normalizedArgs: rest,
        readOnly: op.readOnly,
        permission: op.permission,
        impactScope: op.impactScope,
        viaQuarantinedLegacySurface: false,
      };
    }

    const action =
      unifiedToolName === "pressmake_context" && rawArgs.action === undefined
        ? "stage_context"
        : readActionString(rawArgs);
    const op = this.byUnifiedKey.get(OperationRegistry.unifiedLookupKey(unifiedToolName, action));
    if (!op) {
      const expected = toolOps.map((o) => o.action).filter(Boolean).join(", ");
      throw new Error(`Unsupported ${unifiedToolName} action (path: /action). Expected one of: ${expected}`);
    }

    let normalizedArgs: Record<string, unknown> = rest;
    if (unifiedToolName === "pressmake_verify" && action === "play_session") {
      const sessionAction =
        typeof rest.sessionAction === "string" && rest.sessionAction.trim()
          ? rest.sessionAction.trim()
          : typeof rest.playAction === "string" && rest.playAction.trim()
            ? rest.playAction.trim()
            : "";
      if (!sessionAction) {
        const extraKeys = Object.keys(rest).filter(
          (key) =>
            key !== "sessionAction" &&
            key !== "playAction" &&
            rest[key] !== undefined &&
            !Object.hasOwn(op.inputSchema.properties, key),
        );
        const extraNote = extraKeys.length > 0 ? `. Unknown argument(s): ${formatUnknownFieldList(extraKeys)}` : "";
        throw new Error(
          `sessionAction is required for pressmake_verify action "play_session" (one of: open, act, inspect, capture, close)${extraNote}. ${formatValidArgumentsList("play_session", op.inputSchema)}`,
        );
      }
      const { sessionAction: _sa, playAction: _pa, ...sessionRest } = rest;
      normalizedArgs = { ...sessionRest, action: sessionAction };
    }

    return {
      operation: op,
      operationId: op.operationId,
      unifiedToolName,
      action,
      ...(op.legacyAlias ? { legacyToolName: op.legacyAlias } : {}),
      normalizedArgs,
      readOnly: op.readOnly,
      permission: op.permission,
      impactScope: op.impactScope,
      viaQuarantinedLegacySurface: false,
    };
  }

  /**
   * Resolves EITHER a canonical unified tool invocation OR a quarantined legacy alias
   * into the exact same canonical `ResolvedOperationInvocation`.
   */
  resolveAnyInvocation(
    toolName: string,
    rawArgs: Record<string, unknown>,
  ): ResolvedOperationInvocation | null {
    const unified = this.resolveUnifiedInvocation(toolName, rawArgs);
    if (unified) return unified;

    const direct = this.byDirectName.get(toolName);
    if (direct) return this.resolveUnifiedInvocation(direct.unifiedTool, { ...rawArgs, action: direct.action });
    const op = this.byLegacyAlias.get(toolName);
    if (!op) return null;
    const normalizedArgs = { ...rawArgs };

    return {
      operation: op,
      operationId: op.operationId,
      unifiedToolName: op.unifiedTool,
      ...(op.action ? { action: op.action } : {}),
      legacyToolName: toolName,
      normalizedArgs,
      readOnly: op.readOnly,
      permission: op.permission,
      impactScope: op.impactScope,
      viaQuarantinedLegacySurface: true,
    };
  }

  /**
   * Authoritative permission boundary check shared across Unified Tools, Codex, MCP, Pi, and ACP.
   */
  checkPermission(
    ctx: OperationAvailabilityContext,
    invocation: ResolvedOperationInvocation,
  ): OperationPermissionCheckResult {
    if (ctx.mode === "text") {
      return {
        allowed: false,
        code: "TEXT_MODE_DISABLED",
        reason: `Tool "${invocation.viaQuarantinedLegacySurface ? invocation.legacyToolName : invocation.unifiedToolName}" is disabled in pure-text mode.`,
      };
    }

    if (
      invocation.operation.engineConstraint === "godot-4" &&
      ctx.engineId !== undefined &&
      ctx.engineId !== "godot-4"
    ) {
      return {
        allowed: false,
        code: "ENGINE_MISMATCH",
        reason: `Tool "${invocation.unifiedToolName}" is only available on godot-4 projects (current engine: ${ctx.engineId}).`,
      };
    }
    if (
      invocation.operation.engineConstraint === "three-3d" &&
      !isEngineAllowed(ctx, "three-3d")
    ) {
      return {
        allowed: false,
        code: "ENGINE_MISMATCH",
        reason: `Operation "${invocation.operationId}" is only available on three-3d projects (current engine: ${ctx.engineId ?? "unknown"}).`,
      };
    }

    if (ctx.mode === "execute" && !invocation.operation.allowedInModes.includes("execute")) {
      return { allowed: false, code: "PLAN_MODE_REQUIRED", reason: `Operation "${invocation.operationId}" is only available in Plan Mode.` };
    }
    if (ctx.mode === "plan" && !invocation.operation.allowedInModes.includes("plan")) {
      const displayName = invocation.viaQuarantinedLegacySurface
        ? (invocation.legacyToolName ?? invocation.unifiedToolName)
        : invocation.unifiedToolName;
      const actionSuffix =
        !invocation.viaQuarantinedLegacySurface && invocation.action
          ? ` (action "${invocation.action}")`
          : "";
      return {
        allowed: false,
        code: "PLAN_MODE_READ_ONLY",
        reason: `Tool "${displayName}"${actionSuffix} is blocked in Plan Mode (read-only). Submit a plan via pressmake_plan (submit_plan) or pressmake_submit_plan for creator approval first.`,
      };
    }

    const blockedKind = blockedMediaKind(ctx, invocation.operation, invocation.normalizedArgs);
    if (blockedKind) {
      return { allowed: false, code: "CREATOR_MEDIA_RESTRICTED", reason: `The creator's original request prohibits generated ${blockedKind} assets.` };
    }
    if (!hasRequiredCallback(ctx, invocation.operation.requiredCallback)) {
      return { allowed: false, code: "CALLBACK_UNAVAILABLE", reason: `Operation "${invocation.operationId}" is unavailable in this session.` };
    }
    return { allowed: true };
  }

  /**
   * Single shared transport argument & mode validator used by MCP/ACP/Codex bridges so
   * transports never hand-roll duplicate `if (spec.name === "pressmake_asset") ...` switch logic.
   */
  validateTransportToolCall(
    spec: CodexDynamicToolSpec,
    mode: "execute" | "plan",
    args: Record<string, unknown>,
  ): string | null {
    const schema = asRecord(spec.inputSchema);
    const props = asRecord(schema?.properties);
    const required = Array.isArray(schema?.required) ? schema.required : [];
    const hasActionProp = Boolean(props && Object.hasOwn(props, "action"));
    if (hasActionProp) {
      const actionProp = asRecord(props!.action);
      if (required.includes("action") && (args.action === undefined || args.action === null)) {
        const expected = describePropertyExpectation(actionProp ?? undefined);
        const base = expected
          ? `Missing required argument "action" for ${spec.name} (path: /action; expected ${expected})`
          : `Missing required argument "action" for ${spec.name} (path: /action)`;
        const hint = this.formatMissingRequiredTransportHint(spec.name, "action", args);
        return hint ? `${base}. ${hint}` : base;
      }
      const allowedEnum = Array.isArray(actionProp?.enum) ? actionProp.enum : null;
      if (allowedEnum && args.action !== undefined) {
        if (typeof args.action !== "string" || !allowedEnum.includes(args.action)) {
          return `Action is not permitted on ${spec.name} in ${mode} mode (path: /action). Expected one of: ${allowedEnum.map(String).join(", ")}`;
        }
      }
    }

    try {
      const resolved = this.resolveAnyInvocation(spec.name, args);
      if (resolved) {
        if (mode === "plan" && !resolved.operation.allowedInModes.includes("plan")) {
          if (resolved.action && !resolved.viaQuarantinedLegacySurface) {
            return `Action "${resolved.action}" on ${spec.name} is blocked in Plan Mode (read-only)`;
          }
          return `Tool ${spec.name} is blocked in Plan Mode (read-only)`;
        }
        if (resolved.operationId === "audio.procedural" || resolved.operationId === "audio.sfx") {
          const presets = asRecord(props?.preset)?.enum;
          if (args.preset !== undefined && Array.isArray(presets) && presets.length < AUDIO_PRESETS.length &&
              !presets.includes(args.preset)) return "Allowed audio presets for this session: " + presets.join(", ");
        }
        return this.validateInvocationInput(resolved);
      }
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }

    const missingKeys = required.filter(
      (key): key is string => typeof key === "string" && (args[key] === undefined || args[key] === null),
    );
    if (missingKeys.length > 0) {
      const rendered = missingKeys.map((key) => {
        const propSpec = props ? (asRecord(props[key]) ?? undefined) : undefined;
        const expected = describePropertyExpectation(propSpec);
        return expected ? `${key} (${expected})` : key;
      });
      return `Missing required argument(s) for ${spec.name}: ${rendered.join(", ")}`;
    }
    return null;
  }

  private formatMissingRequiredTransportHint(
    toolName: string,
    missingKey: string,
    args: Record<string, unknown>,
  ): string | null {
    try {
      const invocation = this.resolveAnyInvocation(toolName, args);
      return invocation ? formatOperationValidationHint(invocation, { field: missingKey }) : null;
    } catch {
      return null;
    }
  }

  /**
   * Projects canonical tool descriptors for a specific transport (`unified`, `codex`, `mcp`, `pi`, `acp`)
   * using a shared spec list, attaching authoritative readOnly/longRunning/operationIds metadata.
   */
  projectTransportTools(
    transport: OperationTransportKind,
    specs: readonly CodexDynamicToolSpec[],
    availability: OperationAvailabilityContext,
  ): readonly TransportProjectedToolDescriptor[] {
    const available = this.listAvailable(availability);
    return specs.map((spec) => {
      const matchingOps = available.filter(
        (op) => op.unifiedTool === spec.name || op.legacyAlias === spec.name,
      );
      const allReadOnly =
        matchingOps.length > 0 ? matchingOps.every((op) => op.readOnly) : false;
      const anyLongRunning = matchingOps.some((op) => op.longRunning) || this.isLongRunningTool(spec.name);
      return {
        transport,
        name: spec.name,
        description: spec.description,
        inputSchema: spec.inputSchema,
        readOnly: allReadOnly,
        longRunning: anyLongRunning,
        operationIds: matchingOps.map((op) => op.operationId),
      };
    });
  }

  /**
   * Executes a canonical (or quarantined legacy) invocation through unified permission checks,
   * AbortSignal cancellation guards, and normalized error handling.
   */
  async executeOperation(
    ctx: UnifiedHostToolContext,
    toolName: string,
    rawArgs: Record<string, unknown>,
    defaultExecutor: OperationExecutor,
  ): Promise<OperationExecutionResult> {
    if (ctx.mode === "text") {
      return {
        ok: false,
        operationId: null,
        impactScope: "unknown",
        permission: "denied",
        idempotent: false,
        viaQuarantinedLegacySurface: isQuarantinedLegacyToolName(toolName),
        errorCode: "TEXT_MODE_DISABLED",
        text: `Error: Tool "${toolName}" is disabled in pure-text mode.`,
      };
    }

    let invocation: ResolvedOperationInvocation | null;
    try {
      invocation = this.resolveAnyInvocation(toolName, rawArgs);
      if (invocation?.permission === "verification" && "candidateWorkspaceDir" in rawArgs) {
        throw new Error("candidateWorkspaceDir is host-owned and cannot be supplied by a tool");
      }
    } catch (err) {
      return {
        ok: false,
        operationId: null,
        impactScope: "unknown",
        permission: "denied",
        idempotent: false,
        viaQuarantinedLegacySurface: false,
        errorCode: "INVALID_ARGUMENTS",
        text: `Error: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    if (!invocation) {
      return {
        ok: false,
        operationId: null,
        impactScope: "unknown",
        permission: "denied",
        idempotent: false,
        viaQuarantinedLegacySurface: false,
        errorCode: ctx.mode === "plan" ? "PLAN_MODE_READ_ONLY" : "UNSUPPORTED_TOOL",
        text: ctx.mode === "plan" ? `Error: Tool "${toolName}" is blocked in Plan Mode (read-only).` : `Error: Unsupported dynamic tool: ${toolName}`,
      };
    }

    const perm = this.checkPermission(ctx, invocation);
    if (!perm.allowed) {
      return {
        ok: false,
        operationId: invocation.operationId,
        impactScope: invocation.impactScope,
        permission: "denied",
        idempotent: invocation.operation.idempotent,
        viaQuarantinedLegacySurface: invocation.viaQuarantinedLegacySurface,
        errorCode: perm.code,
        text: `Error: ${perm.reason}`,
      };
    }

    if (ctx.signal?.aborted) {
      const reason = ctx.signal.reason instanceof Error ? ctx.signal.reason.message : "Operation aborted";
      return {
        ok: false,
        operationId: invocation.operationId,
        impactScope: invocation.impactScope,
        permission: invocation.permission,
        idempotent: invocation.operation.idempotent,
        viaQuarantinedLegacySurface: invocation.viaQuarantinedLegacySurface,
        cancelled: true,
        errorCode: "ABORTED",
        text: `Error: ${reason}`,
      };
    }

    const executor = invocation.operation.executor ?? defaultExecutor;
    const inputError = this.validateInvocationInput(invocation);
    if (inputError) {
      return {
        ok: false,
        operationId: invocation.operationId,
        impactScope: invocation.impactScope,
        permission: invocation.permission,
        idempotent: invocation.operation.idempotent,
        viaQuarantinedLegacySurface: invocation.viaQuarantinedLegacySurface,
        errorCode: "INVALID_ARGUMENTS",
        text: `Error: Invalid arguments for ${invocation.operationId}: ${inputError}`,
      };
    }
    const deadline = invocation.operation.timeoutMs ? AbortSignal.timeout(invocation.operation.timeoutMs) : undefined;
    const signal = deadline && ctx.signal ? AbortSignal.any([ctx.signal, deadline]) : deadline ?? ctx.signal;
    let onAbort: (() => void) | undefined;
    try {
      const execPromise = Promise.resolve().then(() => {
        signal?.throwIfAborted();
        return executor(signal ? { ...ctx, signal } : ctx, invocation.normalizedArgs, invocation);
      });
      let rawResult: UnifiedHostToolResult;
      if (signal) {
        // Prevent late rejections from becoming unhandledRejection after AbortSignal cancellation.
        execPromise.catch(() => {});
        const abortPromise = new Promise<never>((_, reject) => {
          const makeAbortErr = (): Error => {
            if (signal.reason instanceof Error) return signal.reason;
            const err = new Error(
              typeof signal.reason === "string" && signal.reason.trim().length > 0
                ? signal.reason
                : "Operation aborted",
            );
            err.name = "AbortError";
            return err;
          };
          if (signal.aborted) {
            reject(makeAbortErr());
            return;
          }
          onAbort = () => reject(makeAbortErr());
          signal.addEventListener("abort", onAbort, { once: true });
        });
        rawResult = await Promise.race([execPromise, abortPromise]);
      } else {
        rawResult = await execPromise;
      }

      if (signal?.aborted) {
        const reason = signal.reason instanceof Error ? signal.reason.message : "Operation aborted";
        return {
          ok: false,
          operationId: invocation.operationId,
          impactScope: invocation.impactScope,
          permission: invocation.permission,
          idempotent: invocation.operation.idempotent,
          viaQuarantinedLegacySurface: invocation.viaQuarantinedLegacySurface,
          cancelled: true,
          errorCode: "ABORTED",
          text: `Error: ${reason}`,
        };
      }

      const output = this.validateOperationResult(invocation.operationId, rawResult);
      if (!output.valid) throw new Error(`Invalid result for ${invocation.operationId}: ${output.reason}`);
      return {
        ...rawResult,
        operationId: invocation.operationId,
        impactScope: invocation.impactScope,
        permission: invocation.permission,
        idempotent: invocation.operation.idempotent,
        viaQuarantinedLegacySurface: invocation.viaQuarantinedLegacySurface,
        ...(!rawResult.ok && !("errorCode" in rawResult) ? { errorCode: "EXECUTION_ERROR" as const } : {}),
      };
    } catch (err) {
      const aborted = isAbortLikeError(err, signal);
      const message = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        operationId: invocation.operationId,
        impactScope: invocation.impactScope,
        permission: invocation.permission,
        idempotent: invocation.operation.idempotent,
        viaQuarantinedLegacySurface: invocation.viaQuarantinedLegacySurface,
        ...(aborted ? { cancelled: true, errorCode: "ABORTED" as const } : { errorCode: "EXECUTION_ERROR" as const }),
        text: `Error: ${message}`,
      };
    } finally {
      if (signal && onAbort) {
        signal.removeEventListener("abort", onAbort);
      }
    }
  }
}

// ============================================================================
// All 30 Canonical Core Operations (Authoritative Input & Result Schemas)
// ============================================================================

const CANONICAL_CORE_OPERATIONS: readonly CanonicalOperationSpecInput[] = [
  // --- pressmake_context ---
  {
    operationId: "context.stage_context",
    unifiedTool: "pressmake_context",
    action: "stage_context",
    permission: "read_only",
    readOnly: true,
    allowedInModes: ["execute", "plan"],
    engineConstraint: "all",
    impactScope: "read_only",
    idempotent: true,
    longRunning: false,
    description: "Read live config, assets, constraints and projectMap with source locations and shared dependencies.",
    unifiedActionDoc: "`stage_context` (default — config, assets, constraints and projectMap. Inspect entries, then focus on a selected object, event, tuning key or module)",
    legacyDescription: "Read src/config.json, src/assets.manifest.json, and design-constraints.json from the Press Make project.",
    inputSchema: { type: "object", properties: {
      focus: {
        type: "object", additionalProperties: false,
        description: "Optional exact IDs or relative module path. Static leads only. Review shared uses before editing.",
        properties: Object.fromEntries(["objectId", "sceneId", "assetSlotId", "configKey", "event", "path", "symbol"]
          .map(key => [key, { type: "string", minLength: 1, maxLength: key === "path" ? 180 : 128 }])),
      },
    } },
    resultSchema: makeResultSchema("JSON payload containing projectMap, config, assets, constraints, mode, and engineId."),
  },
  {
    operationId: "context.describe_action",
    unifiedTool: "pressmake_context",
    action: "describe_action",
    directInvocationName: "describe_action",
    permission: "read_only",
    readOnly: true,
    allowedInModes: ["execute", "plan"],
    engineConstraint: "all",
    impactScope: "read_only",
    idempotent: true,
    longRunning: false,
    description: "Return one registered action's full parameter schema without running it.",
    unifiedActionDoc: "`describe_action` (read full fields for tool and targetAction, e.g. pressmake_asset and library_search)",
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: {
        tool: { type: "string", minLength: 1, description: "Unified tool name." },
        targetAction: { type: "string", minLength: 1, description: "Action listed on that tool." },
      },
      required: ["tool", "targetAction"],
    },
    resultSchema: makeResultSchema("Registered action, access and full parameters for this session."),
  },
  {
    operationId: "context.blender_status",
    unifiedTool: "pressmake_context",
    action: "blender_status",
    permission: "read_only",
    readOnly: true,
    allowedInModes: ["execute", "plan"],
    engineConstraint: "all",
    impactScope: "read_only",
    idempotent: true,
    longRunning: false,
    description: "Check local Blender 4.0+ CLI availability.",
    unifiedActionDoc: "`blender_status` (check local Blender 4.0+ CLI)",
    legacyDescription: "Check if local Blender 4.0+ CLI is installed and available for headless .blend -> .glb conversion.",
    inputSchema: { type: "object", properties: {} },
    resultSchema: makeResultSchema("JSON payload reporting Blender availability, binary path, and version."),
  },
  {
    operationId: "context.blender_capabilities",
    unifiedTool: "pressmake_context",
    action: "blender_capabilities",
    directInvocationName: "blender_capabilities",
    permission: "read_only",
    readOnly: true,
    allowedInModes: ["execute", "plan"],
    engineConstraint: "all",
    impactScope: "read_only",
    idempotent: true,
    longRunning: false,
    timeoutMs: 180_000,
    description: "Probe controlled Blender and OS verification.",
    unifiedActionDoc: BLENDER_CAPABILITIES_UNIFIED_DOC,
    inputSchema: {
      type: "object",
      properties: BLENDER_CAPABILITIES_INPUT_PROPERTIES,
      required: [],
      additionalProperties: false,
    },
    resultSchema: makeResultSchema("Probe controlled Blender and OS verification.", { capability: { type: "object" }, allowedModes: { type: "array", items: { type: "string" } } }),
  },
  {
    operationId: "context.art_kit_list",
    unifiedTool: "pressmake_context",
    action: "art_kit_list",
    permission: "read_only",
    readOnly: true,
    allowedInModes: ["execute", "plan"],
    engineConstraint: "all",
    impactScope: "read_only",
    idempotent: true,
    longRunning: false,
    description: "List bundled offline HDRIs, PBR textures, and fallback GLBs.",
    unifiedActionDoc: "`art_kit_list` (list bundled offline HDRIs, PBR textures, and fallback GLBs)",
    legacyDescription:
      "List Press Make's bundled offline Art Kit (512x256 RGBE HDRIs, CC0 PBR textures, and sculpted fallback starter GLBs) with IDs, sizes, and material metadata. Zero network required.",
    inputSchema: { type: "object", properties: {} },
    resultSchema: makeResultSchema("JSON catalog of offline Art Kit asset IDs, sizes, and material metadata."),
  },

  // --- pressmake_asset (14 operations: 3 read-only + 11 writes/media) ---
  {
    operationId: "asset.library_search",
    unifiedTool: "pressmake_asset",
    action: "library_search",
    permission: "read_only",
    readOnly: true,
    allowedInModes: ["execute", "plan"],
    engineConstraint: "all",
    impactScope: "read_only",
    idempotent: true,
    longRunning: false,
    description: "Search workspace and local asset libraries by query and kind.",
    unifiedActionDoc: "`library_search` (search workspace & local libraries by query/kind/limit)",
    legacyDescription:
      "Search existing images, sprites, audio files, and 3D models in the workspace and local asset libraries.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "library_search: optional substring filter." },
        kind: {
          type: "string",
          enum: ["all", "image", "audio", "model3d"],
          description: "library_search: asset kind filter (all|image|audio|model3d).",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: LIBRARY_SEARCH_MAX_LIMIT,
          description: `library_search: optional max results to return (1..${LIBRARY_SEARCH_MAX_LIMIT}).`,
        },
      },
    },
    resultSchema: makeResultSchema("JSON list of matching verified workspace and local library asset entries."),
  },
  {
    operationId: "asset.search_pbr_materials",
    unifiedTool: "pressmake_asset",
    action: "search_pbr_materials",
    permission: "read_only",
    readOnly: true,
    allowedInModes: ["execute", "plan"],
    engineConstraint: "all",
    impactScope: "read_only",
    idempotent: true,
    longRunning: false,
    description: "Search free CC0-1.0 ambientCG PBR materials and HDRIs by keyword, IDs, or type.",
    unifiedActionDoc:
      "`search_pbr_materials` (search free CC0-1.0 ambientCG PBR textures & HDRIs by query/ids/type/sort/limit)",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          minLength: 1,
          maxLength: 160,
          description: "search_pbr_materials: keyword filter (e.g. 'asphalt', 'grass', 'snow', 'wood', 'brick', 'metal', 'sunset').",
        },
        ids: {
          type: "array",
          minItems: 1,
          maxItems: AMBIENTCG_MAX_LIMIT,
          items: { type: "string", minLength: 1, maxLength: 80 },
          description: "search_pbr_materials: optional specific ambientCG asset IDs (e.g. ['Asphalt033']).",
        },
        type: {
          type: "string",
          enum: [...AMBIENTCG_ASSET_TYPES],
          description: "search_pbr_materials: asset type (material|hdri|decal|terrain; default 'material' unless ids is set).",
        },
        sort: {
          type: "string",
          enum: [...AMBIENTCG_SORT_MODES],
          description: "search_pbr_materials: sort order (popular|downloads|latest|oldest|alphabet; default 'popular').",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: AMBIENTCG_MAX_LIMIT,
          description: `search_pbr_materials: max results to return (1..${AMBIENTCG_MAX_LIMIT}, default 8).`,
        },
        offset: {
          type: "integer",
          minimum: 0,
          maximum: 1000,
          description: "search_pbr_materials: pagination offset (>= 0).",
        },
      },
    },
    resultSchema: makeResultSchema(
      "JSON search result of free CC0-1.0 ambientCG PBR materials/HDRIs with IDs, tags, maps, and download sizes.",
      {
        totalResults: { type: "integer" },
        count: { type: "integer" },
      },
    ),
  },
  {
    operationId: "asset.check_pixel_art",
    unifiedTool: "pressmake_asset",
    action: "check_pixel_art",
    permission: "read_only",
    readOnly: true,
    allowedInModes: ["execute", "plan"],
    engineConstraint: "all",
    impactScope: "read_only",
    idempotent: true,
    longRunning: false,
    description: "Inspect PNG pixel-art grid, palette, alpha, and outline.",
    unifiedActionDoc: "`check_pixel_art` (inspect PNG pixel-art grid/palette/alpha/outline)",
    legacyDescription:
      "Read-only quality inspection on a workspace PNG pixel-art sprite: detects logical grid resolution, integer upscale factor, semi-transparent fringe pixels, palette count, isolated noise pixels, outline coverage, and feet baseline row.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "check_pixel_art / inspect_glb: workspace-relative file path." },
        expectedWidth: { type: "number", description: "check_pixel_art: expected logical width." },
        expectedHeight: { type: "number", description: "check_pixel_art: expected logical height." },
        maxColors: { type: "number", description: "check_pixel_art: max allowed color count." },
        outlineHex: { type: "string", description: "check_pixel_art: expected 6-digit hex outline color." },
        baselineRow: { type: "number", description: "check_pixel_art: expected feet baseline row." },
      },
      required: ["path"],
    },
    resultSchema: makeResultSchema("JSON pixel-art inspection report (grid size, palette count, alpha/outline checks)."),
  },
  {
    operationId: "asset.inspect_glb",
    unifiedTool: "pressmake_asset",
    action: "inspect_glb",
    permission: "read_only",
    readOnly: true,
    allowedInModes: ["execute", "plan"],
    engineConstraint: "all",
    impactScope: "read_only",
    idempotent: true,
    longRunning: false,
    description: "Inspect .glb meshes, triangles, bounds, and runtime readiness.",
    unifiedActionDoc: "`inspect_glb` (inspect .glb meshes/triangles/bounds/runtime readiness)",
    legacyDescription:
      "Inspect a glTF 2.0 binary (.glb) 3D model inside the workspace: reports mesh/material/animation/triangle counts, bounding box size, and self-contained offline compliance.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "check_pixel_art / inspect_glb: workspace-relative file path." },
        assetProfile: assetProfileProperty,
        ...modelTierProperties,
        maxTextureDimension: maxTextureDimensionProperty,
        maxGameTriangles: {
          type: "integer",
          minimum: 100,
          maximum: 300000,
          description:
            "Maximum realtime triangle budget (inspect_glb / resume_media / process_3d_actor; alias of maxTriangles on process_3d_actor).",
        },
      },
      required: ["path"],
    },
    resultSchema: makeResultSchema("JSON GLB structural inspection report (triangles, bounds, animations, offline compliance)."),
  },
  {
    operationId: "asset.library_use",
    unifiedTool: "pressmake_asset",
    action: "library_use",
    permission: "workspace_write",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "asset_slot",
    idempotent: true,
    longRunning: false,
    description: "Copy verified library asset into workspace and record attribution.",
    unifiedActionDoc: "`library_use` (copy verified library asset into workspace & CREDITS.md)",
    legacyDescription:
      "Copy an existing verified asset found via pressmake_library_search into a candidate workspace path (and update CREDITS.md when attribution metadata is present).",
    inputSchema: {
      type: "object",
      properties: {
        assetId: { type: "string", description: "library_use / library_import: verified asset ID from library_search." },
        targetPath: { type: "string", description: "library_use / library_import: destination workspace path." },
        writeCredits: { type: "boolean", description: "library_use / library_import: record attribution in CREDITS.md." },
      },
      required: ["assetId", "targetPath"],
    },
    resultSchema: makeResultSchema("JSON receipt of copied asset targetPath, sha256, bytes, and CREDITS update."),
  },
  {
    operationId: "asset.library_import",
    unifiedTool: "pressmake_asset",
    action: "library_import",
    permission: "workspace_write",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "asset_slot",
    idempotent: true,
    longRunning: false,
    description: "Import verified library asset into workspace and record attribution.",
    unifiedActionDoc: "`library_import` (import verified library asset into workspace & CREDITS.md)",
    legacyDescription:
      "Import a verified cross-project library asset (found via pressmake_library_search) into isolated candidate staging and record license/attribution in CREDITS.md.",
    inputSchema: {
      type: "object",
      properties: {
        assetId: { type: "string", description: "library_use / library_import: verified asset ID from library_search." },
        targetPath: { type: "string", description: "library_use / library_import: destination workspace path." },
        writeCredits: { type: "boolean", description: "library_use / library_import: record attribution in CREDITS.md." },
      },
      required: ["assetId", "targetPath"],
    },
    resultSchema: makeResultSchema("JSON receipt of imported cross-project asset path, hash, and attribution."),
  },
  {
    operationId: "asset.fetch_pbr_material",
    unifiedTool: "pressmake_asset",
    action: "fetch_pbr_material",
    permission: "workspace_write",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "asset_slot",
    idempotent: true,
    longRunning: true,
    description:
      "Download (or reuse local cache for) a free CC0-1.0 ambientCG PBR material or HDRI into assets/, prioritizing OpenGL NormalGL maps and registering src/assets.manifest.json.",
    unifiedActionDoc:
      "`fetch_pbr_material` (fetch/cache free CC0-1.0 ambientCG PBR material or HDRI into assets/ with NormalGL, material.json, and assets.manifest.json registration)",
    inputSchema: {
      type: "object",
      properties: {
        assetId: {
          type: "string",
          minLength: 1,
          maxLength: 80,
          description: "fetch_pbr_material: ambientCG asset ID from search_pbr_materials (e.g. 'Asphalt033' or 'EveningSkyHDRI049B').",
        },
        resolution: {
          type: "string",
          enum: [...AMBIENTCG_RESOLUTIONS],
          description: "fetch_pbr_material: texture resolution ('1K' default, or '2K'; capped at 2048px budget).",
        },
        format: {
          type: "string",
          enum: [...AMBIENTCG_FORMATS],
          description: "fetch_pbr_material: preferred texture/HDRI format ('JPG' default for materials, 'PNG', or 'EXR'/'HDR' for HDRIs).",
        },
        outputDir: {
          type: "string",
          minLength: 1,
          maxLength: 240,
          description:
            "fetch_pbr_material: optional workspace-relative directory strictly under assets/ (default: 'assets/textures/ambientcg/<assetId>' or 'assets/hdri/ambientcg/<assetId>').",
        },
        updateManifest: {
          type: "boolean",
          description: "fetch_pbr_material: upsert CC0-1.0 slots with SHA-256 adoptedHash into src/assets.manifest.json (default: true).",
        },
        writeCredits: {
          type: "boolean",
          description: "fetch_pbr_material: record CC0-1.0 attribution in CREDITS.md (default: true).",
        },
        slotPrefix: {
          type: "string",
          minLength: 1,
          maxLength: 64,
          description: "fetch_pbr_material: optional manifest slotId prefix (default: 'ambientcg-<assetId>').",
        },
      },
      required: ["assetId"],
    },
    resultSchema: makeResultSchema(
      "JSON receipt of materialized CC0-1.0 PBR/HDRI maps, material.json path, cacheHit status, SHA-256 digests, and manifest registration.",
      {
        assetId: { type: "string" },
        cacheHit: { type: "boolean" },
        normalConvention: { type: "string", enum: ["OpenGL"] },
        license: { type: "string", enum: ["CC0-1.0"] },
        outputDir: { type: "string" },
        materialJsonPath: { type: "string" },
      },
    ),
  },
  {
    operationId: "asset.process_image",
    unifiedTool: "pressmake_asset",
    action: "process_image",
    permission: "workspace_write",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "asset_slot",
    idempotent: true,
    longRunning: false,
    description: "Process workspace image (bg_remove, trim, crop, resize, grid_split, PBR derivation).",
    unifiedActionDoc:
      "`process_image` (bg_remove, trim, crop, resize, grid_split, fix_pixel_art, normalize_frames, make_tileable, derive_pbr)",
    legacyDescription:
      "Process candidate PNG sprites/textures: bg_remove, trim, crop, resize, grid_split, fix_pixel_art, normalize_frames, make_tileable, or derive_pbr.",
    inputSchema: {
      type: "object",
      properties: {
        op: {
          type: "string",
          enum: [
            "bg_remove", "trim", "crop", "resize", "grid_split", "fix_pixel_art",
            "normalize_frames", "make_tileable", "derive_pbr",
          ],
          description: "process_image: image processing operation.",
        },
        inputPath: { type: "string", description: "process_image / blend_to_glb / process_3d_actor: workspace-relative input path." },
        outputPath: { type: "string", description: "Workspace-relative output path (.png/.jpg/.webp/.glb or recovered media path)." },
        outputDir: { type: "string", description: "process_image (grid_split): output directory." },
        prefix: { type: "string", description: "process_image (grid_split): frame filename prefix." },
        tolerance: { type: "number" },
        keyColorHex: { type: "string" },
        feather: { type: "number" },
        padding: { type: "number" },
        x: { type: "number" },
        y: { type: "number" },
        width: { type: "number" },
        height: { type: "number" },
        interpolation: { type: "string", enum: ["nearest", "bilinear"] },
        cols: { type: "number" },
        rows: { type: "number" },
        skipEmpty: { type: "boolean" },
        emitAtlasJson: { type: "boolean" },
        atlasPath: { type: "string" },
        targetWidth: { type: "integer", minimum: 1, maximum: MAX_PIXEL_ART_TARGET_DIMENSION },
        targetHeight: { type: "integer", minimum: 1, maximum: MAX_PIXEL_ART_TARGET_DIMENSION },
        mergeDistance: { type: "number" },
        preserveScale: { type: "boolean" },
        despill: { type: "boolean" },
        removeInteriorHoles: { type: "boolean" },
        anchor: { type: "string", enum: ["bottom-center", "center"] },
        alphaThreshold: { type: "number", minimum: 0, maximum: 254 },
        blendFraction: { type: "number", minimum: 0.02, maximum: 0.5 },
        normalOutputPath: { type: "string" },
        roughnessOutputPath: { type: "string" },
        normalStrength: { type: "number", minimum: 0, maximum: 32 },
        normalConvention: { type: "string", enum: ["opengl", "directx"] },
      },
      required: ["op", "inputPath"],
    },
    resultSchema: makeResultSchema("JSON receipt of processed image output path(s), dimensions, and metrics."),
  },
  {
    operationId: "asset.generate_3d_prop",
    unifiedTool: "pressmake_asset",
    action: "generate_3d_prop",
    permission: "workspace_write",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "asset_slot",
    idempotent: true,
    longRunning: false,
    description: "Generate zero-cost procedural low-poly .glb prop.",
    unifiedActionDoc: "`generate_3d_prop` (zero-cost procedural low-poly .glb prop)",
    legacyDescription:
      "Generate a zero-cost, self-contained procedural low-poly glTF 2.0 binary (.glb) 3D prop (crate, crystal, tree, spaceship, tower, coin) directly into the candidate workspace.",
    inputSchema: {
      type: "object",
      properties: {
        preset: { type: "string", enum: [...PROP_3D_PRESETS], description: "generate_3d_prop: procedural prop preset." },
        outputPath: { type: "string", description: "Workspace-relative tracked .glb output path." },
        primaryHex: { type: "string" },
        accentHex: { type: "string" },
        scale: { type: "number", minimum: 0.2, maximum: 10 },
        seed: { type: "integer", minimum: 0, maximum: 1_000_000 },
      },
      required: ["preset", "outputPath"],
    },
    resultSchema: makeResultSchema("JSON receipt of procedural GLB outputPath, sha256, triangles, and bounds."),
  },
  {
    operationId: "asset.inflate_image_to_3d",
    unifiedTool: "pressmake_asset",
    action: "inflate_image_to_3d",
    permission: "workspace_write",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "asset_slot",
    idempotent: true,
    longRunning: false,
    description:
      "Instantly inflate a 2D workspace PNG/WebP/JPEG image into a self-contained, grounded 3D .glb prop (zero cloud wait, zero Blender) and register it in src/assets.manifest.json.",
    unifiedActionDoc:
      "`inflate_image_to_3d` (zero-cost instant pure-TS 2D image -> 3D inflated .glb prop: sign/sticker/plush/food/pillow)",
    inputSchema: {
      type: "object",
      properties: {
        inputPath: {
          type: "string",
          minLength: 1,
          maxLength: 512,
          description: "inflate_image_to_3d: workspace-relative source PNG/WebP/JPEG image path.",
        },
        outputPath: {
          type: "string",
          minLength: 1,
          maxLength: 512,
          description: "inflate_image_to_3d: runtime .glb destination under assets/ and outside art-source/ (e.g. assets/props/sign.glb).",
        },
        preset: {
          type: "string",
          enum: [...INFLATE_3D_PRESETS],
          description: 'inflate_image_to_3d: 3D inflation preset ("sign"|"sticker"|"plush"|"food"|"pillow"; default "plush").',
          validationMessage: `Unsupported inflate_image_to_3d preset (expected ${INFLATE_3D_PRESETS.join("|")})`,
        },
        widthMeters: {
          type: "number",
          minimum: INFLATE_3D_LIMITS.minDimensionMeters,
          maximum: INFLATE_3D_LIMITS.maxDimensionMeters,
          description: "inflate_image_to_3d: target physical width in meters (mutually exclusive with heightMeters).",
        },
        heightMeters: {
          type: "number",
          minimum: INFLATE_3D_LIMITS.minDimensionMeters,
          maximum: INFLATE_3D_LIMITS.maxDimensionMeters,
          description: "inflate_image_to_3d: target physical height in meters (default 1.0 when neither widthMeters nor heightMeters is set).",
        },
        maxTriangles: {
          type: "integer",
          minimum: INFLATE_3D_LIMITS.minTriangles,
          maximum: INFLATE_3D_LIMITS.maxTriangles,
          description: `inflate_image_to_3d: strict upper triangle budget (default ${INFLATE_3D_LIMITS.defaultMaxTriangles}).`,
        },
        profile: {
          type: "string",
          enum: [...INFLATE_3D_PROFILES],
          description: "inflate_image_to_3d: optional height profile override (round|soft|pillow|flat|cone).",
        },
        thicknessMeters: {
          type: "number",
          minimum: INFLATE_3D_LIMITS.minThicknessMeters,
          maximum: INFLATE_3D_LIMITS.maxThicknessMeters,
          description: "inflate_image_to_3d: optional explicit symmetric depth in meters (mutually exclusive with relativeThickness).",
        },
        relativeThickness: {
          type: "number",
          minimum: INFLATE_3D_LIMITS.minRelativeThickness,
          maximum: INFLATE_3D_LIMITS.maxRelativeThickness,
          description: "inflate_image_to_3d: optional thickness relative to inscribed diameter (mutually exclusive with thicknessMeters).",
        },
        back: {
          type: "string",
          enum: [...INFLATE_3D_BACK_MODES],
          description: 'inflate_image_to_3d: back face finish ("mirror" artwork or solid "color").',
        },
        backColorHex: {
          type: "string",
          pattern: "^#?[0-9a-fA-F]{6}$",
          description: 'inflate_image_to_3d: optional #RRGGBB solid back color when back="color" (defaults to dominant foreground color).',
        },
        backScale: {
          type: "number",
          minimum: 0,
          maximum: 1,
          description: "inflate_image_to_3d: back inflation multiplier in [0, 1] (0 = flat back, 1 = symmetric front/back).",
        },
        orient: {
          type: "string",
          enum: [...INFLATE_3D_ORIENTATIONS],
          description: 'inflate_image_to_3d: grounded orientation ("upright" faces +Z with +Y up; "flat" lies on ground facing +Y).',
        },
        backgroundMode: {
          type: "string",
          enum: [...INFLATE_3D_BACKGROUND_MODES],
          description: 'inflate_image_to_3d: foreground segmentation mode ("auto"|"alpha"|"corner"|"none"; default "auto").',
        },
        textureSize: {
          type: "integer",
          minimum: INFLATE_3D_LIMITS.minTextureSize,
          maximum: INFLATE_3D_LIMITS.maxTextureSize,
          description: "inflate_image_to_3d: max embedded albedo texture dimension in px (default 512; 1024 for sign; <= 2048).",
        },
        slotId: {
          type: "string",
          minLength: 1,
          maxLength: 128,
          description: "inflate_image_to_3d: optional src/assets.manifest.json model3d slotId (defaults to filename slug).",
        },
        label: {
          type: "string",
          minLength: 1,
          maxLength: 160,
          description: "inflate_image_to_3d: optional human-readable manifest slot label.",
        },
        updateManifest: {
          type: "boolean",
          description: "inflate_image_to_3d: register/update model3d slot in src/assets.manifest.json (default true).",
        },
      },
      required: ["inputPath", "outputPath"],
    },
    resultSchema: makeResultSchema(
      "JSON receipt with inflated GLB outputPath, adoptedHash, dimensionsMeters, triangleCount, runtime intake status, and manifest slotId.",
      {
        outputPath: { type: "string" },
        adoptedHash: { type: "string" },
        slotId: { type: "string" },
        triangleCount: { type: "integer" },
        manifestUpdated: { type: "boolean" },
      },
    ),
  },
  {
    operationId: "asset.compile_environment_asset",
    unifiedTool: "pressmake_asset",
    action: "compile_environment_asset",
    directInvocationName: "compile_environment_asset",
    permission: "workspace_write",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "asset_slot",
    idempotent: true,
    longRunning: true,
    timeoutMs: 180_000,
    description: "Compile offline environment LODs and placement data.",
    unifiedActionDoc: COMPILE_ENVIRONMENT_ASSET_UNIFIED_DOC,
    inputSchema: {
      type: "object",
      properties: COMPILE_ENVIRONMENT_ASSET_INPUT_PROPERTIES,
      required: ["slotId", "archetype", "seed", "dimensionsMeters", "styleIntent"],
      additionalProperties: false,
    },
    resultSchema: makeResultSchema("Compile offline environment LODs and placement data.", {
      outputDir: { type: "string" }, outputDirNotice: { type: "string" },
      receipt: { type: "object" }, manifestRelPath: { type: "string" } }),
  },
  {
    operationId: "asset.run_blender_asset_job",
    unifiedTool: "pressmake_asset",
    action: "run_blender_asset_job",
    directInvocationName: "run_blender_asset_job",
    permission: "workspace_write",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "asset_slot",
    idempotent: true,
    longRunning: true,
    timeoutMs: 600_000,
    description: "Produce a controlled Blender asset with embedded PBR.",
    unifiedActionDoc: RUN_BLENDER_ASSET_JOB_UNIFIED_DOC,
    inputSchema: {
      type: "object",
      properties: RUN_BLENDER_ASSET_JOB_INPUT_PROPERTIES,
      required: ["slotId", "mode", "seed"],
      additionalProperties: false,
      oneOf: [
        {
          type: "object",
          properties: {
            jobId: RUN_BLENDER_ASSET_JOB_INPUT_PROPERTIES.jobId!,
            slotId: RUN_BLENDER_ASSET_JOB_INPUT_PROPERTIES.slotId!,
            mode: { type: "string", const: "parametric-library" },
            originMode: RUN_BLENDER_ASSET_JOB_INPUT_PROPERTIES.originMode!,
            seed: RUN_BLENDER_ASSET_JOB_INPUT_PROPERTIES.seed!,
            recipeId: RUN_BLENDER_ASSET_JOB_INPUT_PROPERTIES.recipeId!,
            recipeParams: RUN_BLENDER_ASSET_JOB_INPUT_PROPERTIES.recipeParams!,
            params: RUN_BLENDER_ASSET_JOB_INPUT_PROPERTIES.params!,
            inputAssetHashes: RUN_BLENDER_ASSET_JOB_INPUT_PROPERTIES.inputAssetHashes!,
            lodTargets: RUN_BLENDER_ASSET_JOB_INPUT_PROPERTIES.lodTargets!,
            preserveNodes: RUN_BLENDER_ASSET_JOB_INPUT_PROPERTIES.preserveNodes!,
            wallClockLimitSec: RUN_BLENDER_ASSET_JOB_INPUT_PROPERTIES.wallClockLimitSec!,
            maxOutputBytes: RUN_BLENDER_ASSET_JOB_INPUT_PROPERTIES.maxOutputBytes!,
            offlineOnly: RUN_BLENDER_ASSET_JOB_INPUT_PROPERTIES.offlineOnly!,
            outputDir: RUN_BLENDER_ASSET_JOB_INPUT_PROPERTIES.outputDir!,
          },
          required: ["slotId", "mode", "seed", "recipeId"],
          additionalProperties: false,
        },
        {
          type: "object",
          properties: {
            jobId: RUN_BLENDER_ASSET_JOB_INPUT_PROPERTIES.jobId!,
            slotId: RUN_BLENDER_ASSET_JOB_INPUT_PROPERTIES.slotId!,
            mode: { type: "string", const: "sandboxed-script" },
            originMode: RUN_BLENDER_ASSET_JOB_INPUT_PROPERTIES.originMode!,
            seed: RUN_BLENDER_ASSET_JOB_INPUT_PROPERTIES.seed!,
            recipeParams: RUN_BLENDER_ASSET_JOB_INPUT_PROPERTIES.recipeParams!,
            params: RUN_BLENDER_ASSET_JOB_INPUT_PROPERTIES.params!,
            inputs: RUN_BLENDER_ASSET_JOB_INPUT_PROPERTIES.inputs!,
            scriptPath: RUN_BLENDER_ASSET_JOB_INPUT_PROPERTIES.scriptPath!,
            scriptSource: RUN_BLENDER_ASSET_JOB_INPUT_PROPERTIES.scriptSource!,
            scriptSourceSha256: RUN_BLENDER_ASSET_JOB_INPUT_PROPERTIES.scriptSourceSha256!,
            inputAssetHashes: RUN_BLENDER_ASSET_JOB_INPUT_PROPERTIES.inputAssetHashes!,
            lodTargets: RUN_BLENDER_ASSET_JOB_INPUT_PROPERTIES.lodTargets!,
            preserveNodes: RUN_BLENDER_ASSET_JOB_INPUT_PROPERTIES.preserveNodes!,
            wallClockLimitSec: RUN_BLENDER_ASSET_JOB_INPUT_PROPERTIES.wallClockLimitSec!,
            maxOutputBytes: RUN_BLENDER_ASSET_JOB_INPUT_PROPERTIES.maxOutputBytes!,
            offlineOnly: RUN_BLENDER_ASSET_JOB_INPUT_PROPERTIES.offlineOnly!,
            outputDir: RUN_BLENDER_ASSET_JOB_INPUT_PROPERTIES.outputDir!,
          },
          required: ["slotId", "mode", "seed"],
          oneOf: [{ required: ["scriptSource"] }, { required: ["scriptPath"] }],
          additionalProperties: false,
        },
      ],
    },
    resultSchema: makeResultSchema("Produce a controlled Blender asset with embedded PBR.", { receipt: { type: "object" }, capability: { type: "object" },
      outputDir: { type: "string" }, outputDirNotice: { type: "string" },
      adoptedParams: { type: "object" }, ignoredParams: { type: "array", items: { type: "string" } } }),
  },
  {
    operationId: "asset.generate_kitbash",
    unifiedTool: "pressmake_asset",
    action: "generate_kitbash",
    permission: "workspace_write",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "asset_slot",
    idempotent: true,
    longRunning: true,
    description: "Generate parametric Blender 4.0+ multi-material kitbash .glb.",
    unifiedActionDoc: "`generate_kitbash` (legacy draft only, never a realistic hero or street. Use run_blender_asset_job / compile_environment_asset)",
    legacyDescription:
      "Legacy drafts only. For realistic heroes and streets use unified run_blender_asset_job / compile_environment_asset. Generate a custom-seeded multi-material Blender 4.0+ kitbash .glb (city-pack, coastal-pack, hero-coupe, landmark-arch) with baked _SMOOTH_NORMAL and grounded Y=0 / -Z forward pivot directly into the workspace.",
    inputSchema: {
      type: "object",
      properties: {
        recipe: { type: "string", enum: [...KITBASH_RECIPES], description: "generate_kitbash: Blender kitbash recipe.", validationMessage: "Unsupported kitbash recipe" },
        outputPath: { type: "string", description: "Workspace-relative tracked .glb output path." },
        seed: { type: "integer", minimum: 0, maximum: 1_000_000 },
        palette: { type: "string", description: "generate_kitbash: use cyberpunk-noir, neon, tokyo, urban or realistic for steel trusses, golden-coast for coastal stone. Unknown themes fail." },
        timeoutMs: { type: "number", description: "generate_kitbash / blend_to_glb: timeout in ms." },
      },
      required: ["recipe", "outputPath"],
    },
    resultSchema: makeResultSchema("JSON receipt of generated Blender kitbash GLB path and inspection summary."),
  },
  {
    operationId: "asset.materialize_art_kit",
    unifiedTool: "pressmake_asset",
    action: "materialize_art_kit",
    permission: "workspace_write",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "asset_slot",
    idempotent: true,
    longRunning: false,
    description: "Copy requested offline Art Kit files into workspace.",
    unifiedActionDoc: "`materialize_art_kit` (copy requested offline Art Kit IDs into workspace)",
    legacyDescription:
      "Copy ONLY requested asset IDs from Press Make's verified offline Art Kit into assets/art-kit/.",
    inputSchema: {
      type: "object",
      properties: {
        assetIds: {
          type: "array",
          minItems: 1,
          maxItems: 24,
          items: { type: "string" },
          description: "materialize_art_kit: exact asset IDs from pressmake_context(action='art_kit_list').",
        },
        targetSubdir: { type: "string", description: "materialize_art_kit: target directory (default assets/art-kit)." },
      },
      required: ["assetIds"],
    },
    resultSchema: makeResultSchema("JSON list of materialized offline Art Kit workspace paths and hashes."),
  },
  {
    operationId: "asset.process_3d_actor",
    unifiedTool: "pressmake_asset",
    action: "process_3d_actor",
    permission: "workspace_write",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "asset_slot",
    idempotent: true,
    longRunning: true,
    description:
      "Normalize/optimize/auto-rig .glb actor and emit .actor.json (preserves full 100k hero / 50k standard detail by default; omit maxTriangles unless explicitly down-capping).",
    unifiedActionDoc:
      "`process_3d_actor` (normalize/optimize/auto-rig .glb + emit .actor.json; preserves 100k hero / 50k standard tris by default—omit maxTriangles to avoid destructive decimation)",
    legacyDescription:
      "Normalize and optimize a workspace 3D .glb asset (preserving full 100k hero / 50k standard geometry by default) and emit a verified .actor.json contract sidecar.",
    inputSchema: {
      type: "object",
      properties: {
        inputPath: { type: "string", description: "Workspace-relative source .glb path." },
        outputPath: { type: "string", description: "Workspace-relative runtime .glb output path." },
        actorId: { type: "string", description: "process_3d_actor: semantic actor identifier." },
        role: { type: "string", enum: ["humanoid_actor", "creature_actor", "vehicle_prop", "environment_prop"] },
        ...modelTierProperties,
        stylePreset: { type: "string", enum: ["pbr", "cel-stylized"] },
        styleMode: { type: "string", enum: ["stylized-cel", "unbound-neon", "pbr"] },
        bakeSmoothNormals: { type: "boolean" },
        targetHeightMeters: { type: "number" },
        maxTriangles: {
          type: "integer",
          minimum: 100,
          maximum: 300000,
          description:
            "process_3d_actor: optional explicit triangle cap override (compatible alias of maxGameTriangles). Omit to preserve full tier fidelity (100,000 hero / 50,000 standard) without decimation.",
        },
        maxGameTriangles: {
          type: "integer",
          minimum: 100,
          maximum: 300000,
          description:
            "process_3d_actor: optional explicit triangle cap override (compatible alias of maxTriangles). Omit to preserve full tier fidelity (100,000 hero / 50,000 standard) without decimation.",
        },
        maxTextureDimension: maxTextureDimensionProperty,
        textureEncoding: { type: "string", enum: ["webp", "preserve"] },
        preserveOriginalGeometry: { type: "boolean" },
        draco: { type: "boolean", description: "process_3d_actor: enable/disable Draco mesh compression (default true for runtime derivations)." },
        detachWheels: { type: "boolean", description: "process_3d_actor: enable/disable automatic zero-Blender wheel separation for vehicle_prop (default true)." },
        autoRig: { type: "boolean" },
        posePreset: { type: "string", enum: ["a-pose", "t-pose"], description: "Humanoid pose preset (defaults to T-pose for Voxa3D text-to-3D humanoid generation; supports T-pose/A-pose for zero-Blender local auto-rigging)." },
        facingYawDeg: { type: "number", description: "process_3d_actor: optional front-facing yaw override in degrees." },
        landmarkOverrides: {
          type: "object",
          additionalProperties: true,
          description: "process_3d_actor: optional 13-pin landmark overrides for local humanoid auto-rigging.",
        },
      },
      required: ["inputPath"],
    },
    resultSchema: makeResultSchema("JSON receipt with normalized runtime GLB path, actor contract sidecar, and triangle/texture budgets."),
  },
  {
    operationId: "asset.blend_to_glb",
    unifiedTool: "pressmake_asset",
    action: "blend_to_glb",
    permission: "workspace_write",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "asset_slot",
    idempotent: true,
    longRunning: true,
    description: "Convert workspace .blend to .glb via Blender 4.0+.",
    unifiedActionDoc: "`blend_to_glb` (convert workspace .blend to .glb via Blender 4.0+)",
    legacyDescription:
      "Safely convert a workspace .blend source file into a verified self-contained .glb via local Blender 4.0+ CLI.",
    inputSchema: {
      type: "object",
      properties: {
        inputPath: { type: "string", description: "Workspace-relative .blend path." },
        outputPath: { type: "string", description: "Workspace-relative .glb output path." },
        timeoutMs: { type: "number" },
      },
      required: ["inputPath", "outputPath"],
    },
    resultSchema: makeResultSchema("JSON receipt of converted GLB path, byte length, and inspection summary."),
  },
  {
    operationId: "asset.create_vfx_recipe",
    unifiedTool: "pressmake_asset",
    action: "create_vfx_recipe",
    permission: "workspace_write",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "three-3d",
    impactScope: "asset_slot",
    idempotent: true,
    longRunning: false,
    description:
      "Validate, sanitize, write a custom 3D GPU VFX recipe (src/vfx/<id>.vfx.json), and optionally render a daylight/dark self-check preview.",
    unifiedActionDoc:
      "`create_vfx_recipe` (validate/sanitize custom 3D GPU VFX recipe to src/vfx/<id>.vfx.json with optional daylight/dark preview)",
    inputSchema: {
      type: "object",
      properties: {
        recipe: {
          type: "object",
          additionalProperties: true,
          description:
            "create_vfx_recipe: declarative VfxRecipeDocument (schemaVersion: 1, id, name, basePreset? or layers[], optional paths[], palette, surfaceMode).",
        },
        outputPath: {
          type: "string",
          maxLength: 1024,
          description:
            'create_vfx_recipe: optional workspace-relative .vfx.json path (default: "src/vfx/<id>.vfx.json").',
        },
        surfaceMode: {
          type: "string",
          enum: ["daylight", "dark"],
          description:
            'create_vfx_recipe: target lighting surface profile ("daylight" default or "dark").',
        },
        preview: {
          type: "boolean",
          description:
            "create_vfx_recipe: render optional WebGL2 preview & pixel health report when host preview hook is enabled (default: true).",
        },
      },
      required: ["recipe"],
    },
    resultSchema: makeResultSchema(
      "JSON receipt with recipeId, outputPath, sanitizer warnings, budgetSummary, and optional preview pixel health metrics.",
      {
        recipeId: { type: "string" },
        outputPath: { type: "string" },
        warnings: { type: "array", items: { type: "string" } },
      },
    ),
  },
  {
    operationId: "asset.generate_image",
    unifiedTool: "pressmake_asset",
    action: "generate_image",
    permission: "external_media",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "asset_slot",
    idempotent: true,
    longRunning: true,
    requiredCallback: "generateImage",
    description: "Generate 2D sprite/tile/background via configured image provider.",
    unifiedActionDoc:
      "`generate_image` (generate 2D sprite/tile/background via configured image provider; supports waitSeconds 0..90, default 15s—pass 0 to batch in background)",
    legacyDescription:
      "Generate a 2D game sprite, icon, tile, or background via the configured image provider. The project's Art Style Bible applies by default. Set ignoreArtDirection=true to opt out. When transparentBackground=true on PNG output, applies alpha background removal.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Visual description for the asset." },
        slotId: { type: "string", description: "generate_image: existing manifest slot ID." },
        assetKind: { type: "string", enum: ["sprite", "spritesheet", "background", "poster"] },
        outputPath: { type: "string", description: "Workspace-relative image path (.png/.jpg/.jpeg/.webp)." },
        operationId: mediaOperationProperty,
        waitSeconds: mediaWaitSecondsProperty,
        providerId: { type: "string" },
        modelId: { type: "string" },
        aspectRatio: { type: "string", enum: ["1:1", "16:9", "9:16", "4:3", "3:4"] },
        transparentBackground: { type: "boolean" },
        ignoreArtDirection: { type: "boolean" },
        referencePaths: { type: "array", maxItems: 6, items: { type: "string" } },
      },
      required: ["prompt", "outputPath"],
    },
    resultSchema: makeResultSchema("JSON media operation outcome (completed/pending/failed), operationId, outputPath, and hash.", {
      operationId: { type: "string" },
      outcome: mediaOutcomeProperty,
      kind: { type: "string" },
    }),
  },
  {
    operationId: "asset.generate_ui_skin",
    unifiedTool: "pressmake_asset",
    action: "generate_ui_skin",
    permission: "external_media",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "asset_slot",
    idempotent: true,
    longRunning: true,
    requiredCallback: "generateImage",
    description:
      "Generate a cohesive 2-asset Game UI skin (transparent Crest/Emblem PNG + 9-slice validated Panel/Frame PNG + descriptor JSON) with safe ornament-only fallback.",
    unifiedActionDoc:
      "`generate_ui_skin` (generate 2-asset UI skin pair: alpha-cleaned emblem + 9-slice validated frame + descriptor JSON; safe ornament-only fallback when frame fails 9-slice checks)",
    inputSchema: {
      type: "object",
      properties: {
        prompt: {
          type: "string",
          description: "generate_ui_skin: visual theme, material, and mood description for the 2-asset UI skin.",
        },
        palette: { type: "string", description: "generate_ui_skin: optional palette summary." },
        motif: {
          type: "string",
          description: "generate_ui_skin: optional shape motif (chamfer, ink-seal, tactical-bracket, rounded-craft, editorial).",
        },
        emblemPath: {
          type: "string",
          description: 'generate_ui_skin: workspace-relative PNG output path for emblem (default: "assets/ui/skin-emblem.png").',
        },
        framePath: {
          type: "string",
          description: 'generate_ui_skin: workspace-relative PNG output path for 9-slice frame (default: "assets/ui/skin-frame.png").',
        },
        descriptorPath: {
          type: "string",
          description: 'generate_ui_skin: workspace-relative JSON output path for validated bundle descriptor (default: "assets/ui/ui-skin.descriptor.json").',
        },
        emblemSlotId: { type: "string", description: 'generate_ui_skin: manifest slot ID for emblem (default: "ui-skin-emblem").' },
        frameSlotId: { type: "string", description: 'generate_ui_skin: manifest slot ID for frame (default: "ui-skin-frame").' },
        dpr: { type: "number", minimum: 1, maximum: 4, description: "generate_ui_skin: authoring device pixel ratio (default: 2)." },
        insets: {
          type: "object",
          description: "generate_ui_skin: optional explicit 9-slice insets { top, right, bottom, left } in source pixels.",
          properties: {
            top: { type: "integer", minimum: 1 },
            right: { type: "integer", minimum: 1 },
            bottom: { type: "integer", minimum: 1 },
            left: { type: "integer", minimum: 1 },
          },
          required: ["top", "right", "bottom", "left"],
        },
        edgeMode: { type: "string", enum: ["stretch", "repeat", "round"] },
        updateManifest: { type: "boolean", description: "generate_ui_skin: upsert emblem & frame slots in src/assets.manifest.json (default: true)." },
        operationId: mediaOperationProperty,
        waitSeconds: mediaWaitSecondsProperty,
        providerId: { type: "string" },
        modelId: { type: "string" },
        ignoreArtDirection: { type: "boolean" },
      },
      required: ["prompt"],
    },
    resultSchema: makeResultSchema(
      "JSON 2-asset UI skin result with final-PNG SHA-256 digests, validated descriptor, and frameRenderMode (nine-slice or ornament-only).",
      {
        operationId: { type: "string" },
        outcome: { type: "string" },
        frameRenderMode: { type: "string", enum: ["nine-slice", "ornament-only"] },
      },
    ),
  },
  {
    operationId: "asset.generate_3d_model",
    unifiedTool: "pressmake_asset",
    action: "generate_3d_model",
    permission: "external_media",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "asset_slot",
    idempotent: true,
    longRunning: true,
    requiredCallback: "generateModel3d",
    description:
      "Queue PBR .glb 3D model generation in host background. For Voxa3D text requests without referencePath, automatically generates a clean 3D studio concept reference image first (frontal T-pose for characters, clean 3/4 view with empty cockpit for open-cockpit vehicles, clean 3/4 showcase for props, inheriting the project Art Style Bible) whenever an image model is configured, then runs Voxa3D image-to-3D.",
    unifiedActionDoc:
      "`generate_3d_model` (queue PBR .glb 3D model in host background; when targeting Voxa3D with text and an image model is configured, automatically generates a 3D studio reference image first—frontal T-pose for characters, clean 3/4 empty-cockpit view for separate vehicles—then runs Voxa3D image-to-3D; defaults to waitSeconds=0 so you can write code immediately and collect later via resume_media)",
    legacyDescription:
      "Generate a PBR glTF 2.0 binary (.glb) 3D model via the configured 3D provider with durable host-managed background execution. For Voxa3D text requests without referencePath, automatically generates a studio concept reference image first when an image model is configured, then runs image-to-3D.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Visual description for the asset. For separate vehicle + driver assets, describe the open-cockpit vehicle (with empty cockpit) and the humanoid driver (with assetProfile: 'animated-humanoid', posePreset: 't-pose', rig: true) in two separate calls." },
        outputPath: { type: "string", description: "Workspace-relative .glb output path." },
        operationId: mediaOperationProperty,
        waitSeconds: mediaWaitSecondsProperty,
        providerId: { type: "string" },
        modelId: { type: "string" },
        mode: { type: "string", enum: ["text-to-3d", "image-to-3d"] },
        referencePath: { type: "string", description: "generate_3d_model: workspace-relative reference image path. When omitted on Voxa3D text requests and an image model is configured, the host automatically generates a 3D concept reference image first." },
        skipReferenceImage: { type: "boolean", description: "Optional override to skip automatic concept reference image generation on Voxa3D and call text-to-3d directly (defaults to false)." },
        targetPolycount: {
          type: "integer",
          minimum: 100,
          maximum: 300000,
          description: "Optional target triangle count (defaults to 100,000 for hero/articulated-vehicle and 50,000 for standard assets).",
        },
        assetProfile: assetProfileProperty,
        ...modelTierProperties,
        maxTextureDimension: maxTextureDimensionProperty,
        posePreset: { type: "string", enum: ["a-pose", "t-pose"], description: "Humanoid pose preset (defaults to symmetric frontal T-pose for Voxa3D reference-image-first and text-to-3D humanoid generation; supports T-pose/A-pose for cloud and local auto-rigging)." },
        maxGameTriangles: {
          type: "integer",
          minimum: 100,
          maximum: 300000,
          description: "Optional explicit runtime triangle cap override; omit to keep full tier fidelity (100,000 hero / 50,000 standard).",
        },
        assetUsage: { type: "string", enum: ["realtime", "source"] },
        texture: { type: "boolean" },
        pbr: { type: "boolean" },
        rig: { type: "boolean", description: "Request cloud auto-rigging and animation generation when supported by the provider (Voxa3D/Tripo/Meshy); automatically falls back to zero-Blender local auto-rigging if unavailable." },
        animationPreset: { type: "string", description: "Optional single cloud animation preset (e.g. idle, walk, run, wave, combat_idle)." },
        animationPresets: {
          type: "array",
          minItems: 1,
          maxItems: 10,
          items: { type: "string" },
          description: "Optional list of cloud animation presets (Voxa3D defaults to [idle, walk, run] when rig=true and caps at 5 clips).",
        },
        animationActions: {
          type: "object",
          additionalProperties: { anyOf: [{ type: "integer", minimum: 0 }, { type: "string" }] },
          description: "Optional semantic slot -> preset or 'prompt:<description>' map (e.g. { idle: 'idle', move: 'walk', light: 'prompt:fast horizontal sword slash' }).",
        },
        animationPrompts: {
          type: "array",
          minItems: 1,
          maxItems: 5,
          items: {
            type: "object",
            properties: {
              clipName: { type: "string", minLength: 1, maxLength: 64 },
              prompt: { type: "string", minLength: 1, maxLength: 1024 },
            },
            required: ["clipName", "prompt"],
            additionalProperties: false,
          },
          description: "Optional custom natural-language motion clips for Voxa3D animate_model (max 5 clips per character to control credit cost).",
        },
        animationInPlace: { type: "boolean", description: "Request in-place locomotion animations when supported." },
      },
      required: ["prompt", "outputPath"],
    },
    resultSchema: makeResultSchema("JSON durable 3D media job receipt (operationId, outcome, outputPath, polycount, generationMode, referenceImagePath).", {
      operationId: { type: "string" },
      outcome: mediaOutcomeProperty,
      kind: { type: "string" },
      generationMode: { type: "string" },
      referenceImageSource: { type: "string" },
      referenceImagePath: { type: "string" },
      referenceImageProvider: { type: "string" },
      referenceImageModel: { type: "string" },
      referenceImageWarning: { type: "string" },
    }),
  },
  {
    operationId: "asset.resume_media",
    unifiedTool: "pressmake_asset",
    action: "resume_media",
    permission: "external_media",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "asset_slot",
    idempotent: true,
    longRunning: true,
    requiredCallback: "resumeMediaOperation",
    description: "Collect or check a durable background media operation.",
    unifiedActionDoc:
      "`resume_media` (collect or check a background media operation by operationId/kind/outputPath; defaults to waitSeconds=0 for instant collect/peek, or up to 90s when waiting)",
    legacyDescription:
      "Check status, wait (optional waitSeconds 0..90, default 0), or collect a background/recorded media operation by operation ID and write verified bytes to the candidate workspace.",
    inputSchema: {
      type: "object",
      properties: {
        operationId: mediaOperationProperty,
        kind: {
          type: "string",
          enum: [...MediaOperationKindSchema.options],
          description: "resume_media kind (image|speech|sfx|music|model3d).",
        },
        waitSeconds: mediaWaitSecondsProperty,
        assetProfile: assetProfileProperty,
        ...modelTierProperties,
        maxTextureDimension: maxTextureDimensionProperty,
        assetUsage: { type: "string", enum: ["realtime", "source"] },
        maxGameTriangles: { type: "integer", minimum: 100, maximum: 300000 },
        outputPath: { type: "string", description: "Workspace-relative path matching the media format." },
      },
      required: ["operationId", "kind", "outputPath"],
    },
    resultSchema: makeResultSchema("JSON status/collection receipt for durable background media operation.", {
      operationId: { type: "string" },
      outcome: mediaOutcomeProperty,
      kind: { type: "string" },
    }),
  },

  // --- pressmake_audio (4 operations) ---
  {
    operationId: "audio.procedural",
    unifiedTool: "pressmake_audio",
    action: "procedural",
    permission: "workspace_write",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "asset_slot",
    idempotent: true,
    longRunning: false,
    description: "Generate deterministic 16-bit PCM WAV SFX/BGM.",
    unifiedActionDoc: "`procedural` (deterministic 16-bit PCM WAV SFX/BGM using preset + outputPath)",
    legacyDescription:
      "Synthesize a deterministic Web-ready 16-bit PCM WAV sound effect or looping BGM into the candidate workspace.",
    inputSchema: {
      type: "object",
      properties: {
        outputPath: { type: "string", description: "Workspace-relative .wav output path." },
        preset: { type: "string", enum: [...AUDIO_PRESETS], description: "procedural / sfx: audio synthesis preset.", validationMessage: "Unknown audio preset" },
        durationSec: { type: "number", description: "Target duration in seconds." },
        frequencyHz: { type: "number", description: "procedural: base frequency in Hz." },
        volume: { type: "number", description: "procedural: output gain." },
        seed: { type: "number", description: "procedural: deterministic synthesis seed." },
      },
      required: ["preset", "outputPath"],
    },
    resultSchema: makeResultSchema("JSON receipt of generated WAV outputPath, sampleRate, and durationSec."),
  },
  {
    operationId: "audio.sfx",
    unifiedTool: "pressmake_audio",
    action: "sfx",
    permission: "external_media",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "asset_slot",
    idempotent: true,
    longRunning: true,
    requiredCallback: "generateSfx",
    description: "Generate AI sound effect via configured audio provider.",
    unifiedActionDoc: "`sfx` (AI sound effect generation; default waitSeconds=15, pass 0 for background)",
    legacyDescription:
      "Generate a high-fidelity Web-ready game sound effect via the configured SFX provider.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "sfx / music: sound effect or music description." },
        outputPath: {
          type: "string",
          description:
            "Workspace-relative .mp3, .wav, .ogg, .flac, or .m4a output path (prefer .mp3 for ElevenLabs; resume_media auto-aligns extension to returned format).",
        },
        operationId: mediaOperationProperty,
        waitSeconds: mediaWaitSecondsProperty,
        providerId: { type: "string" },
        modelId: { type: "string" },
        durationSec: { type: "number", minimum: 0.5, maximum: 30, description: "Target SFX duration in seconds (0.5–30s)." },
        promptInfluence: { type: "number", minimum: 0, maximum: 1 },
        loop: { type: "boolean" },
        preset: { type: "string", enum: [...AUDIO_PRESETS] },
      },
      required: ["prompt", "outputPath"],
    },
    resultSchema: makeResultSchema("JSON SFX media operation receipt (operationId, outcome, outputPath, durationSec).", {
      operationId: { type: "string" },
      outcome: { type: "string" },
    }),
  },
  {
    operationId: "audio.music",
    unifiedTool: "pressmake_audio",
    action: "music",
    permission: "external_media",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "asset_slot",
    idempotent: true,
    longRunning: true,
    requiredCallback: "generateMusic",
    description: "Generate AI background music track.",
    unifiedActionDoc: "`music` (AI background music track; default waitSeconds=5, runs in background if slower)",
    legacyDescription:
      "Generate a Web-ready background music track via the configured Music provider.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "sfx / music: sound effect or music description." },
        outputPath: {
          type: "string",
          description:
            "Workspace-relative .mp3, .wav, .ogg, .flac, or .m4a output path (prefer .mp3 for ElevenLabs; resume_media auto-aligns extension to returned format).",
        },
        operationId: mediaOperationProperty,
        waitSeconds: mediaWaitSecondsProperty,
        providerId: { type: "string" },
        modelId: { type: "string" },
        durationSec: { type: "number", minimum: 3, maximum: 180, description: "Target music duration in seconds (3–180s)." },
        instrumental: { type: "boolean" },
        loop: { type: "boolean" },
      },
      required: ["prompt", "outputPath"],
    },
    resultSchema: makeResultSchema("JSON music media operation receipt (operationId, outcome, outputPath, durationSec).", {
      operationId: { type: "string" },
      outcome: { type: "string" },
    }),
  },
  {
    operationId: "audio.tts",
    unifiedTool: "pressmake_audio",
    action: "tts",
    permission: "external_media",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "asset_slot",
    idempotent: true,
    longRunning: true,
    requiredCallback: "generateTts",
    description: "Synthesize voiceover/dialogue speech.",
    unifiedActionDoc: "`tts` (voiceover/dialogue speech synthesis; default waitSeconds=15, pass 0 for background)",
    legacyDescription:
      "Synthesize natural voiceover, character dialogue, or announcer lines as a Web-ready .wav or .mp3 audio file via the configured speech provider.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "tts: spoken script text (1-4000 chars)." },
        outputPath: { type: "string", description: "Workspace-relative .wav or .mp3 output path (resume_media auto-aligns extension to returned format)." },
        operationId: mediaOperationProperty,
        waitSeconds: mediaWaitSecondsProperty,
        providerId: { type: "string" },
        modelId: { type: "string" },
        model: { type: "string", description: "tts: alias for modelId." },
        voice: { type: "string", description: "tts: provider voice name." },
        stylePrompt: { type: "string", description: "tts: performance tone or delivery direction." },
        speakers: {
          type: "array",
          maxItems: 4,
          items: {
            type: "object",
            properties: {
              label: { type: "string" },
              voice: { type: "string" },
            },
            required: ["label", "voice"],
          },
        },
      },
      required: ["text", "outputPath"],
    },
    resultSchema: makeResultSchema("JSON speech synthesis receipt (operationId, outcome, outputPath, voice).", {
      operationId: { type: "string" },
      outcome: { type: "string" },
    }),
  },

  // --- pressmake_tuning ---
  {
    operationId: "tuning.update",
    unifiedTool: "pressmake_tuning",
    permission: "workspace_write",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "declared_param",
    idempotent: true,
    longRunning: false,
    description:
      "Atomically update numeric/boolean gameplay tuning values in src/config.json with schema range and step validation.",
    legacyDescription:
      "Atomically update numeric/boolean values in src/config.json with range & step validation.",
    inputSchema: {
      type: "object",
      properties: {
        patch: {
          type: "object",
          additionalProperties: true,
          description: "Key-value patch for src/config.json values.",
        },
      },
      required: ["patch"],
    },
    resultSchema: makeResultSchema("Confirmation text listing updated src/config.json tuning keys."),
  },

  {
    operationId: "tuning.record_direction",
    unifiedTool: "pressmake_tuning",
    action: "record_direction",
    permission: "workspace_write",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "unknown",
    idempotent: true,
    longRunning: false,
    description: "record_direction merges revisable play choices into design-constraints.json.",
    unifiedActionDoc: "Patch only changed fields in {coreLoop,playDirection:{aim,chosen,over,keep,keyFrame?,implementation?:{simulation,presentation,reset},compare?}}. Short strings (1–240). Set compare to null to withdraw a trial. No creator permissions or locks.",
    inputSchema: {
      type: "object",
      properties: { patch: { type: "object", additionalProperties: true } },
      required: ["patch"],
    },
    resultSchema: makeResultSchema("Current author direction after merging the patch."),
  },

  // --- pressmake_verify (3 operations) ---
  {
    operationId: "verify.playtest_candidate",
    unifiedTool: "pressmake_verify",
    action: "playtest_candidate",
    permission: "verification",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "verification",
    idempotent: true,
    longRunning: true,
    requiredCallback: "playtestCandidate",
    description: "Build and run authoritative Chromium playtest gate.",
    unifiedActionDoc:
      "`playtest_candidate` (authoritative build + Chromium playtest gate returning assertions, console/page errors, and original screenshots by default. For the full project profile omit `viewports`. Subsets diagnose only.)",
    legacyDescription:
      "Build and run Press Make's authoritative Playtest gate on the current candidate game, returning exact promotion gate reasons, page/console errors, assertion results, and original rendered screenshots by default.",
    inputSchema: {
      type: "object",
      properties: {
        ...screenshotProperties,
        seed: { type: "number", description: "Optional deterministic seed (omit for canonical defaultSeed)." },
        sceneId: { type: "string", description: "Optional target scene ID." },
        gameplayCheck: {
          type: "string",
          description: "JSON string {experienceProbe?,gameplayRule}. Use contrast with exact creator quote, path, expected and metric, or pending/open. Only for explicit creator changes use replaceRule:true with both checks. Confirmation before replay.",
        },
        roundCheck: {
          type: "string",
          description: "Optional JSON string for action frames and ending. See describe_action.",
        },
        viewports: {
          type: "array",
          minItems: 1,
          items: { type: "string", enum: [...ViewportIdSchema.options] },
          description:
            "playtest_candidate: optional viewport subset for diagnosis (omit for final check to run the full trusted project profile).",
        },
      },
    },
    resultSchema: makeResultSchema("Playtest gate summary with assertion results, console errors, and optional screenshot images."),
  },
  {
    operationId: "verify.play_session",
    unifiedTool: "pressmake_verify",
    action: "play_session",
    permission: "verification",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "verification",
    idempotent: false,
    longRunning: true,
    requiredCallback: "playSession",
    description: "Stateful browser playtest. Use chord for timed keyboard and mouse overlap, and samples to check each control's effect and release.",
    unifiedActionDoc:
      "`play_session` (diagnosis only. Pass sessionAction='open'|'act'|'inspect'|'capture'|'close'. Native key frames, failedStep and firstError included). Test simultaneous controls with chord, MouseLeft/MouseRight/MouseMiddle and key codes, at, downMs/upMs and samples. Set includeScreenshot=false for text-only open, act or inspect replies.",
    legacyDescription:
      "Run a stateful multi-turn Chromium playtest session on the candidate workspace (`open` -> `act` -> `inspect` -> `capture` -> `close`). Test simultaneous controls with chord, MouseLeft/MouseRight/MouseMiddle and key codes, at, downMs/upMs and samples. Set includeScreenshot=false for text-only open, act or inspect replies.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        sessionAction: {
          type: "string",
          enum: ["open", "act", "inspect", "capture", "close"],
          description: "play_session lifecycle action (required when action='play_session').",
        },
        ...playSessionSharedProps,
      },
      required: ["sessionAction"],
    },
    resultSchema: makeResultSchema("Session identity, viewport, snapshot, failedStep, firstError, frame dimensions and native image attachments."),
  },
  {
    operationId: "verify.simulate",
    unifiedTool: "pressmake_verify",
    action: "simulate",
    permission: "verification",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "verification",
    idempotent: true,
    longRunning: true,
    requiredCallback: "simulateGame",
    description: "Same-seed idle and active runs with first feedback, state divergence, frame intervals and matching candidate deltas.",
    unifiedActionDoc: "`simulate` (compare the same inputs with idle and prior candidates by seed and viewport)",
    legacyDescription:
      "Build the current candidate in isolation and compare idle and active gameplay across seeds. Returns observed scenarios, input divergence, and score summaries.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        seeds: {
          type: "array",
          minItems: 1,
          maxItems: 10,
          uniqueItems: true,
          items: { type: "integer", minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER },
        },
        sceneId: { type: "string", minLength: 1, maxLength: 128 },
        durationMsPerSeed: { type: "integer", minimum: 200, maximum: 15_000 },
        strategies: {
          type: "array",
          minItems: 1,
          maxItems: 3,
          uniqueItems: true,
          items: { type: "string", enum: [...SimulationStrategySchema.options] },
        },
      },
    },
    resultSchema: makeResultSchema("JSON multi-seed idle vs active simulation metrics and divergence report."),
  },

  // --- pressmake_plan (2 plan-mode read-only operations) ---
  {
    operationId: "plan.ask_questionnaire",
    unifiedTool: "pressmake_plan",
    action: "ask_questionnaire",
    permission: "plan_workflow",
    readOnly: true,
    allowedInModes: ["plan"],
    engineConstraint: "all",
    impactScope: "plan",
    idempotent: false,
    longRunning: false,
    description: "Ask 1-3 crisp multiple-choice questions during planning.",
    unifiedActionDoc: "`ask_questionnaire` (ask 1-3 crisp multiple-choice questions before finalizing a plan)",
    legacyDescription:
      "Ask the creator 1-3 crisp multiple-choice questions to resolve major gameplay or art direction choices before finalizing a plan.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Questionnaire or execution plan title." },
        questions: {
          type: "array",
          minItems: 1,
          maxItems: 3,
          description: "ask_questionnaire: 1-3 multiple-choice questions.",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              question: { type: "string" },
              options: { type: "array", items: { type: "string" }, minItems: 2, maxItems: 6 },
              multiSelect: { type: "boolean" },
            },
            required: ["id", "question", "options"],
          },
        },
      },
      required: ["questions"],
    },
    resultSchema: makeResultSchema("Confirmation that structured planning questionnaire was captured for creator input."),
  },
  {
    operationId: "plan.submit_plan",
    unifiedTool: "pressmake_plan",
    action: "submit_plan",
    permission: "plan_workflow",
    readOnly: true,
    allowedInModes: ["plan"],
    engineConstraint: "all",
    impactScope: "plan",
    idempotent: false,
    longRunning: false,
    description: "Submit structured revision-bound execution plan for creator approval.",
    unifiedActionDoc:
      "`submit_plan` (submit a structured revision-bound execution plan; populate directorSpec thoroughly for new games or major redesigns)",
    legacyDescription:
      "Submit a structured, step-by-step execution plan bound to the current project revision for creator approval before any files are modified. Whenever planning a new game or major visual/gameplay redesign, populate directorSpec thoroughly (opening shot, palette & lighting, landmarks & ambient life, distinct silhouettes & hero back details, feel/physics & secondary motion, module contract, and game-specific verification checklist) with no artificial length cap.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Questionnaire or execution plan title." },
        summary: { type: "string", description: "submit_plan: concise execution plan summary." },
        directorSpec: {
          type: "object",
          description:
            "submit_plan: Game Director Production Specification (openingShot, paletteAndLighting, landmarksAndLife, distinctSilhouettes, feelAndSecondaryMotion, moduleContract, verificationChecklist).",
          properties: {
            openingShot: { type: "string" },
            paletteAndLighting: { type: "string" },
            landmarksAndLife: { type: "array", items: { type: "string" } },
            distinctSilhouettes: { type: "array", items: { type: "string" } },
            feelAndSecondaryMotion: { type: "string" },
            moduleContract: { type: "string" },
            verificationChecklist: { type: "array", items: { type: "string" } },
          },
        },
        steps: {
          type: "array",
          minItems: 1,
          maxItems: 16,
          description: "submit_plan: ordered implementation steps.",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              title: { type: "string" },
              detail: { type: "string" },
            },
            required: ["id", "title", "detail"],
          },
        },
      },
      required: ["title", "summary", "steps"],
    },
    resultSchema: makeResultSchema("Confirmation that revision-bound execution plan was submitted for creator approval."),
  },

  // --- pressmake_godot (3 optional engine plugin operations) ---
  {
    operationId: "godot.status",
    unifiedTool: "pressmake_godot",
    action: "status",
    permission: "engine_plugin",
    readOnly: true,
    allowedInModes: ["execute", "plan"],
    engineConstraint: "godot-4",
    impactScope: "read_only",
    idempotent: true,
    longRunning: false,
    description: "Inspect Godot 4.3+ binary and Web export template readiness.",
    unifiedActionDoc: "`status` (inspect installed Godot 4.3+ binary, version, and Web export template readiness)",
    legacyDescription: "Inspect installed Godot 4.3+ executable, version, diagnostics, and Web export template readiness.",
    inputSchema: { type: "object", properties: {} },
    resultSchema: makeResultSchema("JSON Godot 4 binary availability, version, and export template status."),
  },
  {
    operationId: "godot.run_headless",
    unifiedTool: "pressmake_godot",
    action: "run_headless",
    permission: "engine_plugin",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "godot-4",
    impactScope: "verification",
    idempotent: true,
    longRunning: true,
    description: "Run Godot 4 project headless for GDScript parse/runtime verification.",
    unifiedActionDoc: "`run_headless` (run candidate project headless to catch GDScript parse/runtime errors)",
    legacyDescription:
      "Run the candidate Godot 4 project headless (--headless --quit-after N) to catch GDScript parse/runtime errors.",
    inputSchema: {
      type: "object",
      properties: {
        quitAfterFrames: { type: "number", description: "run_headless: bounded frame count (1..180)." },
        timeoutMs: { type: "number", description: "run_headless / export_web: timeout in ms." },
      },
    },
    resultSchema: makeResultSchema("JSON headless Godot run exit status, frame count, and captured stderr/errors."),
  },
  {
    operationId: "godot.export_web",
    unifiedTool: "pressmake_godot",
    action: "export_web",
    permission: "engine_plugin",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "godot-4",
    impactScope: "verification",
    idempotent: true,
    longRunning: true,
    requiredCallback: "godot.exportWeb",
    description: "Run isolated Godot 4 single-threaded Web export verification.",
    unifiedActionDoc: "`export_web` (run isolated Godot 4 single-threaded Web export verification check)",
    legacyDescription: "Run an isolated Godot 4 single-threaded Web export verification check on the candidate project.",
    inputSchema: {
      type: "object",
      properties: {
        timeoutMs: { type: "number", description: "run_headless / export_web: timeout in ms." },
      },
    },
    resultSchema: makeResultSchema("JSON Godot 4 Web export verification result and emitted files."),
  },
];

export function createDefaultOperationRegistry(): OperationRegistry {
  const registry = new OperationRegistry();
  for (const op of CANONICAL_CORE_OPERATIONS) {
    registry.register(op);
  }
  return registry;
}

export const DEFAULT_OPERATION_REGISTRY: OperationRegistry = createDefaultOperationRegistry().seal();

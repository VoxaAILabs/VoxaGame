import { z } from "zod";
import {
  InputActionTraceSchema,
  ReplayMilestoneKindSchema,
  SafeNonNegativeIntSchema,
  canonicalJson,
  isValidSha256Hex,
  type InputActionTrace,
  type ReplayMilestoneKind,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { isVerificationEvidenceSealValid } from "./evidence-auth.js";

const FORBIDDEN_PATH_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

// --- Six Canonical Verification Milestones (Blueprint §2.5 & ADR-004) ---

export const VERIFICATION_MILESTONE_KINDS = [
  "first_impression",
  "core_action",
  "intentional_error",
  "success",
  "failure_recovery",
  "restart_continue",
] as const;

export const VerificationMilestoneKindSchema = z.enum(VERIFICATION_MILESTONE_KINDS);
export type VerificationMilestoneKind = z.infer<typeof VerificationMilestoneKindSchema>;

const REPLAY_TO_VERIFICATION_MILESTONE: Readonly<Record<ReplayMilestoneKind, VerificationMilestoneKind>> = {
  initial: "first_impression",
  core_action: "core_action",
  failure: "intentional_error",
  success: "success",
  error_recovery: "failure_recovery",
  restart: "restart_continue",
  custom: "core_action",
};

const VERIFICATION_TO_REPLAY_MILESTONE: Readonly<Record<VerificationMilestoneKind, ReplayMilestoneKind>> = {
  first_impression: "initial",
  core_action: "core_action",
  intentional_error: "failure",
  success: "success",
  failure_recovery: "error_recovery",
  restart_continue: "restart",
};

export function toVerificationMilestoneKind(kind: ReplayMilestoneKind): VerificationMilestoneKind {
  return REPLAY_TO_VERIFICATION_MILESTONE[kind];
}

export function toReplayMilestoneKind(kind: VerificationMilestoneKind): ReplayMilestoneKind {
  return VERIFICATION_TO_REPLAY_MILESTONE[kind];
}

// --- Shared Driver-Agnostic Assertions & Milestones ---

export const VerificationDriverKindSchema = z.enum([
  "simulation",
  "browser_playwright",
  "browser_electron",
]);
export type VerificationDriverKind = z.infer<typeof VerificationDriverKindSchema>;

export const VerificationTaskScopeSchema = z.enum([
  "instant_schema",
  "simulation_replay",
  "browser_integration",
  "full_integration",
]);
export type VerificationTaskScope = z.infer<typeof VerificationTaskScopeSchema>;

export const VerificationAssertionOperatorSchema = z.enum([
  "eq",
  "neq",
  "gt",
  "gte",
  "lt",
  "lte",
  "truthy",
  "falsy",
  "contains_event",
  "changed_from_idle",
]);
export type VerificationAssertionOperator = z.infer<typeof VerificationAssertionOperatorSchema>;

export const VerificationAssertionSeveritySchema = z.enum([
  "hard_defect",
  "requirement",
  "diagnostic",
]);
export type VerificationAssertionSeverity = z.infer<typeof VerificationAssertionSeveritySchema>;

export const VerificationPrimitiveValueSchema = z.union([
  z.number().finite(),
  z.boolean(),
  z.string().max(512),
  z.null(),
]);
export type VerificationPrimitiveValue = z.infer<typeof VerificationPrimitiveValueSchema>;

export const VerificationAssertionSpecSchema = z
  .object({
    assertionId: z.string().trim().min(1).max(128),
    milestone: VerificationMilestoneKindSchema,
    label: z.string().trim().min(1).max(200),
    requirementId: z.string().trim().min(1).max(64).optional(),
    metricPath: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .refine(
        (p) => !p.split(".").some((seg) => FORBIDDEN_PATH_SEGMENTS.has(seg) || seg.length === 0),
        "Invalid or forbidden metricPath segment",
      ),
    operator: VerificationAssertionOperatorSchema,
    expected: VerificationPrimitiveValueSchema.optional(),
    tolerance: z.number().finite().nonnegative().optional(),
    severity: VerificationAssertionSeveritySchema.default("requirement"),
  })
  .strict();
export type VerificationAssertionSpec = z.infer<typeof VerificationAssertionSpecSchema>;
export type VerificationAssertionSpecInput = z.input<typeof VerificationAssertionSpecSchema>;

export const VerificationMilestoneSpecSchema = z
  .object({
    milestone: VerificationMilestoneKindSchema,
    label: z.string().trim().min(1).max(160),
    applicable: z.boolean().default(true),
    notApplicableReason: z.string().trim().min(1).max(240).optional(),
    bookmarkId: z.string().trim().min(1).max(128).optional(),
    sceneId: z.string().trim().min(1).max(128).optional(),
    entityIds: z.array(z.string().trim().min(1).max(128)).max(64).default([]),
    requirementIds: z.array(z.string().trim().min(1).max(64)).max(64).default([]),
    actionTrace: InputActionTraceSchema,
    assertions: z.array(VerificationAssertionSpecSchema).max(64),
  })
  .strict();
export type VerificationMilestoneSpec = z.infer<typeof VerificationMilestoneSpecSchema>;
export type VerificationMilestoneSpecInput = z.input<typeof VerificationMilestoneSpecSchema>;

export const SharedVerificationSuiteSchema = z
  .object({
    schemaVersion: z.literal(1),
    suiteId: z.string().trim().min(1).max(128),
    suiteVersion: z.string().trim().min(1).max(64),
    projectId: z.string().trim().min(1).max(128),
    milestones: z.array(VerificationMilestoneSpecSchema).min(1).max(12),
  })
  .strict()
  .superRefine((suite, ctx) => {
    const seen = new Set<string>();
    for (const m of suite.milestones) {
      if (!m.applicable && !m.notApplicableReason) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Milestone "${m.milestone}" needs a reason for exclusion` });
      }
      if (seen.has(m.milestone)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate milestone "${m.milestone}" in SharedVerificationSuite "${suite.suiteId}"`,
        });
      }
      seen.add(m.milestone);
      for (const a of m.assertions) {
        if (a.milestone !== m.milestone) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Assertion "${a.assertionId}" milestone "${a.milestone}" mismatches parent milestone "${m.milestone}"`,
          });
        }
      }
    }
  });
export type SharedVerificationSuite = z.infer<typeof SharedVerificationSuiteSchema>;
export type SharedVerificationSuiteInput = z.input<typeof SharedVerificationSuiteSchema>;

// --- Content-Addressed Verification Cache Key (ADR-004: 8 Mandatory Dimensions) ---

export const VerificationEnvironmentProfileSchema = z
  .object({
    driverKind: VerificationDriverKindSchema,
    os: z.string().trim().min(1).max(64),
    browserVersion: z.string().trim().min(1).max(96),
    deviceClass: z.enum([
      "simulation_headless",
      "desktop_baseline",
      "desktop_viewport_emulation",
      "ios_safari_min",
      "android_chrome_min",
    ]),
    viewport: z.enum(["none", "desktop", "mobile", "desktop_and_mobile"]),
    renderMode: z.enum(["none", "hardware", "software", "unknown"]).default("none"),
    gpuRenderer: z.string().trim().min(1).max(160).default("none"),
    inputMode: z.enum(["semantic_trace", "keyboard_mouse", "touch", "keyboard_mouse_and_touch"]),
    isRealTargetDevice: z.boolean().default(false),
  })
  .strict();
export type VerificationEnvironmentProfile = z.infer<typeof VerificationEnvironmentProfileSchema>;
export type VerificationEnvironmentProfileInput = z.input<typeof VerificationEnvironmentProfileSchema>;

export const VerificationCacheKeyInputSchema = z
  .object({
    documentHash: z.string().refine(isValidSha256Hex, "documentHash must be 64-char SHA-256 hex"),
    projectId: z.string().trim().min(1).max(128),
    codeHash: z.string().refine(isValidSha256Hex, "codeHash must be 64-char SHA-256 hex"),
    runtimePackVersion: z.string().trim().min(1).max(128),
    assetSetHash: z.string().refine(isValidSha256Hex, "assetSetHash must be 64-char SHA-256 hex"),
    artifactDigest: z.string().refine(isValidSha256Hex, "artifactDigest must be 64-char SHA-256 hex").optional(),
    requirementVersion: z.string().trim().min(1).max(128).optional(),
    compilationReceiptId: z.string().refine(isValidSha256Hex).optional(),
    sourceRev: z.string().refine(isValidSha256Hex).optional(),
    testVersion: z.string().trim().min(1).max(128),
    seed: z.number().int().refine(Number.isSafeInteger, "seed must be a safe integer"),
    actionTraceHash: z.string().refine(isValidSha256Hex, "actionTraceHash must be 64-char SHA-256 hex"),
    environmentProfile: VerificationEnvironmentProfileSchema,
    taskScope: VerificationTaskScopeSchema.default("simulation_replay"),
    milestones: z.array(VerificationMilestoneKindSchema).min(1).max(6),
  })
  .strict();
export type VerificationCacheKeyInput = z.infer<typeof VerificationCacheKeyInputSchema>;
export type VerificationCacheKeyInputRaw = Omit<z.input<typeof VerificationCacheKeyInputSchema>, "milestones"> & {
  readonly milestones: readonly VerificationMilestoneKind[];
};

export function computeActionTraceHash(
  traces: readonly InputActionTrace[] | InputActionTrace,
  bookmarkDigest?: string,
): string {
  const list = Array.isArray(traces) ? traces : [traces];
  const parsed = list.map((t) => InputActionTraceSchema.parse(t));
  return sha256Hex(
    canonicalJson({
      schemaVersion: 1,
      traces: parsed,
      ...(bookmarkDigest ? { bookmarkDigest } : {}),
    }),
  );
}

export function computePreparedActionTraceHash(
  milestones: readonly VerificationMilestoneSpec[], driverBookmarkDigest?: string, bookmarkDigest?: string,
): string {
  return computeActionTraceHash(
    milestones.map(m => m.actionTrace),
    sha256Hex(canonicalJson([bookmarkDigest ?? null, driverBookmarkDigest ?? null])),
  );
}

// Bump whenever the acceptance rules change, independently of binary and suite versions.
export const VERIFICATION_JUDGE_RULE_VERSION = "judge-2";

export function computeVerificationTestVersion(input: {
  readonly suite: SharedVerificationSuite;
  readonly driverVersion: string;
  readonly missingCoverage: readonly string[];
  readonly actionTraceHash: string;
  readonly viewport: VerificationEnvironmentProfile["viewport"];
}): string {
  return `${VERIFICATION_JUDGE_RULE_VERSION}:${sha256Hex(canonicalJson(input))}`;
}

export function computeVerificationCacheKey(
  rawInput: VerificationCacheKeyInputRaw,
): { readonly cacheKey: string; readonly normalizedInput: VerificationCacheKeyInput; readonly canonicalPayload: string } {
  const parsed = VerificationCacheKeyInputSchema.parse(rawInput);
  const sortedMilestones = Array.from(new Set(parsed.milestones)).sort();
  const normalizedInput: VerificationCacheKeyInput = {
    ...parsed,
    milestones: sortedMilestones,
  };
  const canonicalPayload = canonicalJson({
    schemaVersion: 1,
    projectId: normalizedInput.projectId,
    documentHash: normalizedInput.documentHash,
    codeHash: normalizedInput.codeHash,
    runtimePackVersion: normalizedInput.runtimePackVersion,
    assetSetHash: normalizedInput.assetSetHash,
    ...(normalizedInput.artifactDigest !== undefined ? { artifactDigest: normalizedInput.artifactDigest } : {}),
    ...(normalizedInput.requirementVersion !== undefined ? { requirementVersion: normalizedInput.requirementVersion } : {}),
    ...(normalizedInput.compilationReceiptId !== undefined ? { compilationReceiptId: normalizedInput.compilationReceiptId } : {}),
    ...(normalizedInput.sourceRev !== undefined ? { sourceRev: normalizedInput.sourceRev } : {}),
    testVersion: normalizedInput.testVersion,
    seed: normalizedInput.seed,
    actionTraceHash: normalizedInput.actionTraceHash,
    environmentProfile: normalizedInput.environmentProfile,
    taskScope: normalizedInput.taskScope,
    milestones: normalizedInput.milestones,
  });
  return {
    cacheKey: sha256Hex(canonicalPayload),
    normalizedInput,
    canonicalPayload,
  };
}

// --- Shared Driver Observation & Evaluation Results ---

export interface VerificationObservedEvent {
  readonly kind: string;
  readonly tick: number;
  readonly channel?: string;
  readonly sourceModuleId?: string;
  readonly payload?: Readonly<Record<string, unknown>>;
}

interface BrowserReplayFrame {
  readonly tick: number;
  readonly sceneId?: string;
  readonly seed?: number;
  readonly bookmarkId?: string;
  readonly metrics: Readonly<Record<string, unknown>>;
}

interface BrowserReplayPass {
  readonly start: BrowserReplayFrame;
  readonly end: BrowserReplayFrame;
}

export interface VerificationMilestoneObservation {
  readonly driverKind: VerificationDriverKind;
  readonly milestone: VerificationMilestoneKind;
  readonly tick: number;
  readonly elapsedSec: number;
  readonly phase?: string;
  readonly metrics: Readonly<Record<string, unknown>>;
  readonly events: readonly VerificationObservedEvent[];
  readonly replay?: { readonly idle: BrowserReplayPass; readonly active: BrowserReplayPass };
  readonly idleMetrics?: Readonly<Record<string, unknown>>;
  readonly paramValues?: Readonly<Record<string, unknown>>;
  readonly entityProps?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly assetSlots?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly consoleErrors?: readonly string[];
  readonly pageErrors?: readonly string[];
  readonly missingAssets?: readonly string[];
  readonly offlineBlocked?: boolean;
  readonly mobileObservation?: Omit<VerificationMilestoneObservation, "mobileObservation">;
}

// Persist the target values and clocks without copying entire game snapshots into the signed record.
const ReplaySampleSchema = z.object({
  tick: SafeNonNegativeIntSchema,
  sceneId: z.string().min(1).max(128),
  seed: z.number().int().safe(),
  bookmarkId: z.string().min(1).max(128).optional(),
  value: z.unknown(),
}).strict();
const ReplayPassSchema = z.object({ start: ReplaySampleSchema, end: ReplaySampleSchema }).strict();
const IdleComparisonSchema = z.object({ idle: ReplayPassSchema, active: ReplayPassSchema }).strict();
type IdleComparison = z.infer<typeof IdleComparisonSchema>;

export const VerificationAssertionResultSchema = z
  .object({
    assertionId: z.string().trim().min(1).max(128),
    milestone: VerificationMilestoneKindSchema,
    label: z.string().trim().min(1).max(200),
    severity: VerificationAssertionSeveritySchema,
    passed: z.boolean(),
    requirementId: z.string().trim().min(1).max(64).optional(),
    actual: z.unknown().optional(),
    idleComparison: IdleComparisonSchema.optional(),
    expected: VerificationPrimitiveValueSchema.optional(),
    message: z.string().trim().min(1).max(400),
  })
  .strict();
export type VerificationAssertionResult = z.infer<typeof VerificationAssertionResultSchema>;

export const VerificationMilestoneResultSchema = z
  .object({
    milestone: VerificationMilestoneKindSchema,
    label: z.string().trim().min(1).max(160),
    applicable: z.boolean(),
    status: z.enum(["passed", "failed", "not_applicable", "skipped"]),
    driverKind: VerificationDriverKindSchema,
    tick: SafeNonNegativeIntSchema,
    elapsedSec: z.number().finite().nonnegative(),
    requirementIds: z.array(z.string().trim().min(1).max(64)),
    assertionResults: z.array(VerificationAssertionResultSchema),
    hardDefects: z.array(z.string().trim().min(1).max(400)),
    eventCount: SafeNonNegativeIntSchema,
  })
  .strict();
export type VerificationMilestoneResult = z.infer<typeof VerificationMilestoneResultSchema>;

export const VerificationEvidenceRecordSchema = z
  .object({
    schemaVersion: z.literal(1),
    evidenceId: z.string().refine(isValidSha256Hex, "evidenceId must be 64-char SHA-256 hex"),
    cacheKey: z.string().refine(isValidSha256Hex, "cacheKey must be 64-char SHA-256 hex"),
    keyInput: VerificationCacheKeyInputSchema,
    taskScope: VerificationTaskScopeSchema,
    driverKind: VerificationDriverKindSchema,
    reusedFromCache: z.boolean(),
    reusedSourceEvidenceId: z.string().refine(isValidSha256Hex).optional(),
    milestoneResults: z.array(VerificationMilestoneResultSchema),
    assertionResults: z.array(VerificationAssertionResultSchema),
    hardDefects: z.array(z.string().trim().min(1).max(400)),
    missingCoverage: z.array(z.string().trim().min(1).max(300)),
    passed: z.boolean(),
    durationMs: z.number().finite().nonnegative(),
    createdAt: z.string().datetime(),
    evidenceDigest: z.string().refine(isValidSha256Hex, "evidenceDigest must be 64-char SHA-256 hex"),
    evidenceSeal: z.string().refine(isValidSha256Hex),
  })
  .strict();
export type VerificationEvidenceRecord = z.infer<typeof VerificationEvidenceRecordSchema>;

export function computeEvidenceDigest(
  record: Omit<VerificationEvidenceRecord, "evidenceDigest" | "evidenceSeal" | "reusedFromCache" | "reusedSourceEvidenceId" | "durationMs">,
): string {
  return sha256Hex(
    canonicalJson({
      schemaVersion: record.schemaVersion,
      evidenceId: record.evidenceId,
      cacheKey: record.cacheKey,
      keyInput: record.keyInput,
      taskScope: record.taskScope,
      driverKind: record.driverKind,
      milestoneResults: record.milestoneResults,
      assertionResults: record.assertionResults,
      hardDefects: record.hardDefects,
      missingCoverage: record.missingCoverage,
      passed: record.passed,
      createdAt: record.createdAt,
    }),
  );
}

/**
 * Validates structural and digest integrity of a parsed VerificationEvidenceRecord
 * without checking the host-process ephemeral HMAC seal. Used by CAS cross-process
 * evidence verification after validating the persistent store HMAC and CAS blob digest.
 */
export function verifyEvidenceStructuralIntegrity(
  ev: VerificationEvidenceRecord,
): { readonly valid: boolean; readonly reason?: string } {
  const recomputedKey = computeVerificationCacheKey(ev.keyInput).cacheKey;
  if (recomputedKey !== ev.cacheKey) {
    return { valid: false, reason: "Evidence cacheKey does not match its declared keyInput dimensions" };
  }
  if (ev.taskScope !== ev.keyInput.taskScope) {
    return { valid: false, reason: "Evidence taskScope mismatches keyInput.taskScope" };
  }
  if (ev.driverKind !== ev.keyInput.environmentProfile.driverKind) {
    return { valid: false, reason: "Evidence driverKind mismatches keyInput.environmentProfile.driverKind" };
  }
  const recomputedDigest = computeEvidenceDigest(ev);
  if (recomputedDigest !== ev.evidenceDigest) {
    return { valid: false, reason: "Evidence digest mismatch: record was modified or forged" };
  }
  if (ev.milestoneResults.some((m) => m.driverKind !== ev.driverKind) ||
      canonicalJson(ev.milestoneResults.map((m) => m.milestone).sort()) !== canonicalJson([...ev.keyInput.milestones].sort()) ||
      canonicalJson(ev.milestoneResults.flatMap((m) => m.assertionResults)) !== canonicalJson(ev.assertionResults)) {
    return { valid: false, reason: "Evidence results do not match declared driver, milestones or assertions" };
  }
  const expectedPassed =
    ev.hardDefects.length === 0 &&
    ev.milestoneResults.some((m) => m.status === "passed" && m.assertionResults.some((a) => a.severity !== "diagnostic")) &&
    ev.milestoneResults.every((m) => m.status === "passed" || m.status === "not_applicable") &&
    ev.assertionResults
      .filter((a) => a.severity !== "diagnostic")
      .every((a) => a.passed);
  if (ev.passed !== expectedPassed) {
    return { valid: false, reason: "Evidence passed flag contradicts underlying assertionResults/hardDefects" };
  }
  return { valid: true };
}

/**
 * Cryptographically verifies that an immutable VerificationEvidenceRecord has not been tampered with
 * and that its cacheKey still matches its declared 8-dimensional VerificationCacheKeyInput.
 */
export function verifyEvidenceIntegrity(
  record: unknown,
  options?: { readonly signingKey?: Buffer },
): { readonly valid: boolean; readonly reason?: string } {
  const parsed = VerificationEvidenceRecordSchema.safeParse(record);
  if (!parsed.success) {
    return {
      valid: false,
      reason: `Schema validation failed: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
    };
  }
  try {
    return verifyParsedEvidence(parsed.data, options?.signingKey);
  } catch {
    return { valid: false, reason: "Evidence contains non-canonical result data" };
  }
}

function verifyParsedEvidence(
  ev: VerificationEvidenceRecord,
  signingKey?: Buffer,
): { readonly valid: boolean; readonly reason?: string } {
  const structural = verifyEvidenceStructuralIntegrity(ev);
  if (!structural.valid) return structural;
  if (!isVerificationEvidenceSealValid(ev.evidenceDigest, ev.evidenceSeal, signingKey)) {
    return { valid: false, reason: "Evidence was not issued by this trusted verifier" };
  }
  return { valid: true };
}

// --- Safe Dotted Path Lookup & Shared Assertion Evaluator ---

export function readObservationMetricPath(
  observation: VerificationMilestoneObservation,
  metricPath: string,
): unknown {
  const segments = metricPath.split(".");
  if (segments.length === 0 || segments.some((seg) => !seg || FORBIDDEN_PATH_SEGMENTS.has(seg))) {
    return undefined;
  }
  const root: Record<string, unknown> = {
    tick: observation.tick,
    elapsedSec: observation.elapsedSec,
    phase: observation.phase,
    metrics: observation.metrics,
    events: observation.events,
    paramValues: observation.paramValues ?? {},
    entityProps: observation.entityProps ?? {},
    assetSlots: observation.assetSlots ?? {},
    consoleErrorsCount: observation.consoleErrors?.length ?? 0,
    pageErrorsCount: observation.pageErrors?.length ?? 0,
    missingAssetsCount: observation.missingAssets?.length ?? 0,
    offlineBlocked: Boolean(observation.offlineBlocked),
  };

  // Support both explicit prefixes (`metrics.foo`, `entityProps.hero.color`) and shorthand metric lookups (`foo`).
  let cursor: unknown = Object.prototype.hasOwnProperty.call(root, segments[0]!)
    ? root[segments[0]!]
    : Object.prototype.hasOwnProperty.call(observation.metrics, segments[0]!)
      ? observation.metrics[segments[0]!]
      : undefined;

  for (let i = 1; i < segments.length; i += 1) {
    const seg = segments[i]!;
    if (cursor === null || cursor === undefined || typeof cursor !== "object") {
      return undefined;
    }
    if (!Object.prototype.hasOwnProperty.call(cursor, seg)) {
      return undefined;
    }
    cursor = (cursor as Record<string, unknown>)[seg];
  }
  return cursor;
}

function readIdleMetricPath(
  metrics: Readonly<Record<string, unknown>> | undefined,
  metricPath: string,
): unknown {
  const normalized = metricPath.startsWith("metrics.") ? metricPath.slice("metrics.".length) : metricPath;
  const segments = normalized.split(".");
  if (segments.length === 0 || segments.some((seg) => !seg || FORBIDDEN_PATH_SEGMENTS.has(seg))) {
    return undefined;
  }
  let cursor: unknown = metrics;
  for (const seg of segments) {
    if (cursor === null || cursor === undefined || typeof cursor !== "object") return undefined;
    if (!Object.prototype.hasOwnProperty.call(cursor, seg)) return undefined;
    cursor = (cursor as Record<string, unknown>)[seg];
  }
  return cursor;
}

// Bound traversal before canonicalization, including on cycles and shared subtrees.
// Reject invalid values even if a difference was found in an earlier branch.
function boundedMetric(value: unknown): string | undefined {
  let remaining = 2048;
  let chars = 16_384;
  function visit(node: unknown, depth: number): boolean {
    if (--remaining < 0 || depth > 32) return false;
    if (typeof node === "string") return (chars -= node.length) >= 0;
    if (typeof node === "number") return Number.isFinite(node);
    if (node === null || typeof node === "boolean") return true;
    if (typeof node !== "object") return false;
    const array = Array.isArray(node);
    if (array && node.length > remaining) return false;
    if (!array && Object.getPrototypeOf(node) !== Object.prototype && Object.getPrototypeOf(node) !== null) return false;
    const keys = Object.keys(node);
    if (keys.length > remaining || (array && keys.length !== node.length)) return false;
    for (const key of keys) {
      if ((chars -= key.length) < 0) return false;
      const property = Object.getOwnPropertyDescriptor(node, key);
      if (!property || !("value" in property) || !visit(property.value, depth + 1)) return false;
    }
    return true;
  }
  try {
    return visit(value, 0) ? canonicalJson(value) : undefined;
  } catch {
    return undefined;
  }
}

function sampleReplay(replay: NonNullable<VerificationMilestoneObservation["replay"]>, path: string) {
  function sample(frame: BrowserReplayFrame) {
    const { tick, sceneId, seed, bookmarkId } = frame;
    return {
      tick, sceneId, seed, ...(bookmarkId !== undefined ? { bookmarkId } : {}),
      value: readIdleMetricPath(frame.metrics, path),
    };
  }
  const pass = ({ start, end }: BrowserReplayPass) => ({ start: sample(start), end: sample(end) });
  const result = IdleComparisonSchema.safeParse({ idle: pass(replay.idle), active: pass(replay.active) });
  if (!result.success) return undefined;
  const { idle, active } = result.data;
  const idleStart = boundedMetric(idle.start.value);
  const activeStart = boundedMetric(active.start.value);
  if (idleStart === undefined || activeStart === undefined) return undefined;
  return { pair: result.data, sameStart: idleStart === activeStart };
}

function alignedReplayClock(
  spec: VerificationMilestoneSpec, pair: IdleComparison, tick: number,
): boolean {
  const { idle, active } = pair;
  const start = idle.start;
  return start.tick === active.start.tick && start.sceneId === active.start.sceneId &&
    (!spec.sceneId || start.sceneId === spec.sceneId) &&
    start.bookmarkId === active.start.bookmarkId && (!spec.bookmarkId || start.bookmarkId === spec.bookmarkId) &&
    start.seed === spec.actionTrace.seed && active.start.seed === start.seed &&
    idle.end.seed === start.seed && active.end.seed === start.seed &&
    idle.end.tick === tick && active.end.tick === tick && tick === start.tick + spec.actionTrace.totalTicks;
}

/**
 * Single authoritative assertion evaluator shared identically by both pure simulation fast replay
 * AND Playwright / Electron real browser drivers (zero duplicated gameplay evaluation logic).
 */
export function evaluateSharedMilestoneAssertions(
  spec: VerificationMilestoneSpec,
  observation: VerificationMilestoneObservation,
): VerificationMilestoneResult {
  const parsedSpec = VerificationMilestoneSpecSchema.parse(spec);
  if (!parsedSpec.applicable) {
    return VerificationMilestoneResultSchema.parse({
      milestone: parsedSpec.milestone,
      label: parsedSpec.label,
      applicable: false,
      status: "not_applicable",
      driverKind: observation.driverKind,
      tick: observation.tick,
      elapsedSec: observation.elapsedSec,
      requirementIds: parsedSpec.requirementIds,
      assertionResults: [],
      hardDefects: [],
      eventCount: observation.events.length,
    });
  }

  const hardDefects: string[] = [];
  for (const err of observation.consoleErrors ?? []) {
    hardDefects.push(`console_error: ${err}`.slice(0, 400));
  }
  for (const err of observation.pageErrors ?? []) {
    hardDefects.push(`page_error: ${err}`.slice(0, 400));
  }
  for (const missing of observation.missingAssets ?? []) {
    hardDefects.push(`missing_asset: ${missing}`.slice(0, 400));
  }
  if (observation.offlineBlocked) {
    hardDefects.push("offline_blocked: artifact attempted external network access or failed offline load");
  }

  const assertionResults: VerificationAssertionResult[] = [];
  for (const assertion of parsedSpec.assertions) {
    let actual = readObservationMetricPath(observation, assertion.metricPath);
    let idleComparison: IdleComparison | undefined;
    let passed = false;
    let message = "";

    switch (assertion.operator) {
      case "eq": {
        if (typeof actual === "number" && typeof assertion.expected === "number" && assertion.tolerance !== undefined) {
          passed = Math.abs(actual - assertion.expected) <= assertion.tolerance;
        } else {
          passed = Object.is(actual, assertion.expected);
        }
        message = passed
          ? `${assertion.label}: ${String(actual)} === ${String(assertion.expected)}`
          : `${assertion.label}: expected ${String(assertion.expected)}, got ${String(actual)}`;
        break;
      }
      case "neq": {
        passed = !Object.is(actual, assertion.expected);
        message = passed
          ? `${assertion.label}: ${String(actual)} !== ${String(assertion.expected)}`
          : `${assertion.label}: expected value != ${String(assertion.expected)}, got ${String(actual)}`;
        break;
      }
      case "gt": {
        passed = typeof actual === "number" && Number.isFinite(actual) && typeof assertion.expected === "number" && actual > assertion.expected;
        message = passed
          ? `${assertion.label}: ${String(actual)} > ${String(assertion.expected)}`
          : `${assertion.label}: expected > ${String(assertion.expected)}, got ${String(actual)}`;
        break;
      }
      case "gte": {
        passed = typeof actual === "number" && Number.isFinite(actual) && typeof assertion.expected === "number" && actual >= assertion.expected;
        message = passed
          ? `${assertion.label}: ${String(actual)} >= ${String(assertion.expected)}`
          : `${assertion.label}: expected >= ${String(assertion.expected)}, got ${String(actual)}`;
        break;
      }
      case "lt": {
        passed = typeof actual === "number" && Number.isFinite(actual) && typeof assertion.expected === "number" && actual < assertion.expected;
        message = passed
          ? `${assertion.label}: ${String(actual)} < ${String(assertion.expected)}`
          : `${assertion.label}: expected < ${String(assertion.expected)}, got ${String(actual)}`;
        break;
      }
      case "lte": {
        passed = typeof actual === "number" && Number.isFinite(actual) && typeof assertion.expected === "number" && actual <= assertion.expected;
        message = passed
          ? `${assertion.label}: ${String(actual)} <= ${String(assertion.expected)}`
          : `${assertion.label}: expected <= ${String(assertion.expected)}, got ${String(actual)}`;
        break;
      }
      case "truthy": {
        passed = Boolean(actual);
        message = passed
          ? `${assertion.label}: truthy (${String(actual)})`
          : `${assertion.label}: expected truthy value, got ${String(actual)}`;
        break;
      }
      case "falsy": {
        passed = !actual;
        message = passed
          ? `${assertion.label}: falsy (${String(actual)})`
          : `${assertion.label}: expected falsy value, got ${String(actual)}`;
        break;
      }
      case "contains_event": {
        const expectedKind = typeof assertion.expected === "string" ? assertion.expected : "";
        passed = expectedKind.length > 0 && observation.events.some((ev) => ev.kind === expectedKind);
        message = passed
          ? `${assertion.label}: observed event "${expectedKind}"`
          : `${assertion.label}: expected event "${expectedKind}" was not emitted`;
        break;
      }
      case "changed_from_idle": {
        const idleVal = readIdleMetricPath(observation.idleMetrics, assertion.metricPath);
        const activeKey = boundedMetric(actual);
        const idleKey = boundedMetric(idleVal);
        if (activeKey === undefined || idleKey === undefined) {
          message = `${assertion.label}: missing or invalid observation or idle baseline`;
          // Non-finite numbers and cyclic values cannot be written to signed evidence.
          if (activeKey === undefined) actual = undefined;
          break;
        }
        if (observation.driverKind !== "simulation") {
          const samples = observation.replay && sampleReplay(observation.replay, assertion.metricPath);
          if (!samples || boundedMetric(samples.pair.idle.end.value) !== idleKey ||
              boundedMetric(samples.pair.active.end.value) !== activeKey) {
            message = `${assertion.label}: missing or inconsistent replay samples`;
            hardDefects.push(message);
            break;
          }
          idleComparison = samples.pair;
          if (!samples.sameStart || !alignedReplayClock(parsedSpec, samples.pair, observation.tick)) {
            message = `${assertion.label}: idle and active replays are not aligned`;
            hardDefects.push(message);
            break;
          }
        }
        if (typeof actual === "number" && typeof idleVal === "number") {
          passed = Math.abs(actual - idleVal) > (assertion.tolerance ?? 1e-6);
        } else if (typeof actual === "string" && typeof idleVal === "string" ||
                   typeof actual === "boolean" && typeof idleVal === "boolean") {
          passed = actual !== idleVal;
        } else if (actual !== null && idleVal !== null && typeof actual === "object" &&
                   typeof idleVal === "object" && Array.isArray(actual) === Array.isArray(idleVal)) {
          passed = activeKey !== idleKey;
        }
        message = passed
          ? `${assertion.label}: diverged from idle (${idleKey} -> ${activeKey})`
          : `${assertion.label}: no comparable change from idle (${idleKey} vs ${activeKey})`;
        break;
      }
    }

    if (actual === undefined && assertion.operator !== "contains_event" && assertion.operator !== "changed_from_idle") {
      passed = false;
      message = `${assertion.label}: missing observation for "${assertion.metricPath}"`;
    }
    if (!passed && assertion.severity === "hard_defect") {
      hardDefects.push(`assertion_hard_defect(${assertion.assertionId}): ${message}`.slice(0, 400));
    }

    assertionResults.push(
      VerificationAssertionResultSchema.parse({
        assertionId: assertion.assertionId,
        milestone: assertion.milestone,
        label: assertion.label,
        severity: assertion.severity,
        passed,
        ...(assertion.requirementId ? { requirementId: assertion.requirementId } : {}),
        ...(actual !== undefined ? { actual } : {}),
        ...(idleComparison ? { idleComparison } : {}),
        ...(assertion.expected !== undefined ? { expected: assertion.expected } : {}),
        message: message.slice(0, 400),
      }),
    );
  }

  const allBlockingPassed =
    hardDefects.length === 0 &&
    assertionResults.filter((a) => a.severity !== "diagnostic").every((a) => a.passed);

  return VerificationMilestoneResultSchema.parse({
    milestone: parsedSpec.milestone,
    label: parsedSpec.label,
    applicable: true,
    status: !allBlockingPassed ? "failed" : assertionResults.some((a) => a.severity !== "diagnostic") ? "passed" : "skipped",
    driverKind: observation.driverKind,
    tick: observation.tick,
    elapsedSec: observation.elapsedSec,
    requirementIds: parsedSpec.requirementIds,
    assertionResults,
    hardDefects,
    eventCount: observation.events.length,
  });
}

// --- Shared Verification Driver Interface (Implemented by Simulation AND Playwright/Electron) ---

export interface VerificationDriverRunInput {
  readonly suite: SharedVerificationSuite;
  readonly milestones: readonly VerificationMilestoneSpec[];
  readonly seed: number;
  readonly signal?: AbortSignal;
}

export interface VerificationDriver {
  readonly driverKind: VerificationDriverKind;
  readonly driverVersion: string;
  readonly environmentProfile: VerificationEnvironmentProfile;
  readonly artifactDigest?: string;
  resolveEnvironmentProfile?(signal?: AbortSignal): Promise<VerificationEnvironmentProfile>;
  prepareRun?(milestones: readonly VerificationMilestoneSpec[]): {
    readonly bookmarkDigest: string;
    readonly runMilestones: VerificationDriver["runMilestones"];
  };
  runMilestones(input: VerificationDriverRunInput): Promise<readonly VerificationMilestoneObservation[]>;
}

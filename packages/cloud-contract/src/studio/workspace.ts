import { z } from "zod";
import { PlayDigestSchema as digest, PlayIdSchema as id, PlayReleaseIdSchema as release } from "@pressmake/protocol/play";
import { PreviewObservationSchema, StudioModelChoiceSchema } from "@pressmake/protocol/studio";
import { CLOUD_PHASE1_SUPPORTED_ENGINES, WEB_STUDIO_ROUTES } from "../constants.js";
import { scanTextForSecrets, validateSafeRelativeArtifactPath } from "../manifest-security.js";

export const STUDIO_V2_ACCEPT = "application/vnd.voxa.studio.v2+json";
export type CreatePath = {kind: "create"} | {kind: "project"; projectId: string}
  | {kind: "preview"; mountId: string; generation: number};

export function parseCreatePath(pathname: string): CreatePath | null {
  if (pathname.startsWith(WEB_STUDIO_ROUTES.previewMountPrefix)) {
    const match = /^\/create\/preview\/([a-zA-Z0-9_-]+)\/([1-9]\d*)$/.exec(pathname);
    if (!match || !id.safeParse(match[1]).success || !Number.isSafeInteger(Number(match[2]))) return null;
    return {kind: "preview", mountId: match[1]!, generation: Number(match[2])};
  }
  if (pathname === WEB_STUDIO_ROUTES.create) return {kind: "create"};
  const projectId = pathname.slice("/create/".length);
  return pathname.startsWith("/create/") && projectId !== "preview" && id.safeParse(projectId).success
    ? {kind: "project", projectId} : null;
}

const controls = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\ud800-\udfff]/u;
const safe = (s: string) => !controls.test(s) && !scanTextForSecrets(s).length;
export function validateEditableTitle(rawTitle: string):
  {readonly ok: true; readonly title: string} | {readonly ok: false; readonly code: "empty" | "too_long" | "invalid_chars"} {
  const title = typeof rawTitle === "string" ? rawTitle.trim() : "";
  if (!title) return {ok: false, code: "empty"};
  if (title.length > 80) return {ok: false, code: "too_long"};
  if (!safe(rawTitle)) return {ok: false, code: "invalid_chars"};
  return {ok: true, title};
}

const bytes = (text: string) => new TextEncoder().encode(text).length;
const count = z.number().int().safe().nonnegative();
const revision = count.positive();
const timestamp = z.string().datetime();
const title = z.string().refine(s => validateEditableTitle(s).ok).transform(s => s.trim());
const status = z.enum(["queued", "running", "waiting"]);
const path = z.string().refine(s => validateSafeRelativeArtifactPath(s).ok && safe(s) && !/[<>]/.test(s));
const code = z.string().regex(/^[A-Z][A-Z_0-9]{0,79}$/);
export const PageSchema = <T extends z.ZodTypeAny>(item: T) => z.object({
  items: z.array(item), nextCursor: z.string().min(1).max(512).nullable(),
}).strict();
export type Page<T> = {items: T[]; nextCursor: string | null};
export const UnitBalanceSchema = z.object({unit: id, available: count, reserved: count}).strict();
export type UnitBalance = z.infer<typeof UnitBalanceSchema>;
export const MeSchema = z.discriminatedUnion("authenticated", [
  z.object({authenticated: z.literal(false), user: z.null(), balances: z.tuple([]),
    loginUrl: z.string().regex(/^\/(?![\/\\])/)}).strict(),
  z.object({authenticated: z.literal(true), user: z.object({
    id, handle: z.string(), displayName: z.string(), avatarUrl: z.string().nullable(),
  }).strict(), balances: z.array(UnitBalanceSchema)}).strict(),
]);
export type Me = z.infer<typeof MeSchema>;
export const SummarySchema = z.object({
  projectId: id, title: z.string().max(80), engine: z.enum(CLOUD_PHASE1_SUPPORTED_ENGINES),
  currentRevision: revision.nullable(), bestRevision: revision.nullable(),
  coverUrl: z.string().regex(/^\/api\/v1\/studio\/projects\/[\w-]+\/cover$/).nullable(),
  activeJobStatus: status.nullable(), updatedAt: timestamp, metadataVersion: count,
}).strict();
export type Summary = z.infer<typeof SummarySchema>;

export const DiagnosticSchema = z.object({
  kind: z.enum(["tsc", "esbuild", "bundle"]),
  diagnostics: z.array(z.object({
    file: path.refine(s => bytes(s) <= 200 && !s.split("/").includes("node_modules")),
    line: revision, col: revision, code: z.string().regex(/^(TS\d+|BUNDLE_ERROR)$/),
    message: z.string().min(1).refine(s => bytes(s) <= 320 && safe(s) && !/https?:|[<>]|\\|\/(?:input|tmp|Users|home)\//i.test(s)),
  }).strict()).min(1).max(8),
}).strict().refine(value => bytes(JSON.stringify(value)) <= 4096);
export type Diagnostic = z.infer<typeof DiagnosticSchema>;
export const CheckReasonSchema = z.enum([
  "ARTIFACT_MISMATCH", "AUDIO_LEAK", "AUDIO_STATE", "BLANK_FRAME", "BLOCKED_INPUT", "BOOT_FAILED",
  "BROWSER_SANDBOX_INACTIVE", "CAPTURE_SIZE_MISMATCH", "CHECK_BINDING_MISMATCH", "CHECK_INPUT_MISMATCH",
  "CHECK_REQUEST_MISMATCH", "EXECUTION_UNAVAILABLE", "INCOMPATIBLE_INPUT", "INCOMPATIBLE_VIEWPORT",
  "ISOLATION_UNAVAILABLE", "MISSING_FEED_PROBES", "MISSING_LIFECYCLE", "MISSING_SIMULATION_CLOCK",
  "NO_INPUT_DELTA", "PAGE_OR_RESOURCE_ERROR", "PAUSE_DRIFT", "PROFILE_MISMATCH", "RESUME_DRIFT",
  "TEARDOWN_FAILED", "TIMEOUT_SNAPSHOT", "UNMATCHED_CONTROL", "UNSUPPORTED_INPUT_PATH", "VIEWPORT_MISMATCH",
  "INVALID_ENVELOPE", "INVALID_HELLO", "MISSING_IFRAME", "UNEXPECTED_MESSAGE",
  "TIMEOUT_HELLO", "TIMEOUT_READY", "TIMEOUT_FIRST_FRAME", "TIMEOUT_INPUT_READY", "TIMEOUT_STARTED",
  "TIMEOUT_AUDIO_STATE", "TIMEOUT_PAUSED", "TIMEOUT_RESUMED", "TIMEOUT_DISPOSED",
  "TIMEOUT_TRANSITION", "TIMEOUT_START", "TIMEOUT_SET_MUTED", "TIMEOUT_PAUSE", "TIMEOUT_RESUME", "TIMEOUT_TEARDOWN",
  "TIMEOUT_CONTAINER", "TIMEOUT_CAPTURE", "TIMEOUT_ASSETS", "TIMEOUT_LAUNCH", "TIMEOUT_BROWSER",
  "BROWSER_CLOSED", "OOM", "CRASH", "INVALID_OUTPUT", "INVALID_SUPERVISOR_PROOF",
  "CHECK_REQUIRED", "CHECK_FAILED", "CHECK_UNAVAILABLE", "TIMEOUT", "UNVERIFIABLE", "UNKNOWN",
]);
export const CheckResultSchema = z.object({
  purpose: z.enum(["boot", "play"]), profile: z.enum(["desktop_pointer", "touch_portrait", "touch_landscape"]),
  result: z.enum(["passed", "failed", "unverifiable"]), reason: CheckReasonSchema.nullish(),
}).strict().refine(c => c.result !== "passed" || !c.reason);
export type CheckResult = z.infer<typeof CheckResultSchema>;
export const ChecksSchema = z.array(CheckResultSchema).max(4).refine(checks =>
  new Set(checks.map(c => c.purpose + "/" + c.profile)).size === checks.length);
// Private observations of declared game metrics, never feed/boot credentials.
export const RuleCheckSchema = z.object({
  profile: z.enum(["desktop_pointer", "touch_portrait"]),
  result: z.enum(["matched", "mismatch", "unverified"]),
  phase: z.enum(["primary", "contrast"]).optional(),
}).strict();
export type RuleCheck = z.infer<typeof RuleCheckSchema>;
export const RuleChecksSchema = z.array(RuleCheckSchema).min(1).max(2).refine(items =>
  new Set(items.map(i => i.profile)).size === items.length);
export const CheckTargetSchema = z.object({targetRevision: revision, targetBuildId: id}).strict();
export type CheckTarget = z.infer<typeof CheckTargetSchema>;

const arg = z.union([z.boolean(), count, z.string().regex(/^[\w.-]{1,80}$/).refine(safe)]);
export const MessageMetaSchema = z.object({
  v: z.literal(1), key: z.string().regex(/^[a-zA-Z][\w.-]{0,79}$/).optional(),
  args: z.record(z.enum(["count", "revision", "attempt", "truncated", "reason", "purpose", "profile", "result"]), arg).optional(),
  observation: z.object({buildId: id, data: PreviewObservationSchema}).strict().optional(),
  beforeRevision: revision.optional(), afterRevision: revision.optional(),
  files: z.array(z.object({path, op: z.enum(["add", "edit", "delete"])}).strict()).max(12).optional(),
  omitted: count.optional(), error: z.object({code, repairable: z.boolean(), diagnosticId: id.optional()}).strict().optional(),
  releaseId: release.optional(), checks: ChecksSchema.optional(), ruleChecks: RuleChecksSchema.optional(),
}).strict().refine(m => bytes(JSON.stringify(m)) <= 4096);
export type MessageMeta = z.infer<typeof MessageMetaSchema>;
export const MessageSchema = z.object({
  messageId: revision, kind: z.enum(["user", "assistant", "milestone", "repair", "publish"]),
  jobId: id.nullable(), revision: revision.nullable(), body: z.string().min(1).refine(s => bytes(s) <= 16384),
  meta: MessageMetaSchema, createdAt: timestamp,
}).strict();
export type Message = z.infer<typeof MessageSchema>;
export const KeepGuardSchema = z.object({
  expectedBest: revision.nullable(), candidateDigest: digest, generation: count,
}).strict();
export type KeepGuard = z.infer<typeof KeepGuardSchema>;
export const RevSchema = z.object({
  keepGuard: KeepGuardSchema.optional(),
  revision, parentRevision: revision.nullable(), jobId: id, createdAt: timestamp,
  buildId: id.nullable(), summary: z.string().nullable(),
}).strict();
export type Rev = z.infer<typeof RevSchema>;
export const ActiveSchema = z.object({
  jobId: id, kind: z.enum(["author", "build", "check", "publish"]), baseRevision: count, status,
  stage: id, lastSeq: count, question: z.string().max(2000).refine(safe).optional(),
}).strict();
export type Active = z.infer<typeof ActiveSchema>;
export const PreviewRefSchema = z.object({
  revision, jobId: id, buildId: id, artifactDigest: digest, kind: z.enum(["formal", "preview"]),
  status: z.enum(["sealed", "verified"]), issuePath: z.string(),
}).strict().refine(p => p.issuePath === WEB_STUDIO_ROUTES.studioApi + "/builds/" + p.buildId + "/preview");
export type PreviewRef = z.infer<typeof PreviewRefSchema>;
const published = {revision, releaseId: release,
  shareUrl: z.string().url().regex(/^https?:\/\/[^/?#@]+\/g\/[a-z0-9]{12,32}$/)};
export const WorkspaceSchema = z.object({
  project: SummarySchema.extend({revisionCount: count, lastOpenedAt: timestamp.nullable()}),
  messages: PageSchema(MessageSchema), revisions: PageSchema(RevSchema),
  activeJob: ActiveSchema.nullable(), preview: PreviewRefSchema.nullable(), best: RevSchema.nullable(),
  published: z.object({...published, cover: z.object({buildId: id, digest}).strict().optional()}).strict().nullable(),
}).strict();
export type Workspace = z.infer<typeof WorkspaceSchema>;
export const PatchSchema = z.discriminatedUnion("op", [
  z.object({op: z.literal("rename"), title, ifMetadataVersion: count}).strict(),
  z.object({op: z.literal("restore"), commandId: id, baseRevision: revision, revision}).strict(),
  z.object({op: z.literal("keep"), commandId: id, baseRevision: revision, revision, guard: KeepGuardSchema.optional()}).strict(),
  z.object({op: z.literal("opened")}).strict(),
]);
export type Patch = z.infer<typeof PatchSchema>;
export const RepairSchema = z.object({
  kind: z.literal("repair"), diagnosticId: id, modelChoice: StudioModelChoiceSchema.optional(),
}).strict();
export const AnswerSchema = z.object({
  // The workspace already carries the monotonic sequence for this job.
  // Omitted only by clients predating decision binding.
  decisionSeq: count.optional(),
  commandId: id, answer: z.string().max(2000).refine(s => !!s.trim() && !scanTextForSecrets(s).length),
}).strict();
export const PublishSchema = z.object({
  commandId: id, revision, buildId: id.optional(), artifactDigest: digest.optional(), title,
  recommend: z.boolean().optional(), coverId: digest.optional(), allowRemix: z.boolean().optional(), ifMetadataVersion: count,
  repairPolicy: z.enum(["ask", "once"]).optional(), expectedLatestReleaseId: release.nullable(),
}).strict();
export type Publish = z.infer<typeof PublishSchema>;
export const CheckingSchema = z.object({
  state: z.enum(["checking", "building", "repairing"]), jobId: id, revision,
}).strict();
export type Checking = z.infer<typeof CheckingSchema>;
export const PublishedSchema = z.object({
  ...published, state: z.literal("published"), channel: z.literal("static").optional(),
  feed: z.array(z.object({deviceProfile: id, status: z.enum(["eligible", "pending", "blocked"]), reason: code.optional()}).strict()),
}).strict();
export type Published = z.infer<typeof PublishedSchema>;
export const WorkspaceErrorSchema = z.object({
  code, message: z.string(), retryable: z.boolean(),
  action: z.enum(["sign_in", "reload", "repair", "retry_check", "capture", "top_up"]).optional(),
  diagnosticId: id.optional(), jobId: id.optional(), check: CheckResultSchema.optional(),
}).strict();
export type WorkspaceError = z.infer<typeof WorkspaceErrorSchema>;
export const EnvelopeSchema = <T extends z.ZodTypeAny>(data: T) => z.discriminatedUnion("ok", [
  z.object({ok: z.literal(true), data}).strict(),
  z.object({ok: z.literal(false), error: WorkspaceErrorSchema}).strict(),
]);
export type Envelope<T> = {ok: true; data: T} | {ok: false; error: WorkspaceError};
export const StudioCursorSchema = z.tuple([timestamp, id]);

export interface DiagnosticBinding { projectId: string; revision: number; diagnosticId: string }
export interface CoverBinding { projectId: string; revision: number; buildId: string; coverId: string }
export interface WorkspaceAdapters<Context> {
  readBoundDiagnostic?(ctx: Context, binding: DiagnosticBinding): Promise<{message: string} | null>;
  readBoundCover?(ctx: Context, binding: CoverBinding): Promise<Uint8Array | null>;
  saveRuntimeFault?(ctx: Context, projectId: string, input: unknown): Promise<unknown>;
  putCover?(ctx: Context, projectId: string, request: Request): Promise<unknown>;
  serveCover?(ctx: Context, projectId: string, request: Request): Promise<Response>;
}

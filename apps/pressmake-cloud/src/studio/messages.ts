import {
  MessageMetaSchema, scanTextForSecrets, type Message, type MessageMeta, type SourceManifest,
  type CheckResult, type Diagnostic, type RuleCheck,
} from "@pressmake/cloud-contract";
import { encode, sql, type StudioContext } from "./core.js";
import { readObservation } from "./sources.js";

export function message(ctx: StudioContext, projectId: string, jobId: string, revision: number,
  phase: string, kind: Message["kind"], body: string, meta: MessageMeta) {
  return sql(ctx, `INSERT INTO studio_messages(project_id,job_id,revision,kind,body,meta_json,dedupe_key,created_at)
    SELECT project_id,?,?,?,?,?,?,? FROM studio_projects WHERE owner_id=? AND project_id=? AND archived_at IS NULL`,
    jobId, revision, kind, body, encode(MessageMetaSchema.parse(meta)), jobId + ":" + phase,
    ctx.now().toISOString(), ctx.ownerId, projectId);
}

export function turn(ctx: StudioContext, projectId: string, jobId: string, revision: number, prompt: string, observation?: MessageMeta["observation"]) {
  if (!prompt.trim()) return message(ctx, projectId, jobId, revision, "start", "milestone",
    "Project created.", {v: 1, key: "project.created"});
  if (scanTextForSecrets(prompt).length) return message(ctx, projectId, jobId, revision, "turn", "user",
    "A request with sensitive details was hidden.", {v: 1, key: "request.hidden"});
  // encodeInto stops before a partial UTF-8 sequence. The private CAS retains the full brief.
  const buffer = new Uint8Array(16384);
  const {read} = new TextEncoder().encodeInto(prompt, buffer);
  return message(ctx, projectId, jobId, revision, "turn", "user", prompt.slice(0, read),
    {v: 1, ...(observation ? {observation} : {}), ...(read < prompt.length ? {args: {truncated: true}} : {})});
}

export function draftDiff(ctx: StudioContext, projectId: string, jobId: string, beforeRevision: number,
  afterRevision: number, before: SourceManifest, after: SourceManifest) {
  const index = (m: SourceManifest) => new Map(m.files.map(f => [f.path, f.digest]));
  const old = index(before), next = index(after);
  const paths = [...new Set([...old.keys(), ...next.keys()])].filter(p => old.get(p) !== next.get(p)).sort();
  const files: NonNullable<MessageMeta["files"]> = [];
  const meta = {v: 1, key: "revision.changed", args: {count: paths.length}, beforeRevision, afterRevision, files} as const;
  for (const path of paths) {
    if (files.length === 12) break;
    files.push({path, op: !next.has(path) ? "delete" : old.has(path) ? "edit" : "add"});
    if (!MessageMetaSchema.safeParse({...meta, omitted: paths.length}).success) files.pop();
  }
  return message(ctx, projectId, jobId, afterRevision, "diff", "milestone",
    `Changed ${paths.length} ${paths.length === 1 ? "file" : "files"}.`, {...meta, omitted: paths.length - files.length});
}

export interface Feedback {diagnostic?: Diagnostic; checks?: CheckResult[]; ruleChecks?: RuleCheck[]}

// Sharing requires boot. A play failure concerns that device, not the
// publishability of a build which can start.
export function repairableBuildFailure(feedback: Feedback) {
  const boot = feedback.checks?.find(c => c.purpose === "boot");
  return !!feedback.diagnostic || (boot?.result === "failed" &&
    ["BOOT_FAILED", "BLANK_FRAME", "PAGE_OR_RESOURCE_ERROR", "TIMEOUT_FIRST_FRAME", "TIMEOUT_READY",
      "TIMEOUT_INPUT_READY", "INVALID_ENVELOPE", "UNEXPECTED_MESSAGE"].includes(boot.reason ?? "BOOT_FAILED"));
}

export function playFailure(feedback: Feedback) {
  if (!feedback.checks?.some(c => c.purpose === "boot" && c.result === "passed")) return;
  const device = feedback.checks.find(c => c.purpose === "play" && c.result === "failed" &&
    ["BLOCKED_INPUT", "NO_INPUT_DELTA", "INCOMPATIBLE_INPUT", "INCOMPATIBLE_VIEWPORT", "VIEWPORT_MISMATCH",
      "MISSING_FEED_PROBES", "PAGE_OR_RESOURCE_ERROR", "PAUSE_DRIFT", "RESUME_DRIFT", "AUDIO_LEAK",
      "TEARDOWN_FAILED", "MISSING_LIFECYCLE"].includes(c.reason ?? ""));
  const mismatch = feedback.ruleChecks?.find(c => c.result === "mismatch");
  return device ?? (mismatch && {profile: mismatch.profile, reason: "RULE_MISMATCH"});
}

export function repairableFailure(feedback: Feedback) {
  return repairableBuildFailure(feedback) || !!playFailure(feedback);
}

// Use the same device observations for a new edit and for an explicit repair.
// A later check (including a successful recheck of identical bytes) retires
// the old diagnostic. Never take a reason or a receipt ID from the client.
export async function currentPlayFeedback(ctx: StudioContext, projectId: string, revision: number) {
  const row = await sql(ctx, `SELECT j.job_id,j.checkpoint_digest FROM studio_messages m
    JOIN studio_jobs j USING(project_id,job_id)
    WHERE m.project_id=? AND j.user_id=? AND m.revision=? AND m.kind='repair'
      AND json_extract(m.meta_json,'$.args.purpose')='play' AND m.created_at>?
    ORDER BY m.message_id DESC LIMIT 1`, projectId, ctx.ownerId, revision,
    new Date(+ctx.now() - 3600000).toISOString()).first<{job_id: string; checkpoint_digest: string}>();
  if (!row?.checkpoint_digest) return;
  const result = await readObservation(ctx, row.checkpoint_digest) as
    (Feedback & {buildId: string; playReceipts?: string[]}) | undefined;
  if (!result?.playReceipts?.length || !playFailure(result)) return;
  const current = await sql(ctx, `SELECT count(*) AS n FROM studio_checks c JOIN studio_builds b USING(build_id)
    WHERE b.project_id=? AND b.revision=? AND b.build_id=? AND b.kind='formal' AND b.status='verified'
      AND c.check_id IN (SELECT value FROM json_each(?)) AND c.purpose='play'
      AND c.authority='trusted_checker' AND c.artifact_digest=b.artifact_digest AND c.policy_version=b.policy_version
      AND julianday(c.expires_at)>julianday(?) AND NOT EXISTS (
        SELECT 1 FROM studio_checks newer WHERE newer.build_id=b.build_id AND newer.purpose='play'
          AND newer.device_profile=c.device_profile AND newer.rowid>c.rowid)
      AND NOT EXISTS (SELECT 1 FROM studio_builds newer WHERE newer.project_id=b.project_id
        AND newer.revision=b.revision AND newer.kind='formal' AND newer.rowid>b.rowid)`,
    projectId, revision, result.buildId, JSON.stringify(result.playReceipts), ctx.now().toISOString()).first<number>("n");
  if (current === result.playReceipts.length) return {jobId: row.job_id, checks: result.checks!, ruleChecks: result.ruleChecks};
}

export function completion(ctx: StudioContext, projectId: string, jobId: string, revision: number,
  feedback: Feedback, errorCode?: string, diagnosticId?: string) {
  const boot = feedback.checks?.find(c => c.purpose === "boot");
  const checks = {...(feedback.checks ? {checks: feedback.checks} : {}),
    ...(feedback.ruleChecks ? {ruleChecks: feedback.ruleChecks} : {})};
  const play = playFailure(feedback);
  if (!errorCode && play?.reason && diagnosticId) {
    return message(ctx, projectId, jobId, revision, "result", "repair",
      play.reason === "RULE_MISMATCH" ? "A declared game rule did not match the observed state." :
        "Startup passed. A device play check failed.",
      {v: 1, key: "repair.available", ...checks, args: {purpose: "play", profile: play.profile},
        error: {code: play.reason, repairable: true, diagnosticId}});
  }
  if (errorCode || (boot && boot.result !== "passed")) {
    const code = boot?.reason ?? errorCode ?? "CHECK_REQUIRED";
    const repairable = !!diagnosticId && boot?.result !== "unverifiable";
    return message(ctx, projectId, jobId, revision, "result", repairable ? "repair" : "assistant",
      repairable ? "This version needs a fix." : "The task could not be verified.",
      {v: 1, key: repairable ? "repair.available" : "task.failed", ...checks,
        error: {code, repairable, ...(diagnosticId ? {diagnosticId} : {})}});
  }
  return message(ctx, projectId, jobId, revision, "result", "assistant",
    boot ? "Startup check passed." : "Update ready.",
    {v: 1, key: boot ? "boot.passed" : "task.completed", ...checks});
}

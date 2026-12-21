import {
  MessageMetaSchema, scanTextForSecrets, type Message, type MessageMeta, type SourceManifest,
  type CheckResult, type Diagnostic,
} from "@pressmake/cloud-contract";
import { encode, sql, type StudioContext } from "./core.js";

export function message(ctx: StudioContext, projectId: string, jobId: string, revision: number,
  phase: string, kind: Message["kind"], body: string, meta: MessageMeta) {
  return sql(ctx, `INSERT INTO studio_messages(project_id,job_id,revision,kind,body,meta_json,dedupe_key,created_at)
    SELECT project_id,?,?,?,?,?,?,? FROM studio_projects WHERE owner_id=? AND project_id=? AND archived_at IS NULL`,
    jobId, revision, kind, body, encode(MessageMetaSchema.parse(meta)), jobId + ":" + phase,
    ctx.now().toISOString(), ctx.ownerId, projectId);
}

export function turn(ctx: StudioContext, projectId: string, jobId: string, revision: number, prompt: string) {
  if (!prompt.trim()) return message(ctx, projectId, jobId, revision, "start", "milestone",
    "Project created.", {v: 1, key: "project.created"});
  if (scanTextForSecrets(prompt).length) return message(ctx, projectId, jobId, revision, "turn", "user",
    "A request with sensitive details was hidden.", {v: 1, key: "request.hidden"});
  // encodeInto stops before a partial UTF-8 sequence. The private CAS retains the full brief.
  const buffer = new Uint8Array(16384);
  const {read} = new TextEncoder().encodeInto(prompt, buffer);
  return message(ctx, projectId, jobId, revision, "turn", "user", prompt.slice(0, read),
    read < prompt.length ? {v: 1, args: {truncated: true}} : {v: 1});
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

export interface Feedback {diagnostic?: Diagnostic; checks?: CheckResult[]}

export function repairableFailure(feedback: Feedback) {
  const boot = feedback.checks?.find(c => c.purpose === "boot");
  return !!feedback.diagnostic || (boot?.result === "failed" &&
    ["BOOT_FAILED", "BLANK_FRAME", "PAGE_OR_RESOURCE_ERROR", "TIMEOUT_FIRST_FRAME", "TIMEOUT_READY",
      "TIMEOUT_INPUT_READY", "INVALID_ENVELOPE", "UNEXPECTED_MESSAGE"].includes(boot.reason ?? "BOOT_FAILED"));
}

export function completion(ctx: StudioContext, projectId: string, jobId: string, revision: number,
  feedback: Feedback, errorCode?: string, diagnosticId?: string) {
  const boot = feedback.checks?.find(c => c.purpose === "boot");
  const checks = feedback.checks ? {checks: feedback.checks} : {};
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

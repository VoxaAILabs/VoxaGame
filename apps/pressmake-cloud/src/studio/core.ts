import {
  StudioProjectSchema, StudioRevisionSchema, StudioJobSchema, type StudioErrorCode, type WorkspaceError, type WorkspaceAdapters,
  type StudioJob, type StudioProject, type StudioEvent,
} from "@pressmake/cloud-contract";
import type { FeatureServices } from "../feature-routes.js";
import type { D1PreparedStatement } from "../cf-types.js";
import { PlayIdSchema, canonicalJson } from "./wire.js";
import { sha256Hex } from "../auth/pkce.js";

export interface StudioContext extends Pick<FeatureServices, "repository" | "objects" | "now"> {
  // Supplied by authenticated Worker code, never taken from a command body.
  readonly ownerId: string;
  readonly adapters?: WorkspaceAdapters<StudioContext>;
}

export class StudioError extends Error {
  constructor(readonly code: StudioErrorCode, readonly status = 409,
    readonly details: Partial<Pick<WorkspaceError, "action" | "jobId" | "diagnosticId" | "check">> = {}) {
    super(code);
  }
}

export function requireStudio(ok: unknown, code: StudioErrorCode = "INVALID_SOURCE", status = 400): asserts ok {
  if (!ok) throw new StudioError(code, status);
}

export function parse<T>(schema: { safeParse(x: unknown): {success: true; data: T} | {success: false} }, x: unknown): T {
  const result = schema.safeParse(x);
  requireStudio(result.success);
  return result.data;
}

export const id = (s: unknown) => parse(PlayIdSchema, s);
export function encode(input: unknown) {
  try { return canonicalJson(input); }
  catch { throw new StudioError("INVALID_SOURCE", 400); }
}
export const digest = (input: unknown) => sha256Hex(encode(input));
export function record(row: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(row).map(([key, value]) =>
    [key.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase()), value]));
}

export function sql(ctx: StudioContext, query: string, ...params: unknown[]) {
  return ctx.repository.prepare(query).bind(...params);
}

// The next statement runs on the same SQLite connection inside the batch.
// CASE is lazy. The overflow aborts the transaction if a conditional write
// missed its target. Inspecting D1 metadata after batch() would be too late.
export async function atomic(ctx: StudioContext, code: StudioErrorCode, ...writes: D1PreparedStatement[]) {
  return conditionalBatch(ctx, code, writes);
}

export async function conditionalBatch(ctx: StudioContext, code: StudioErrorCode,
  singles: D1PreparedStatement[], many: D1PreparedStatement[] = []) {
  try {
    const statements = singles.flatMap(write =>
      [write, ctx.repository.prepare("SELECT CASE WHEN changes() <> 1 THEN abs(-9223372036854775808) END AS asserted")]);
    const result = await ctx.repository.batch([...statements, ...many]);
    if (result.length !== statements.length + many.length || result.some(r => !r.success)) throw new Error("Studio batch failed");
  } catch (error) {
    if (/integer overflow|UNIQUE constraint failed|Duplicate operation binding|append-only|Archived studio project/i.test(String(error))) {
      throw new StudioError(code, code === "REMIX_REVOKED" ? 410 : 409);
    }
    throw error;
  }
}

// Keep the original wire shape throughout the additive workspace migration.
export const projectColumns = `project_id,owner_id,engine,current_revision,best_revision,revision_count,
  writer_job_id,generation,source_release_id,source_manifest_digest,source_license_version,created_at,updated_at`;

export function projectRow(row: Record<string, unknown>): StudioProject {
  const {sourceReleaseId, sourceManifestDigest, sourceLicenseVersion, projectId, ownerId, engine,
    currentRevision, bestRevision, revisionCount, writerJobId, generation, createdAt, updatedAt} = record(row);
  return StudioProjectSchema.parse({ projectId, ownerId, engine, currentRevision, bestRevision, revisionCount,
    writerJobId, generation, createdAt, updatedAt, source: sourceReleaseId === null ? null : {
    releaseId: sourceReleaseId, manifestDigest: sourceManifestDigest, licenseVersion: sourceLicenseVersion,
  } });
}

// v1 reads also run during the interval between the compatibility release and 0008.
export async function archiveFilter(ctx: StudioContext) {
  const installed = await sql(ctx, "SELECT 1 FROM sqlite_master WHERE type='table' AND name='studio_messages'").first();
  return installed ? " AND archived_at IS NULL" : "";
}

export async function project(ctx: StudioContext, projectId: string) {
  const row = await sql(ctx, `SELECT ${projectColumns} FROM studio_projects WHERE owner_id=? AND project_id=?` + await archiveFilter(ctx),
    ctx.ownerId, projectId).first();
  requireStudio(row, "PROJECT_FORBIDDEN", 404);
  return projectRow(row);
}

export async function revision(ctx: StudioContext, projectId: string, number: number) {
  const row = await sql(ctx, `SELECT r.* FROM studio_revisions r JOIN studio_projects p USING(project_id)
    WHERE p.archived_at IS NULL AND p.owner_id=? AND r.project_id=? AND r.revision=?`, ctx.ownerId, projectId, number).first();
  requireStudio(row, "PROJECT_FORBIDDEN", 404);
  return StudioRevisionSchema.parse(record(row));
}

export async function job(ctx: StudioContext, jobId: string): Promise<StudioJob> {
  const row = await sql(ctx, `SELECT j.* FROM studio_jobs j JOIN studio_projects p USING(project_id)
    WHERE j.job_id=? AND j.user_id=? AND p.archived_at IS NULL`, jobId, ctx.ownerId).first();
  requireStudio(row, "PROJECT_FORBIDDEN", 404);
  return StudioJobSchema.parse(record(row));
}

export async function command(ctx: StudioContext, commandId: string, payload: unknown,
  execute: (hash: string) => Promise<StudioJob>) {
  const hash = await digest(payload);
  async function replay() {
    const row = await sql(ctx, "SELECT * FROM studio_jobs WHERE user_id=? AND command_id=?",
      ctx.ownerId, id(commandId)).first();
    if (!row) return null;
    const existing = StudioJobSchema.parse(record(row));
    await project(ctx, existing.projectId);
    requireStudio(existing.payloadDigest === hash, "COMMAND_CONFLICT", 409);
    return existing;
  }
  const prior = await replay();
  if (prior) return prior;
  try { return await execute(hash); }
  catch (err) {
    // Includes simultaneous starts and a lost response after D1 commit.
    const concurrent = await replay();
    if (concurrent) return concurrent;
    throw err;
  }
}

type EventDetails = Pick<StudioEvent, "revision" | "operationId" | "usage" | "buildId" | "errorCode">;
export function event(ctx: StudioContext, jobId: string, kind: StudioEvent["kind"], details: EventDetails = {}) {
  // Allocate in SQL. The migration trigger advances last_seq even if older
  // events have been pruned. Late usage preserves the terminal job status.
  const now = ctx.now().toISOString();
  return sql(ctx, `INSERT INTO studio_events(job_id,seq,kind,payload_json,created_at)
    SELECT job_id,last_seq+1,
      CASE WHEN status IN ('succeeded','failed','cancelled') THEN 'terminal' ELSE ? END,
      json_patch(json_object('jobId',job_id,'seq',last_seq+1,'stage',stage,'status',status,'at',?),?),?
    FROM studio_jobs WHERE user_id=? AND job_id=?`, kind, now, encode(details), now, ctx.ownerId, jobId);
}

import {
  FRAME_LIMIT, FRAME_PHASES, DeviceFrameSchema, FrameSetSchema, ReviewTaskSchema,
  type DeviceFrame, type ReviewTask,
} from "@pressmake/cloud-contract";
import { sha256Hex } from "../auth/pkce.js";
import { atomic, digest, encode, event, id, parse, requireStudio, sql, StudioError, type StudioContext } from "./core.js";
import { readLimited, staticPng } from "./covers.js";
import { evidenceGrant } from "./preview.js";
import { readJson, readVerified, store, storeJson, tenant } from "./sources.js";

const mountKey = (ctx: StudioContext, f: DeviceFrame) =>
  tenant(ctx) + "/device/" + f.mountId + "/" + f.generation + "/" + f.phase;
const indexKey = async (ctx: StudioContext, projectId: string, revision: number, plan: ReviewTask["actionPlan"]) =>
  tenant(ctx) + "/paired/" + projectId + "/" + revision + "/" + await digest(plan);

async function frameIndex(ctx: StudioContext, key: string) {
  const pointer = await ctx.objects.get(key);
  if (!pointer || pointer.size !== 64) return null;
  const hash = id(await pointer.text());
  return parse(FrameSetSchema, await readJson(ctx, tenant(ctx) + "/cas/" + hash, hash));
}

export async function readPair(ctx: StudioContext, task: ReviewTask) {
  const {target, baseBest, actionPlan} = task;
  if (!baseBest) return null;
  const load = async (revision: number) => {
    const frames = await frameIndex(ctx, await indexKey(ctx, target.projectId, revision, actionPlan));
    if (!frames) return null;
    const first = frames[0]!;
    const valid = await sql(ctx, `SELECT 1 FROM studio_builds b JOIN studio_projects p USING(project_id)
      WHERE p.owner_id=? AND p.archived_at IS NULL AND b.project_id=? AND b.revision=? AND b.build_id=?
      AND b.artifact_digest=? AND b.kind='formal' AND b.status<>'rejected'`,
      ctx.ownerId, target.projectId, revision, first.buildId, first.artifactDigest).first();
    return valid && first.actionId === actionPlan.actionId && first.seed === actionPlan.seed ? frames : null;
  };
  const candidate = await load(target.revision);
  const baseline = await load(baseBest);
  if (!baseline || !candidate || candidate[0]!.buildId !== task.buildId ||
      candidate[0]!.jobId !== target.jobId || candidate[0]!.artifactDigest !== task.artifactDigest) return null;
  return {candidate, baseline};
}

// Waiting reviews hold neither a runner nor a writer. Only a complete pair can
// reacquire the exact generation that produced the formal milestone.
export async function wakeReview(ctx: StudioContext, projectId: string) {
  const row = await sql(ctx, `SELECT j.job_id,j.payload_digest,j.generation FROM studio_jobs j
    JOIN studio_projects p USING(project_id) WHERE j.project_id=? AND j.user_id=? AND p.owner_id=j.user_id
    AND p.archived_at IS NULL AND p.current_revision=j.base_revision AND p.writer_job_id IS NULL
    AND p.generation=j.generation AND j.stage='review' AND j.status='waiting' AND j.cancelled_at IS NULL`,
    projectId, ctx.ownerId).first<{job_id: string; payload_digest: string; generation: number}>();
  if (!row) return;
  const task = parse(ReviewTaskSchema, await readJson(ctx, tenant(ctx) + "/cas/" + row.payload_digest, row.payload_digest));
  if (!await readPair(ctx, task)) return;
  await atomic(ctx, "STALE_LEASE",
    sql(ctx, `UPDATE studio_projects SET writer_job_id=? WHERE project_id=? AND owner_id=? AND generation=?
      AND current_revision=? AND best_revision IS ? AND writer_job_id IS NULL AND archived_at IS NULL`,
      row.job_id, projectId, ctx.ownerId, row.generation, task.target.revision, task.baseBest),
    sql(ctx, `UPDATE studio_jobs SET status='queued',claimable_at=? WHERE job_id=? AND status='waiting'
      AND generation=? AND stage='review' AND cancelled_at IS NULL`, ctx.now().toISOString(), row.job_id, row.generation),
    event(ctx, row.job_id, "stage", {revision: task.target.revision}));
}

export async function readDeviceFrame(ctx: StudioContext, frame: DeviceFrame) {
  return readVerified(ctx, mountKey(ctx, frame) + ".png", frame.frameDigest);
}

export async function uploadDeviceFrame(ctx: StudioContext, request: Request) {
  const header = request.headers.get("x-studio-frame");
  requireStudio(request.headers.get("content-type") === "image/png" && header && header.length <= 6144);
  let raw;
  try { raw = JSON.parse(header); } catch { throw new StudioError("INVALID_SOURCE", 400); }
  const f = parse(DeviceFrameSchema, raw);
  await evidenceGrant(ctx, f);
  const key = mountKey(ctx, f);
  const existing = await ctx.objects.get(key);
  if (existing) requireStudio(await existing.text() === encode(f), "OPERATION_CONFLICT", 409);
  const bytes = await readLimited(request, FRAME_LIMIT);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const {width, height} = f.viewport;
  requireStudio(bytes.length >= 45 && view.getUint32(0) === 0x89504e47 && view.getUint32(16) === width &&
    view.getUint32(20) === height && await sha256Hex(bytes) === f.frameDigest);
  await staticPng(bytes, view, width, height, true);
  await evidenceGrant(ctx, f);
  await store(ctx, key + ".png", bytes, f.frameDigest);
  await store(ctx, key, encode(f), await digest(f));
  await evidenceGrant(ctx, f);
  const frames = [];
  for (const phase of FRAME_PHASES) {
    const meta = await ctx.objects.get(mountKey(ctx, {...f, phase}));
    if (!meta) return {authority: f.authority, complete: false};
    frames.push(await meta.json());
  }
  const set = parse(FrameSetSchema, frames);
  await evidenceGrant(ctx, f);
  const formal = await sql(ctx, `SELECT 1 FROM studio_builds b JOIN studio_revisions r USING(project_id,revision)
    WHERE b.build_id=? AND b.kind='formal' AND r.job_id=?`, f.buildId, f.jobId).first();
  if (formal) {
    const pointer = await storeJson(ctx, set);
    const index = await indexKey(ctx, f.projectId, f.revision, {seed: f.seed, actionId: f.actionId});
    await ctx.objects.put(index, pointer, {onlyIf: {etagDoesNotMatch: "*"}});
    await evidenceGrant(ctx, f);
    await wakeReview(ctx, f.projectId);
  }
  return {authority: f.authority, complete: true};
}

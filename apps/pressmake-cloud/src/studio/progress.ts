import { requireStudio, record, sql, type StudioContext } from "./core.js";
import { readJson, tenant } from "./sources.js";
import { StudioProgressSchema } from "./wire.js";

export async function progress(ctx: StudioContext, jobId: string, after?: number) {
  // Read the high water mark and the page in one consistent snapshot.
  const [head, page] = await ctx.repository.batch([
    sql(ctx, `SELECT j.job_id,j.last_seq AS seq,j.stage,j.status,j.checkpoint_digest,
      COALESCE((SELECT MAX(r.revision) FROM studio_revisions r
        WHERE r.project_id=j.project_id AND r.job_id=j.job_id),j.base_revision) AS revision
      FROM studio_jobs j JOIN studio_projects p USING(project_id) WHERE p.archived_at IS NULL AND j.job_id=? AND j.user_id=?`, jobId, ctx.ownerId),
    sql(ctx, `SELECT e.seq,e.kind,e.payload_json FROM studio_events e JOIN studio_jobs j USING(job_id)
      JOIN studio_projects p USING(project_id) WHERE p.archived_at IS NULL AND e.job_id=? AND j.user_id=? AND e.seq>? ORDER BY e.seq LIMIT 128`, jobId, ctx.ownerId, after ?? -1),
  ]);
  const row = head?.results[0];
  requireStudio(row && page, "PROJECT_FORBIDDEN", 404);
  if (after === undefined || after > Number(row.seq) ||
    (after < Number(row.seq) && !page.results.length) ||
    page.results.some((r, i) => r.seq !== after + i + 1)) {
    const {checkpointDigest, ...fields} = record(row);
    // Terminal results remain reachable even if every event was pruned. Never
    // interpret the runner's private, nonterminal checkpoint as wire data.
    const result = typeof checkpointDigest === "string" && ["succeeded", "failed"].includes(String(row.status))
      ? await readJson(ctx, tenant(ctx) + "/cas/" + checkpointDigest, checkpointDigest) : {};
    const snapshot = StudioProgressSchema.parse({type: "snapshot", data: {
      ...fields, at: ctx.now().toISOString(),
      ...result && typeof result === "object" && "checkedRevision" in result ? {revision: result.checkedRevision} : {},
      ...result && typeof result === "object" && "buildId" in result ? {buildId: result.buildId} : {},
      ...result && typeof result === "object" && "errorCode" in result ? {errorCode: result.errorCode} : {},
    }});
    return {snapshot};
  }
  return {events: page.results.map(r => StudioProgressSchema.parse({
    type: "event", data: {...JSON.parse(String(r.payload_json)), kind: r.kind},
  }))};
}

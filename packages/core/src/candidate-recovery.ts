// A build can verify unchanged bytes. Keep that binding for evidence, but
// continuing from it would be identical to retrying the prompt on its base.
export function hasCandidateProgress(base: string | null | undefined, candidate: string | undefined): candidate is string {
  return Boolean(base && candidate && base !== candidate);
}

// Older workers persisted the sealed build but only wrote the baseline on a normal
// exit. A numbered revision is immutable. A pre-v1 baseline is provable only at
// the same CAS and for engines without an in-place legacy baseline upgrade.
export const recoverableCandidatesSql = `
  SELECT a.attempt_id, a.project_id, a.base_revision, a.base_cas_version,
         a.candidate_source_rev, a.finished_at, a.error_code,
         COALESCE(a.failure_base_source_rev, CASE
           WHEN a.error_code = 'WORKER_EPOCH_FENCED' AND a.candidate_digest_hex IS NOT NULL THEN
             CASE WHEN a.base_revision > 0 THEN r.source_rev
                  WHEN a.base_revision = 0 AND p.engine_id != 'godot-4'
                    AND p.preview_rev IS NULL AND p.cas_version = a.base_cas_version
                    THEN p.baseline_source_rev END
         END) AS base_source_rev
  FROM attempts a
  JOIN projects p ON p.project_id = a.project_id
  LEFT JOIN revisions r ON r.project_id = a.project_id AND r.revision = a.base_revision
  WHERE a.status IN ('failed', 'rejected', 'cancelled') AND a.candidate_source_rev IS NOT NULL
`;

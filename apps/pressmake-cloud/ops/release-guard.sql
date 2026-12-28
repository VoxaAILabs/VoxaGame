SELECT (SELECT count(*) FROM studio_projects WHERE writer_job_id IS NOT NULL) AS writers,
  (SELECT count(*) FROM studio_jobs WHERE status IN ('queued','waiting','running')
     OR lease_owner IS NOT NULL OR lease_expires_at IS NOT NULL) AS busy_jobs,
  (SELECT count(*) FROM studio_operations WHERE status NOT IN ('settled','refunded')) AS unsettled,
  (SELECT count(*) FROM studio_accounts WHERE reserved<>0) AS holds,
  (SELECT count(*) FROM play_profile_checks WHERE lease_owner IS NOT NULL OR lease_until IS NOT NULL) AS renewing,
  (SELECT count(*) FROM studio_preview_grants
     WHERE revoked_at IS NULL AND julianday(expires_at)>julianday('now')) AS previews,
  (SELECT count(*) FROM publish_sessions
     WHERE status='open' AND julianday(expires_at)>julianday('now')) AS publishing,
  (SELECT count(*) FROM studio_text_receipts t LEFT JOIN studio_operations o USING(operation_id)
     WHERE o.operation_id IS NULL OR o.status NOT IN ('settled','refunded')) AS orphan,
  (SELECT count(*) FROM studio_operations
     WHERE status='settled' AND (actual IS NULL OR receipt_digest IS NULL)) AS missing_proofs,
  (SELECT count(*) FROM (
    SELECT a.account_id FROM studio_accounts a LEFT JOIN studio_ledger l USING(account_id)
    GROUP BY a.account_id HAVING coalesce(sum(l.reserved_delta),0)<>a.reserved
  )) AS hold_mismatch,
  (SELECT count(*) FROM (
    SELECT o.operation_id FROM studio_operations o
    LEFT JOIN studio_ledger l INDEXED BY studio_single_charge
      ON o.account_id=l.account_id AND o.operation_id=l.operation_id AND l.kind<>'correct'
    WHERE o.status IN ('settled','refunded')
    GROUP BY o.operation_id
    HAVING count(l.event_key)<>2 OR sum(l.kind='reserve')<>1 OR sum(l.kind IN ('settle','refund'))<>1
      OR sum(l.reserved_delta)<>0 OR sum(l.available_delta)<>-coalesce(o.actual,0)
  )) AS base_mismatch;

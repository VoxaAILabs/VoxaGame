-- A reconciliation joins every operation to its own ledger entries. The
-- history index starts with account_id, but orders by time, so it can revisit
-- the entire account for each operation. Include corrections for FK lookups.
CREATE INDEX studio_ledger_operation ON studio_ledger(account_id, operation_id);

-- Job status checks and review history filter by job without a status.
-- studio_reconcile starts with status and cannot seek directly by job.
CREATE INDEX studio_operations_by_job ON studio_operations(job_id);

-- One due-time range covers both fresh work and expired leases. Keep finished
-- jobs and cancelled work out of the polling index.
CREATE INDEX studio_job_due ON studio_jobs(
  CASE status WHEN 'queued' THEN claimable_at ELSE lease_expires_at END
) WHERE status IN ('queued','running') AND cancelled_at IS NULL;

-- A renewal claim only needs profiles that were scheduled for a retry.
CREATE INDEX play_scheduled_renewal ON play_profile_checks(next_attempt_at)
  WHERE lease_owner IS NULL AND next_attempt_at IS NOT NULL;

-- Bound the optional trial cleanup to expired rows. Preserve the existing
-- Julian-day comparison for credits, including timestamps with offsets.
CREATE INDEX trial_slot_expiry ON trial_slots(state, expires_at);
CREATE INDEX trial_allocation_expiry ON trial_allocations(state, expires_at);
CREATE INDEX trial_credit_day ON trial_credits(julianday(seen_at));

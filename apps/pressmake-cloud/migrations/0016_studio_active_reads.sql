CREATE INDEX IF NOT EXISTS idx_studio_revisions_job
ON studio_revisions(project_id, job_id, revision DESC);

CREATE INDEX IF NOT EXISTS idx_studio_messages_repair
ON studio_messages(project_id, revision, message_id DESC)
WHERE kind = 'repair';

CREATE INDEX IF NOT EXISTS idx_studio_checks_build_profile
ON studio_checks(build_id, purpose, device_profile);

CREATE INDEX IF NOT EXISTS idx_studio_preview_grants_active
ON studio_preview_grants(project_id, user_id)
WHERE revoked_at IS NULL;

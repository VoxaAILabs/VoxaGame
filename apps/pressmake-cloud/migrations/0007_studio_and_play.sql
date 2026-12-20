-- Drafts have no synthetic release. Create the project first, then claim a job,
-- append a revision and advance the project pointers in one conditional batch.
CREATE TABLE studio_projects (
  project_id TEXT NOT NULL PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id),
  engine TEXT NOT NULL CHECK (engine IN ('phaser-2d','three-3d')),
  current_revision INTEGER,
  best_revision INTEGER,
  revision_count INTEGER NOT NULL DEFAULT 0 CHECK (revision_count >= 0),
  writer_job_id TEXT,
  generation INTEGER NOT NULL DEFAULT 0 CHECK (generation >= 0),
  source_release_id TEXT REFERENCES releases(release_id),
  source_manifest_digest TEXT,
  source_license_version TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (project_id, owner_id),
  CHECK ((source_release_id IS NULL) = (source_manifest_digest IS NULL)
     AND (source_release_id IS NULL) = (source_license_version IS NULL)),
  CHECK (current_revision <= revision_count AND best_revision <= revision_count),
  FOREIGN KEY (project_id, current_revision) REFERENCES studio_revisions(project_id, revision),
  FOREIGN KEY (project_id, best_revision) REFERENCES studio_revisions(project_id, revision),
  FOREIGN KEY (project_id, writer_job_id) REFERENCES studio_jobs(project_id, job_id)
) STRICT;
CREATE INDEX studio_project_library ON studio_projects(owner_id, updated_at DESC, project_id);

CREATE TABLE studio_jobs (
  job_id TEXT NOT NULL PRIMARY KEY,
  project_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  command_id TEXT NOT NULL,
  payload_digest TEXT NOT NULL,
  base_revision INTEGER NOT NULL CHECK (base_revision >= 0),
  kind TEXT NOT NULL CHECK (kind IN ('author','build','check','publish')),
  stage TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued','running','waiting','succeeded','failed','cancelled')),
  lease_owner TEXT,
  lease_expires_at TEXT,
  generation INTEGER NOT NULL DEFAULT 0 CHECK (generation >= 0),
  checkpoint_digest TEXT,
  cancelled_at TEXT,
  claimable_at TEXT NOT NULL,
  last_seq INTEGER NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
  UNIQUE (user_id, command_id),
  UNIQUE (project_id, job_id),
  CHECK ((lease_owner IS NULL) = (lease_expires_at IS NULL)),
  FOREIGN KEY (project_id, user_id) REFERENCES studio_projects(project_id, owner_id)
) STRICT;
CREATE INDEX studio_job_claim ON studio_jobs(status, claimable_at, job_id);
CREATE INDEX studio_job_reclaim ON studio_jobs(status, lease_expires_at, job_id);
CREATE TRIGGER studio_job_monotonic BEFORE UPDATE ON studio_jobs
WHEN NEW.generation < OLD.generation OR NEW.last_seq < OLD.last_seq
BEGIN
  SELECT RAISE(ABORT, 'Stale job generation or sequence');
END;
CREATE TRIGGER studio_project_monotonic BEFORE UPDATE ON studio_projects
WHEN NEW.generation < OLD.generation OR NEW.revision_count < OLD.revision_count
BEGIN
  SELECT RAISE(ABORT, 'Stale project generation or revision');
END;

CREATE TABLE studio_revisions (
  project_id TEXT NOT NULL REFERENCES studio_projects(project_id),
  revision INTEGER NOT NULL CHECK (revision > 0),
  parent_revision INTEGER,
  job_id TEXT NOT NULL,
  brief_digest TEXT NOT NULL,
  constraints_digest TEXT NOT NULL,
  source_manifest_digest TEXT NOT NULL,
  asset_manifest_digest TEXT NOT NULL,
  config_digest TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (project_id, revision),
  UNIQUE (project_id, revision, source_manifest_digest),
  CHECK ((revision = 1 AND parent_revision IS NULL)
    OR (revision > 1 AND parent_revision IS NOT NULL AND parent_revision < revision)),
  FOREIGN KEY (project_id, parent_revision) REFERENCES studio_revisions(project_id, revision),
  FOREIGN KEY (project_id, job_id) REFERENCES studio_jobs(project_id, job_id)
) STRICT;

CREATE TABLE studio_events (
  job_id TEXT NOT NULL REFERENCES studio_jobs(job_id),
  seq INTEGER NOT NULL CHECK (seq > 0),
  kind TEXT NOT NULL CHECK (kind IN ('stage','checkpoint','mount','usage','settlement','terminal')),
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  created_at TEXT NOT NULL,
  PRIMARY KEY (job_id, seq)
) STRICT;
CREATE INDEX studio_event_expiry ON studio_events(created_at);
-- Keep the high water mark even after expired event rows have been pruned.
CREATE TRIGGER studio_event_sequence BEFORE INSERT ON studio_events
BEGIN
  UPDATE studio_jobs SET last_seq = NEW.seq WHERE job_id = NEW.job_id AND last_seq < NEW.seq;
  SELECT RAISE(ABORT, 'Stale event sequence') WHERE changes() <> 1;
END;
CREATE TRIGGER studio_event_no_update BEFORE UPDATE ON studio_events
BEGIN
  SELECT RAISE(ABORT, 'Events are immutable');
END;

CREATE TABLE studio_builds (
  build_id TEXT NOT NULL PRIMARY KEY,
  project_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  source_manifest_digest TEXT NOT NULL,
  compiler_digest TEXT NOT NULL,
  dependency_lock TEXT NOT NULL,
  runtime_version TEXT NOT NULL,
  overlay_digest TEXT NOT NULL,
  publish_config_digest TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  artifact_digest TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('preview','formal')),
  status TEXT NOT NULL CHECK (status IN ('sealed','verified','rejected')),
  UNIQUE (project_id, build_id),
  UNIQUE (build_id, artifact_digest),
  UNIQUE (project_id, revision, source_manifest_digest, compiler_digest, dependency_lock,
          runtime_version, overlay_digest, publish_config_digest, policy_version, kind),
  FOREIGN KEY (project_id, revision, source_manifest_digest)
    REFERENCES studio_revisions(project_id, revision, source_manifest_digest)
) STRICT;

CREATE TABLE studio_preview_grants (
  capability_hash TEXT NOT NULL PRIMARY KEY,
  user_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  build_id TEXT NOT NULL,
  parent_origin TEXT NOT NULL,
  host TEXT NOT NULL UNIQUE,
  mount_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation > 0),
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  UNIQUE (mount_id, generation),
  FOREIGN KEY (project_id, user_id) REFERENCES studio_projects(project_id, owner_id),
  FOREIGN KEY (project_id, build_id) REFERENCES studio_builds(project_id, build_id)
) STRICT;
CREATE INDEX studio_grant_expiry ON studio_preview_grants(expires_at);

CREATE TABLE studio_checks (
  check_id TEXT NOT NULL PRIMARY KEY,
  build_id TEXT NOT NULL,
  artifact_digest TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('boot','play','featured')),
  device_profile TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  checker_id TEXT NOT NULL,
  authority TEXT NOT NULL CHECK (authority = 'trusted_checker'),
  challenge_digest TEXT NOT NULL UNIQUE,
  receipt_digest TEXT NOT NULL UNIQUE,
  checked_at TEXT NOT NULL,
  expires_at TEXT NOT NULL CHECK (expires_at > checked_at),
  result TEXT NOT NULL CHECK (result IN ('passed','failed','unverified')),
  UNIQUE (check_id, artifact_digest),
  FOREIGN KEY (build_id, artifact_digest) REFERENCES studio_builds(build_id, artifact_digest)
) STRICT;
CREATE INDEX studio_check_reuse ON studio_checks(artifact_digest, purpose, device_profile, policy_version, result, expires_at);

CREATE TABLE studio_accounts (
  account_id TEXT NOT NULL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  unit TEXT NOT NULL,
  available INTEGER NOT NULL CHECK (available >= 0),
  reserved INTEGER NOT NULL CHECK (reserved >= 0),
  version INTEGER NOT NULL DEFAULT 0 CHECK (version >= 0),
  UNIQUE (tenant_id, unit)
) STRICT;

CREATE TABLE studio_operations (
  operation_id TEXT NOT NULL PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES studio_accounts(account_id),
  job_id TEXT NOT NULL REFERENCES studio_jobs(job_id),
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  effort TEXT NOT NULL,
  request_digest TEXT NOT NULL,
  external_job_id TEXT,
  reserved INTEGER NOT NULL CHECK (reserved >= 0),
  actual INTEGER CHECK (actual >= 0),
  receipt_digest TEXT,
  status TEXT NOT NULL CHECK (status IN ('reserved','submitted','reconciling','settled','refunded')),
  CHECK (status <> 'settled' OR (actual IS NOT NULL AND receipt_digest IS NOT NULL)),
  UNIQUE (provider, external_job_id),
  UNIQUE (account_id, operation_id)
) STRICT;
CREATE TRIGGER studio_operation_no_replace BEFORE INSERT ON studio_operations
WHEN EXISTS (SELECT 1 FROM studio_operations WHERE operation_id = NEW.operation_id
  OR (provider = NEW.provider AND external_job_id = NEW.external_job_id))
BEGIN
  SELECT RAISE(ABORT, 'Duplicate operation binding');
END;
CREATE INDEX studio_reconcile ON studio_operations(status, job_id);
CREATE TRIGGER studio_operation_binding BEFORE UPDATE OF operation_id, account_id, job_id, provider,
  model, effort, request_digest ON studio_operations
WHEN NEW.operation_id <> OLD.operation_id OR NEW.account_id <> OLD.account_id OR NEW.job_id <> OLD.job_id
  OR NEW.provider <> OLD.provider OR NEW.model <> OLD.model OR NEW.effort <> OLD.effort
  OR NEW.request_digest <> OLD.request_digest
BEGIN
  SELECT RAISE(ABORT, 'Operation binding is immutable');
END;

CREATE TABLE studio_ledger (
  event_key TEXT NOT NULL PRIMARY KEY,
  account_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('reserve','settle','refund','correct')),
  available_delta INTEGER NOT NULL,
  reserved_delta INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (account_id, operation_id) REFERENCES studio_operations(account_id, operation_id)
) STRICT;
CREATE UNIQUE INDEX studio_single_charge ON studio_ledger(operation_id, kind) WHERE kind <> 'correct';
CREATE INDEX studio_account_history ON studio_ledger(account_id, created_at, event_key);

CREATE TABLE play_profiles (
  release_id TEXT NOT NULL PRIMARY KEY REFERENCES releases(release_id) ON DELETE CASCADE,
  artifact_digest TEXT NOT NULL,
  manifest_digest TEXT NOT NULL,
  contract_version INTEGER NOT NULL CHECK (contract_version > 0),
  viewport_mode TEXT NOT NULL CHECK (viewport_mode IN ('portrait','responsive','landscape')),
  device_profile TEXT NOT NULL CHECK (device_profile IN ('touch_portrait','touch_landscape','desktop_pointer')),
  input_capabilities_json TEXT NOT NULL CHECK (json_valid(input_capabilities_json)),
  graphics_json TEXT NOT NULL CHECK (json_valid(graphics_json)),
  declarations_json TEXT NOT NULL CHECK (json_valid(declarations_json)),
  transfer_tier TEXT NOT NULL CHECK (transfer_tier IN ('fast','enhanced','heavy')),
  remix_source_digest TEXT,
  check_id TEXT,
  eligibility TEXT NOT NULL CHECK (eligibility IN ('pending','eligible','featured','rejected','revoked')),
  sort_key REAL NOT NULL,
  CHECK (eligibility NOT IN ('eligible','featured') OR check_id IS NOT NULL),
  FOREIGN KEY (check_id, artifact_digest) REFERENCES studio_checks(check_id, artifact_digest)
) STRICT;
CREATE INDEX play_candidates ON play_profiles(eligibility, device_profile, sort_key DESC, release_id DESC);

CREATE TRIGGER play_profile_attestation_insert BEFORE INSERT ON play_profiles
WHEN NEW.eligibility IN ('eligible','featured') AND NOT EXISTS (
  SELECT 1 FROM releases r JOIN studio_checks c ON c.check_id = NEW.check_id
  WHERE r.release_id = NEW.release_id AND r.artifact_digest_hex = NEW.artifact_digest
    AND r.status = 'active' AND r.visibility = 'public' AND r.is_project_latest = 1 AND r.assets_purged = 0
    AND c.result = 'passed' AND c.device_profile = NEW.device_profile
    AND c.purpose IN ('play','featured') AND (NEW.eligibility <> 'featured' OR c.purpose = 'featured')
    AND julianday(c.expires_at) > julianday('now')
)
BEGIN
  SELECT RAISE(ABORT, 'Missing play attestation');
END;

CREATE TRIGGER play_profile_attestation_update BEFORE UPDATE ON play_profiles
WHEN NEW.eligibility IN ('eligible','featured') AND NOT EXISTS (
  SELECT 1 FROM releases r JOIN studio_checks c ON c.check_id = NEW.check_id
  WHERE r.release_id = NEW.release_id AND r.artifact_digest_hex = NEW.artifact_digest
    AND r.status = 'active' AND r.visibility = 'public' AND r.is_project_latest = 1 AND r.assets_purged = 0
    AND c.result = 'passed' AND c.device_profile = NEW.device_profile
    AND c.purpose IN ('play','featured') AND (NEW.eligibility <> 'featured' OR c.purpose = 'featured')
    AND julianday(c.expires_at) > julianday('now')
)
BEGIN
  SELECT RAISE(ABORT, 'Missing play attestation');
END;

CREATE TABLE play_sessions (
  session_hash TEXT NOT NULL,
  project_identity TEXT NOT NULL,
  release_id TEXT NOT NULL REFERENCES releases(release_id) ON DELETE CASCADE,
  last_seq INTEGER NOT NULL CHECK (last_seq > 0),
  active_ms INTEGER NOT NULL DEFAULT 0 CHECK (active_ms >= 0),
  replay_count INTEGER NOT NULL DEFAULT 0 CHECK (replay_count >= 0),
  completed INTEGER NOT NULL DEFAULT 0 CHECK (completed IN (0,1)),
  seen_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  PRIMARY KEY (session_hash, project_identity)
) STRICT;
CREATE INDEX play_seen ON play_sessions(session_hash, expires_at);
CREATE INDEX play_expiry ON play_sessions(expires_at);
CREATE INDEX play_window ON play_sessions(release_id, seen_at);
CREATE TRIGGER play_session_no_replace BEFORE INSERT ON play_sessions
WHEN EXISTS (SELECT 1 FROM play_sessions WHERE session_hash = NEW.session_hash AND project_identity = NEW.project_identity
  AND (release_id <> NEW.release_id OR NEW.last_seq <= last_seq OR seen_at <> NEW.seen_at
    OR NEW.active_ms < active_ms OR NEW.replay_count < replay_count OR NEW.completed < completed))
BEGIN
  SELECT RAISE(ABORT, 'Stale observation or changed presentation');
END;
CREATE TRIGGER play_session_monotonic BEFORE UPDATE ON play_sessions
WHEN NEW.last_seq <= OLD.last_seq OR NEW.active_ms < OLD.active_ms OR NEW.replay_count < OLD.replay_count
  OR NEW.completed < OLD.completed OR NEW.release_id <> OLD.release_id OR NEW.session_hash <> OLD.session_hash
  OR NEW.project_identity <> OLD.project_identity OR NEW.seen_at <> OLD.seen_at
BEGIN
  SELECT RAISE(ABORT, 'Stale observation or changed presentation');
END;

CREATE TRIGGER studio_revisions_no_update BEFORE UPDATE ON studio_revisions
BEGIN
  SELECT RAISE(ABORT, 'studio_revisions is append-only');
END;

CREATE TRIGGER studio_revisions_no_delete BEFORE DELETE ON studio_revisions
BEGIN
  SELECT RAISE(ABORT, 'studio_revisions is append-only');
END;

CREATE TRIGGER studio_revisions_no_replace BEFORE INSERT ON studio_revisions
WHEN EXISTS (SELECT 1 FROM studio_revisions WHERE project_id = NEW.project_id AND revision = NEW.revision)
BEGIN
  SELECT RAISE(ABORT, 'studio_revisions is append-only');
END;

CREATE TRIGGER studio_checks_no_update BEFORE UPDATE ON studio_checks
BEGIN
  SELECT RAISE(ABORT, 'studio_checks is append-only');
END;

CREATE TRIGGER studio_checks_no_delete BEFORE DELETE ON studio_checks
BEGIN
  SELECT RAISE(ABORT, 'studio_checks is append-only');
END;

CREATE TRIGGER studio_checks_no_replace BEFORE INSERT ON studio_checks
WHEN EXISTS (SELECT 1 FROM studio_checks WHERE check_id = NEW.check_id OR challenge_digest = NEW.challenge_digest OR receipt_digest = NEW.receipt_digest)
BEGIN
  SELECT RAISE(ABORT, 'studio_checks is append-only');
END;

CREATE TRIGGER studio_ledger_no_update BEFORE UPDATE ON studio_ledger
BEGIN
  SELECT RAISE(ABORT, 'studio_ledger is append-only');
END;

CREATE TRIGGER studio_ledger_no_delete BEFORE DELETE ON studio_ledger
BEGIN
  SELECT RAISE(ABORT, 'studio_ledger is append-only');
END;

CREATE TRIGGER studio_ledger_no_replace BEFORE INSERT ON studio_ledger
WHEN EXISTS (SELECT 1 FROM studio_ledger WHERE event_key = NEW.event_key OR (operation_id = NEW.operation_id AND kind = NEW.kind AND kind <> 'correct'))
BEGIN
  SELECT RAISE(ABORT, 'studio_ledger is append-only');
END;

-- Null bindings preserve the legacy desktop publish path. Only the managed worker
-- can supply a verified build and a matching independent boot receipt.
ALTER TABLE publish_sessions ADD COLUMN studio_build_id TEXT REFERENCES studio_builds(build_id);
ALTER TABLE publish_sessions ADD COLUMN studio_check_id TEXT REFERENCES studio_checks(check_id);
ALTER TABLE publish_sessions ADD COLUMN remix_source_digest TEXT;
ALTER TABLE publish_sessions ADD COLUMN remix_license_version TEXT;

CREATE TRIGGER managed_publish_sessions_insert BEFORE INSERT ON publish_sessions
WHEN NEW.status IN ('open','committed') AND (
  (NEW.remix_source_digest IS NULL) <> (NEW.remix_license_version IS NULL)
  OR ((NEW.studio_build_id IS NOT NULL OR NEW.studio_check_id IS NOT NULL OR NEW.remix_source_digest IS NOT NULL)
    AND NOT EXISTS (
      SELECT 1 FROM studio_builds b JOIN studio_projects p USING (project_id)
      JOIN studio_checks c ON c.build_id = b.build_id
      WHERE b.build_id = NEW.studio_build_id AND b.kind = 'formal' AND b.status = 'verified'
        AND b.artifact_digest = NEW.artifact_digest_hex AND p.owner_id = NEW.user_id
        AND c.check_id = NEW.studio_check_id AND c.purpose = 'boot' AND c.result = 'passed'
        AND julianday(c.expires_at) > julianday('now')
    ))
)
BEGIN
  SELECT RAISE(ABORT, 'Invalid managed publish binding');
END;

CREATE TRIGGER managed_publish_sessions_update BEFORE UPDATE OF studio_build_id, studio_check_id, artifact_digest_hex, remix_source_digest, remix_license_version, status ON publish_sessions
WHEN NEW.status IN ('open','committed') AND (
  (NEW.remix_source_digest IS NULL) <> (NEW.remix_license_version IS NULL)
  OR ((NEW.studio_build_id IS NOT NULL OR NEW.studio_check_id IS NOT NULL OR NEW.remix_source_digest IS NOT NULL)
    AND NOT EXISTS (
      SELECT 1 FROM studio_builds b JOIN studio_projects p USING (project_id)
      JOIN studio_checks c ON c.build_id = b.build_id
      WHERE b.build_id = NEW.studio_build_id AND b.kind = 'formal' AND b.status = 'verified'
        AND b.artifact_digest = NEW.artifact_digest_hex AND p.owner_id = NEW.user_id
        AND c.check_id = NEW.studio_check_id AND c.purpose = 'boot' AND c.result = 'passed'
        AND julianday(c.expires_at) > julianday('now')
    ))
)
BEGIN
  SELECT RAISE(ABORT, 'Invalid managed publish binding');
END;
ALTER TABLE releases ADD COLUMN studio_build_id TEXT REFERENCES studio_builds(build_id);
ALTER TABLE releases ADD COLUMN studio_check_id TEXT REFERENCES studio_checks(check_id);
ALTER TABLE releases ADD COLUMN remix_source_digest TEXT;
ALTER TABLE releases ADD COLUMN remix_license_version TEXT;

CREATE TRIGGER managed_releases_insert BEFORE INSERT ON releases
WHEN NEW.status = 'active' AND (
  (NEW.remix_source_digest IS NULL) <> (NEW.remix_license_version IS NULL)
  OR ((NEW.studio_build_id IS NOT NULL OR NEW.studio_check_id IS NOT NULL OR NEW.remix_source_digest IS NOT NULL)
    AND NOT EXISTS (
      SELECT 1 FROM studio_builds b JOIN studio_projects p USING (project_id)
      JOIN studio_checks c ON c.build_id = b.build_id
      WHERE b.build_id = NEW.studio_build_id AND b.kind = 'formal' AND b.status = 'verified'
        AND b.artifact_digest = NEW.artifact_digest_hex AND p.owner_id = NEW.author_id
        AND c.check_id = NEW.studio_check_id AND c.purpose = 'boot' AND c.result = 'passed'
        AND julianday(c.expires_at) > julianday('now')
    ))
)
BEGIN
  SELECT RAISE(ABORT, 'Invalid managed publish binding');
END;

CREATE TRIGGER managed_releases_update BEFORE UPDATE OF studio_build_id, studio_check_id, artifact_digest_hex, remix_source_digest, remix_license_version, status, visibility ON releases
WHEN NEW.status = 'active' AND (
  (NEW.remix_source_digest IS NULL) <> (NEW.remix_license_version IS NULL)
  OR ((NEW.studio_build_id IS NOT NULL OR NEW.studio_check_id IS NOT NULL OR NEW.remix_source_digest IS NOT NULL)
    AND NOT EXISTS (
      SELECT 1 FROM studio_builds b JOIN studio_projects p USING (project_id)
      JOIN studio_checks c ON c.build_id = b.build_id
      WHERE b.build_id = NEW.studio_build_id AND b.kind = 'formal' AND b.status = 'verified'
        AND b.artifact_digest = NEW.artifact_digest_hex AND p.owner_id = NEW.author_id
        AND c.check_id = NEW.studio_check_id AND c.purpose = 'boot' AND c.result = 'passed'
        AND julianday(c.expires_at) > julianday('now')
    ))
)
BEGIN
  SELECT RAISE(ABORT, 'Invalid managed publish binding');
END;

CREATE TRIGGER managed_release_requires_session_binding BEFORE INSERT ON releases
WHEN EXISTS (
  SELECT 1 FROM publish_sessions s WHERE s.release_id = NEW.release_id
    AND (s.studio_build_id IS NOT NEW.studio_build_id OR s.studio_check_id IS NOT NEW.studio_check_id
      OR s.remix_source_digest IS NOT NEW.remix_source_digest OR s.remix_license_version IS NOT NEW.remix_license_version)
)
BEGIN
  SELECT RAISE(ABORT, 'Managed publish binding changed');
END;

-- Do not couple play candidate caches to community engagement or ranking updates.
ALTER TABLE community_feed_revision ADD COLUMN play_catalog_revision INTEGER NOT NULL DEFAULT 1;

CREATE TRIGGER play_catalog_play_profiles_insert AFTER INSERT ON play_profiles
BEGIN
  UPDATE community_feed_revision SET play_catalog_revision = play_catalog_revision + 1 WHERE id = 1;
END;

CREATE TRIGGER play_catalog_play_profiles_delete AFTER DELETE ON play_profiles
BEGIN
  UPDATE community_feed_revision SET play_catalog_revision = play_catalog_revision + 1 WHERE id = 1;
END;

CREATE TRIGGER play_catalog_play_profiles_update AFTER UPDATE OF release_id, artifact_digest, manifest_digest, contract_version, viewport_mode, device_profile, input_capabilities_json, graphics_json, declarations_json, transfer_tier, remix_source_digest, check_id, eligibility ON play_profiles
WHEN OLD.release_id IS NOT NEW.release_id
  OR OLD.artifact_digest IS NOT NEW.artifact_digest
  OR OLD.manifest_digest IS NOT NEW.manifest_digest
  OR OLD.contract_version IS NOT NEW.contract_version
  OR OLD.viewport_mode IS NOT NEW.viewport_mode
  OR OLD.device_profile IS NOT NEW.device_profile
  OR OLD.input_capabilities_json IS NOT NEW.input_capabilities_json
  OR OLD.graphics_json IS NOT NEW.graphics_json
  OR OLD.declarations_json IS NOT NEW.declarations_json
  OR OLD.transfer_tier IS NOT NEW.transfer_tier
  OR OLD.remix_source_digest IS NOT NEW.remix_source_digest
  OR OLD.check_id IS NOT NEW.check_id
  OR OLD.eligibility IS NOT NEW.eligibility
BEGIN
  UPDATE community_feed_revision SET play_catalog_revision = play_catalog_revision + 1 WHERE id = 1;
END;

CREATE TRIGGER play_catalog_releases_update AFTER UPDATE OF status, visibility, is_project_latest, assets_purged, allow_remix, remix_source_digest, remix_license_version, studio_build_id, studio_check_id, title, description, tags_json, cover_extension, artifact_digest_hex ON releases
WHEN OLD.status IS NOT NEW.status
  OR OLD.visibility IS NOT NEW.visibility
  OR OLD.is_project_latest IS NOT NEW.is_project_latest
  OR OLD.assets_purged IS NOT NEW.assets_purged
  OR OLD.allow_remix IS NOT NEW.allow_remix
  OR OLD.remix_source_digest IS NOT NEW.remix_source_digest
  OR OLD.remix_license_version IS NOT NEW.remix_license_version
  OR OLD.studio_build_id IS NOT NEW.studio_build_id
  OR OLD.studio_check_id IS NOT NEW.studio_check_id
  OR OLD.title IS NOT NEW.title
  OR OLD.description IS NOT NEW.description
  OR OLD.tags_json IS NOT NEW.tags_json
  OR OLD.cover_extension IS NOT NEW.cover_extension
  OR OLD.artifact_digest_hex IS NOT NEW.artifact_digest_hex
BEGIN
  UPDATE community_feed_revision SET play_catalog_revision = play_catalog_revision + 1 WHERE id = 1;
END;

CREATE TRIGGER play_catalog_projects_update AFTER UPDATE OF latest_release_id, visibility, status, slug ON projects
WHEN OLD.latest_release_id IS NOT NEW.latest_release_id
  OR OLD.visibility IS NOT NEW.visibility
  OR OLD.status IS NOT NEW.status
  OR OLD.slug IS NOT NEW.slug
BEGIN
  UPDATE community_feed_revision SET play_catalog_revision = play_catalog_revision + 1 WHERE id = 1;
END;

CREATE TRIGGER play_catalog_users_update AFTER UPDATE OF suspended_at, display_name, handle, avatar_url ON users
WHEN OLD.suspended_at IS NOT NEW.suspended_at
  OR OLD.display_name IS NOT NEW.display_name
  OR OLD.handle IS NOT NEW.handle
  OR OLD.avatar_url IS NOT NEW.avatar_url
BEGIN
  UPDATE community_feed_revision SET play_catalog_revision = play_catalog_revision + 1 WHERE id = 1;
END;

-- Apply as one D1 migration batch before deploying readers. A virtual column
-- classifies existing rows AND old writers without a backfill or mutable default.
CREATE TABLE studio_static_attestations (
  attestation_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  studio_build_id TEXT NOT NULL,
  source_digest TEXT NOT NULL CHECK(length(source_digest)=64),
  artifact_digest TEXT NOT NULL CHECK(length(artifact_digest)=64),
  manifest_digest TEXT NOT NULL CHECK(length(manifest_digest)=64),
  sdk_version TEXT NOT NULL,
  scanner_version TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  issuer_kid TEXT NOT NULL,
  checked_at TEXT NOT NULL CHECK(julianday(checked_at) IS NOT NULL),
  result TEXT NOT NULL CHECK(result IN ('passed','rejected')),
  signature TEXT NOT NULL CHECK(length(signature)=86),
  challenge_digest TEXT NOT NULL UNIQUE CHECK(length(challenge_digest)=64),
  signature_digest TEXT NOT NULL UNIQUE CHECK(length(signature_digest)=64),
  FOREIGN KEY(project_id,owner_id) REFERENCES studio_projects(project_id,owner_id),
  FOREIGN KEY(project_id,revision,source_digest) REFERENCES studio_revisions(project_id,revision,source_manifest_digest),
  FOREIGN KEY(studio_build_id,artifact_digest) REFERENCES studio_builds(build_id,artifact_digest)
) STRICT;
CREATE INDEX static_by_build ON studio_static_attestations(studio_build_id, result);
CREATE TRIGGER static_attestation_insert BEFORE INSERT ON studio_static_attestations
WHEN EXISTS (SELECT 1 FROM studio_static_attestations WHERE attestation_id=NEW.attestation_id
  OR signature_digest=NEW.signature_digest OR challenge_digest=NEW.challenge_digest)
  OR NOT EXISTS (SELECT 1 FROM studio_builds b WHERE b.build_id=NEW.studio_build_id
    AND b.kind='formal' AND b.status<>'rejected' AND b.project_id=NEW.project_id AND b.revision=NEW.revision
    AND b.source_manifest_digest=NEW.source_digest AND b.artifact_digest=NEW.artifact_digest
    AND b.policy_version=NEW.policy_version AND b.runtime_version=NEW.sdk_version)
BEGIN
  SELECT RAISE(ABORT,'Invalid static attestation');
END;

CREATE TABLE studio_static_revocations (
  attestation_id TEXT PRIMARY KEY REFERENCES studio_static_attestations(attestation_id),
  revoked_at TEXT NOT NULL CHECK(julianday(revoked_at) IS NOT NULL),
  reason TEXT NOT NULL
) STRICT;
CREATE TRIGGER static_revocation_insert BEFORE INSERT ON studio_static_revocations
WHEN EXISTS (SELECT 1 FROM studio_static_revocations WHERE attestation_id=NEW.attestation_id)
BEGIN
  SELECT RAISE(ABORT,'Revocation is final');
END;
CREATE TRIGGER studio_static_attestations_no_update BEFORE UPDATE ON studio_static_attestations
BEGIN
  SELECT RAISE(ABORT,'Static evidence is append-only');
END;
CREATE TRIGGER studio_static_attestations_no_delete BEFORE DELETE ON studio_static_attestations
BEGIN
  SELECT RAISE(ABORT,'Static evidence is append-only');
END;
CREATE TRIGGER studio_static_revocations_no_update BEFORE UPDATE ON studio_static_revocations
BEGIN
  SELECT RAISE(ABORT,'Static evidence is append-only');
END;
CREATE TRIGGER studio_static_revocations_no_delete BEFORE DELETE ON studio_static_revocations
BEGIN
  SELECT RAISE(ABORT,'Static evidence is append-only');
END;

CREATE VIEW studio_valid_static AS
SELECT a.* FROM studio_static_attestations a
JOIN studio_builds b ON b.build_id=a.studio_build_id AND b.project_id=a.project_id
  AND b.revision=a.revision AND b.source_manifest_digest=a.source_digest AND b.artifact_digest=a.artifact_digest
  AND b.policy_version=a.policy_version AND b.runtime_version=a.sdk_version
JOIN users u ON u.id=a.owner_id AND u.suspended_at IS NULL
WHERE a.result='passed' AND b.kind='formal' AND b.status<>'rejected'
  AND NOT EXISTS (SELECT 1 FROM studio_static_revocations WHERE attestation_id=a.attestation_id)
  AND NOT EXISTS (SELECT 1 FROM studio_static_attestations n WHERE n.studio_build_id=b.build_id
    AND n.result='rejected' AND n.rowid>a.rowid);

ALTER TABLE publish_sessions ADD COLUMN static_attestation_id TEXT REFERENCES studio_static_attestations(attestation_id);
ALTER TABLE publish_sessions ADD COLUMN channel TEXT GENERATED ALWAYS AS
  (CASE WHEN static_attestation_id IS NOT NULL THEN 'static'
        WHEN studio_build_id IS NOT NULL THEN 'signed' ELSE 'legacy' END) VIRTUAL;
ALTER TABLE releases ADD COLUMN static_attestation_id TEXT REFERENCES studio_static_attestations(attestation_id);
ALTER TABLE releases ADD COLUMN channel TEXT GENERATED ALWAYS AS
  (CASE WHEN static_attestation_id IS NOT NULL THEN 'static'
        WHEN studio_build_id IS NOT NULL THEN 'signed' ELSE 'legacy' END) VIRTUAL;

CREATE TABLE ugc_publications (
  release_id TEXT PRIMARY KEY REFERENCES releases(release_id),
  attestation_id TEXT NOT NULL REFERENCES studio_static_attestations(attestation_id),
  manifest_digest TEXT NOT NULL CHECK(length(manifest_digest)=64),
  manifest_json TEXT NOT NULL CHECK(json_valid(manifest_json)),
  cover_digest TEXT NOT NULL CHECK(length(cover_digest)=64),
  title TEXT NOT NULL,
  author_name TEXT NOT NULL,
  review_version TEXT NOT NULL,
  review_state TEXT NOT NULL CHECK(review_state IN ('pending','approved','rejected','revoked')),
  opted_in INTEGER NOT NULL DEFAULT 0 CHECK(opted_in IN (0,1)),
  generation INTEGER NOT NULL DEFAULT 1 CHECK(generation>0)
) STRICT;
CREATE INDEX ugc_by_attestation ON ugc_publications(attestation_id);
CREATE TABLE ugc_distribution (
  release_id TEXT NOT NULL REFERENCES ugc_publications(release_id),
  device_profile TEXT NOT NULL CHECK(device_profile IN ('desktop_pointer','touch_portrait','touch_landscape')),
  state TEXT NOT NULL DEFAULT 'share_only' CHECK(state IN ('share_only','trial','click_ranked','suppressed','revoked')),
  generation INTEGER NOT NULL DEFAULT 1 CHECK(generation>0),
  PRIMARY KEY(release_id,device_profile)
) STRICT;
CREATE TABLE ugc_launch_permits (
  token_hash TEXT PRIMARY KEY,
  release_id TEXT NOT NULL REFERENCES ugc_publications(release_id),
  generation INTEGER NOT NULL,
  expires_at TEXT NOT NULL,
  attempt_id TEXT REFERENCES trial_attempts(attempt_id)
) STRICT;
CREATE INDEX ugc_launch_expiry ON ugc_launch_permits(expires_at);
CREATE TABLE trial_allocations (
  allocation_id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL,
  release_id TEXT NOT NULL,
  device_profile TEXT NOT NULL,
  generation INTEGER NOT NULL,
  session_hash TEXT NOT NULL CHECK(length(session_hash)=64),
  issued_at TEXT NOT NULL,
  expires_at TEXT NOT NULL CHECK(julianday(issued_at) IS NOT NULL AND julianday(expires_at) IS NOT NULL AND julianday(expires_at)>julianday(issued_at)),
  state TEXT NOT NULL CHECK(state IN ('issued','visible','clicked','expired')),
  UNIQUE(release_id,device_profile,generation,session_hash),
  FOREIGN KEY(release_id,device_profile) REFERENCES ugc_distribution(release_id,device_profile)
) STRICT;
CREATE INDEX trial_viewer_batch ON trial_allocations(session_hash,batch_id,device_profile,state,issued_at);
CREATE TABLE trial_attempts (
  attempt_id TEXT PRIMARY KEY,
  allocation_id TEXT NOT NULL UNIQUE REFERENCES trial_allocations(allocation_id),
  sequence INTEGER NOT NULL DEFAULT 0 CHECK(sequence>=0),
  state TEXT NOT NULL CHECK(state IN ('issued','consumed','completed','interrupted','expired')),
  expires_at TEXT NOT NULL CHECK(julianday(expires_at) IS NOT NULL)
) STRICT;

-- Static shares stay unlisted. Community opt-in belongs to a separate,
-- device-scoped distribution graph and never changes the legacy feed.
CREATE TRIGGER ugc_consume_launch AFTER DELETE ON ugc_launch_permits WHEN OLD.attempt_id IS NOT NULL
BEGIN
  UPDATE trial_attempts SET state=CASE WHEN julianday(OLD.expires_at)>julianday('now') THEN 'consumed' ELSE 'expired' END,
    sequence=sequence+1 WHERE attempt_id=OLD.attempt_id AND state='issued';
END;

CREATE VIEW ugc_live_publications AS
SELECT u.*,r.author_id,r.project_key,r.artifact_digest_hex,r.cover_extension,r.cover_bytes,r.entry,a.policy_version,a.issuer_kid
FROM ugc_publications u JOIN releases r USING(release_id)
JOIN studio_valid_static a ON a.attestation_id=u.attestation_id AND a.attestation_id=r.static_attestation_id
  AND a.owner_id=r.author_id AND a.project_id=r.project_key AND a.artifact_digest=r.artifact_digest_hex
JOIN projects p ON p.author_id=r.author_id AND p.project_key=r.project_key AND p.latest_release_id=r.release_id
JOIN users author ON author.id=r.author_id AND author.display_name=u.author_name
JOIN studio_projects sp ON sp.project_id=r.project_key AND sp.owner_id=r.author_id
WHERE u.review_state='approved' AND u.title=r.title AND r.status='active' AND r.assets_purged=0
  AND r.is_project_latest=1 AND p.status='active' AND r.channel='static' AND r.cover_bytes>0
  AND json_extract(u.manifest_json,'$.releaseId')=r.release_id
  AND json_extract(u.manifest_json,'$.artifactDigest')=a.artifact_digest
  AND json_extract(u.manifest_json,'$.splash.poster.extension')=r.cover_extension
  AND json_extract(u.manifest_json,'$.splash.poster.digest')=u.cover_digest
  AND (SELECT COUNT(*) FROM release_files f WHERE f.release_id=r.release_id)=r.file_count
  AND json_array_length(u.manifest_json,'$.files')=r.file_count
  AND NOT EXISTS (SELECT 1 FROM json_each(u.manifest_json,'$.files') j
    LEFT JOIN release_files f ON f.release_id=r.release_id AND f.rel_path=json_extract(j.value,'$.path')
    WHERE f.sha256_hex IS NOT json_extract(j.value,'$.digest') OR f.bytes IS NOT json_extract(j.value,'$.bytes')
      OR f.content_type IS NOT json_extract(j.value,'$.mime'))
  AND (sp.source_release_id IS NULL OR EXISTS (SELECT 1 FROM releases src
    JOIN users su ON su.id=src.author_id AND su.suspended_at IS NULL
    JOIN play_profiles f ON f.release_id=src.release_id AND f.artifact_digest=src.artifact_digest_hex
      AND f.remix_source_digest=src.remix_source_digest
    JOIN studio_builds parent ON parent.build_id=src.studio_build_id AND parent.artifact_digest=f.artifact_digest
      AND parent.kind='formal' AND parent.status='verified'
    JOIN studio_checks boot ON boot.check_id=src.studio_check_id AND boot.build_id=parent.build_id
      AND boot.result='passed' AND boot.purpose='boot' AND boot.authority='trusted_checker'
    LEFT JOIN projects pp ON pp.author_id=src.author_id AND pp.project_key=src.project_key
    WHERE (pp.project_id IS NULL OR (pp.visibility='public' AND pp.status='active'))
    AND src.release_id=sp.source_release_id AND src.status='active'
    AND src.visibility='public' AND src.assets_purged=0 AND src.allow_remix=1
    AND src.remix_source_digest=sp.source_manifest_digest AND src.remix_license_version=sp.source_license_version
    AND f.eligibility NOT IN ('rejected','revoked')));

CREATE VIEW ugc_live_distribution AS
SELECT u.*,d.device_profile,d.generation AS device_generation,d.state
FROM ugc_live_publications u JOIN ugc_distribution d USING(release_id)
WHERE u.opted_in=1 AND d.state IN ('trial','click_ranked');

CREATE TRIGGER trial_allocation_insert BEFORE INSERT ON trial_allocations
WHEN NEW.state<>'issued' OR NOT EXISTS (SELECT 1 FROM ugc_live_distribution
    WHERE release_id=NEW.release_id AND device_profile=NEW.device_profile AND device_generation=NEW.generation)
  OR EXISTS (SELECT 1 FROM trial_allocations WHERE allocation_id=NEW.allocation_id OR
    (release_id=NEW.release_id AND device_profile=NEW.device_profile AND generation=NEW.generation AND session_hash=NEW.session_hash))
BEGIN
  SELECT RAISE(ABORT,'Invalid allocation');
END;
CREATE TRIGGER trial_allocation_update BEFORE UPDATE ON trial_allocations
WHEN OLD.allocation_id<>NEW.allocation_id OR OLD.release_id<>NEW.release_id OR OLD.batch_id<>NEW.batch_id
  OR OLD.device_profile<>NEW.device_profile OR OLD.generation<>NEW.generation OR OLD.session_hash<>NEW.session_hash
  OR OLD.issued_at<>NEW.issued_at OR OLD.expires_at<>NEW.expires_at
  OR OLD.state IN ('clicked','expired') OR NEW.state='issued'
BEGIN
  SELECT RAISE(ABORT,'Invalid allocation transition');
END;
CREATE TRIGGER trial_attempt_insert BEFORE INSERT ON trial_attempts
WHEN NEW.state<>'issued' OR NEW.sequence<>0 OR EXISTS (SELECT 1 FROM trial_attempts
  WHERE attempt_id=NEW.attempt_id OR allocation_id=NEW.allocation_id)
  OR NOT EXISTS (SELECT 1 FROM trial_allocations a JOIN ugc_live_distribution d USING(release_id,device_profile)
    WHERE a.allocation_id=NEW.allocation_id AND a.state='clicked' AND d.device_generation=a.generation)
BEGIN
  SELECT RAISE(ABORT,'Invalid attempt');
END;
CREATE TRIGGER trial_attempt_update BEFORE UPDATE ON trial_attempts
WHEN OLD.attempt_id<>NEW.attempt_id OR OLD.allocation_id<>NEW.allocation_id OR OLD.expires_at<>NEW.expires_at
  OR NEW.sequence<=OLD.sequence OR OLD.state IN ('completed','expired','interrupted')
  OR NEW.state='issued' OR (NEW.state='completed' AND OLD.state<>'consumed')
BEGIN
  SELECT RAISE(ABORT,'Invalid attempt transition');
END;

CREATE TRIGGER ugc_publication_binding BEFORE INSERT ON ugc_publications
WHEN EXISTS (SELECT 1 FROM ugc_publications WHERE release_id=NEW.release_id)
  OR NOT EXISTS (SELECT 1 FROM releases r JOIN publish_sessions s USING(release_id)
    JOIN studio_valid_static a ON a.attestation_id=r.static_attestation_id
    JOIN users u ON u.id=r.author_id AND u.display_name=NEW.author_name
    WHERE r.release_id=NEW.release_id AND r.static_attestation_id=NEW.attestation_id
      AND r.title=NEW.title AND s.cover_expected_sha256=NEW.cover_digest AND s.status='open'
      AND r.cover_extension=json_extract(NEW.manifest_json,'$.splash.poster.extension')
      AND NEW.cover_digest=json_extract(NEW.manifest_json,'$.splash.poster.digest')
      AND r.release_id=json_extract(NEW.manifest_json,'$.releaseId')
      AND r.artifact_digest_hex=json_extract(NEW.manifest_json,'$.artifactDigest'))
BEGIN
  SELECT RAISE(ABORT,'Invalid static publication');
END;
CREATE TRIGGER ugc_publication_immutable BEFORE UPDATE ON ugc_publications
WHEN NEW.release_id IS NOT OLD.release_id OR NEW.attestation_id IS NOT OLD.attestation_id
  OR NEW.cover_digest IS NOT OLD.cover_digest OR NEW.manifest_json IS NOT OLD.manifest_json
  OR NEW.manifest_digest IS NOT OLD.manifest_digest OR NEW.generation<OLD.generation
  OR (OLD.review_state='revoked' AND NEW.review_state<>'revoked')
BEGIN
  SELECT RAISE(ABORT,'Invalid static publication change');
END;
CREATE TRIGGER ugc_decision_changed AFTER UPDATE OF review_state,opted_in,review_version,title,author_name ON ugc_publications
BEGIN
  UPDATE ugc_publications SET generation=generation+1 WHERE release_id=NEW.release_id;
  UPDATE ugc_distribution SET state='revoked',generation=generation+1 WHERE release_id=NEW.release_id;
END;
CREATE TRIGGER ugc_distribution_guard BEFORE UPDATE ON ugc_distribution
WHEN NEW.release_id<>OLD.release_id OR NEW.device_profile<>OLD.device_profile OR NEW.generation<OLD.generation
  OR (OLD.state='revoked' AND NEW.state<>'revoked')
  OR (NEW.state<>OLD.state AND NEW.generation<=OLD.generation)
  OR (NEW.state IN ('trial','click_ranked') AND
    (OLD.state='revoked' OR (NEW.state='click_ranked' AND OLD.state NOT IN ('trial','click_ranked'))
    OR NOT EXISTS (SELECT 1 FROM ugc_live_publications WHERE release_id=NEW.release_id AND opted_in=1)))
BEGIN
  SELECT RAISE(ABORT,'Invalid distribution change');
END;
CREATE TRIGGER ugc_distribution_start BEFORE INSERT ON ugc_distribution
WHEN NEW.state<>'share_only' OR EXISTS (SELECT 1 FROM ugc_distribution
  WHERE release_id=NEW.release_id AND device_profile=NEW.device_profile)
BEGIN
  SELECT RAISE(ABORT,'Invalid distribution start');
END;
CREATE TRIGGER ugc_revoke_attestation AFTER INSERT ON studio_static_revocations
BEGIN
  UPDATE ugc_publications SET review_state='revoked' WHERE attestation_id=NEW.attestation_id;
END;
CREATE TRIGGER ugc_reject_build AFTER INSERT ON studio_static_attestations WHEN NEW.result='rejected'
BEGIN
  UPDATE ugc_publications SET review_state='revoked' WHERE attestation_id IN
    (SELECT attestation_id FROM studio_static_attestations WHERE studio_build_id=NEW.studio_build_id);
END;
CREATE TRIGGER ugc_build_status AFTER UPDATE OF status ON studio_builds WHEN NEW.status='rejected'
BEGIN
  UPDATE ugc_publications SET review_state='revoked' WHERE release_id IN
    (SELECT release_id FROM releases WHERE studio_build_id=NEW.build_id);
END;
CREATE TRIGGER ugc_author_changed AFTER UPDATE OF suspended_at,display_name,handle ON users
WHEN NEW.suspended_at IS NOT NULL OR NEW.display_name<>OLD.display_name OR NEW.handle<>OLD.handle
BEGIN
  UPDATE ugc_publications SET review_state='pending' WHERE review_state='approved'
    AND release_id IN (SELECT release_id FROM releases WHERE author_id=NEW.id);
END;
-- A withdrawn upstream license must not revive downstream tickets when
-- an administrator later restores the source or its author.
CREATE INDEX ugc_source_rights ON studio_projects(source_release_id) WHERE source_release_id IS NOT NULL;
CREATE TRIGGER ugc_source_withdrawn AFTER UPDATE OF status,visibility,allow_remix,assets_purged ON releases
WHEN OLD.channel='signed' AND (NEW.status<>'active' OR NEW.visibility<>'public' OR NEW.allow_remix=0 OR NEW.assets_purged=1)
BEGIN
  UPDATE ugc_publications SET review_state='pending' WHERE review_state='approved' AND release_id IN
    (SELECT child.release_id FROM studio_projects p JOIN releases child
      ON child.author_id=p.owner_id AND child.project_key=p.project_id WHERE p.source_release_id=NEW.release_id);
END;
CREATE TRIGGER ugc_source_author_suspended AFTER UPDATE OF suspended_at ON users
WHEN NEW.suspended_at IS NOT NULL
BEGIN
  UPDATE ugc_publications SET review_state='pending' WHERE review_state='approved' AND release_id IN
    (SELECT child.release_id FROM releases src JOIN studio_projects p ON p.source_release_id=src.release_id
      JOIN releases child ON child.author_id=p.owner_id AND child.project_key=p.project_id WHERE src.author_id=NEW.id);
END;
CREATE TRIGGER ugc_head_changed AFTER UPDATE OF latest_release_id,status ON projects
WHEN OLD.latest_release_id<>NEW.latest_release_id OR NEW.status<>'active'
BEGIN
  UPDATE ugc_publications SET review_state='pending' WHERE release_id=OLD.latest_release_id AND review_state='approved';
END;
CREATE TRIGGER ugc_release_changed AFTER UPDATE ON releases
WHEN OLD.channel='static' AND (NEW.status<>OLD.status AND NEW.status<>'active' OR NEW.is_project_latest<OLD.is_project_latest
  OR NEW.title<>OLD.title OR NEW.description<>OLD.description OR NEW.tags_json<>OLD.tags_json
  OR NEW.assets_purged>OLD.assets_purged OR NEW.cover_extension IS NOT OLD.cover_extension
  OR NEW.cover_bytes<>OLD.cover_bytes OR NEW.visibility<>OLD.visibility)
BEGIN
  UPDATE ugc_publications SET review_state='pending' WHERE release_id=OLD.release_id AND review_state='approved';
END;

DROP TRIGGER managed_publish_sessions_insert;
CREATE TRIGGER managed_publish_sessions_insert BEFORE INSERT ON publish_sessions
WHEN EXISTS (SELECT 1 FROM publish_sessions WHERE release_id=NEW.release_id OR session_id=NEW.session_id)
  OR (NEW.remix_source_digest IS NULL)<>(NEW.remix_license_version IS NULL)
  OR (NEW.channel='legacy' AND (NEW.studio_check_id IS NOT NULL OR NEW.remix_source_digest IS NOT NULL))
  OR (NEW.channel='signed' AND EXISTS (SELECT 1 FROM studio_static_attestations WHERE studio_build_id=NEW.studio_build_id))
  OR (NEW.channel='signed' AND (NEW.studio_check_id IS NULL OR (
    NOT EXISTS (SELECT 1 FROM studio_builds b JOIN studio_projects p USING(project_id)
      JOIN studio_checks c USING(build_id,artifact_digest)
      WHERE b.build_id=NEW.studio_build_id AND b.kind='formal' AND b.status='verified'
        AND b.artifact_digest=NEW.artifact_digest_hex AND p.owner_id=NEW.user_id
        AND c.check_id=NEW.studio_check_id AND c.purpose='boot' AND c.result='passed'
        AND c.authority='trusted_checker' AND c.policy_version=b.policy_version AND c.device_profile='desktop_pointer'
        AND julianday(c.expires_at)>julianday('now')))))
  OR (NEW.channel='static' AND (NEW.studio_check_id IS NOT NULL OR NEW.remix_source_digest IS NOT NULL
    OR NEW.allow_remix<>0 OR NEW.visibility<>'unlisted' OR NEW.original_studio_check_id IS NOT NULL
    OR ((NOT EXISTS (SELECT 1 FROM studio_valid_static a WHERE a.attestation_id=NEW.static_attestation_id
      AND a.owner_id=NEW.user_id AND a.project_id=NEW.project_key AND a.studio_build_id=NEW.studio_build_id
      AND a.artifact_digest=NEW.artifact_digest_hex)
      OR NEW.cover_required<>1 OR NEW.cover_expected_sha256 IS NULL
      OR (NEW.status='committed' AND NOT EXISTS (SELECT 1 FROM ugc_live_publications WHERE release_id=NEW.release_id))))))
  OR EXISTS (SELECT 1 FROM releases r WHERE r.author_id=NEW.user_id AND r.project_key=NEW.project_key
    AND (r.channel='static')<>(NEW.channel='static'))
BEGIN
  SELECT RAISE(ABORT,'Invalid managed publish binding');
END;

DROP TRIGGER managed_publish_sessions_update;
CREATE TRIGGER managed_publish_sessions_update BEFORE UPDATE ON publish_sessions
WHEN OLD.release_id IS NOT NEW.release_id OR OLD.user_id IS NOT NEW.user_id
  OR OLD.studio_build_id IS NOT NEW.studio_build_id OR OLD.static_attestation_id IS NOT NEW.static_attestation_id
  OR (OLD.channel<>'legacy' AND (OLD.project_key IS NOT NEW.project_key
    OR OLD.artifact_digest_hex IS NOT NEW.artifact_digest_hex OR OLD.engine_id IS NOT NEW.engine_id
    OR OLD.entry IS NOT NEW.entry OR OLD.remix_source_digest IS NOT NEW.remix_source_digest
    OR OLD.remix_license_version IS NOT NEW.remix_license_version))
  OR (OLD.channel='static' AND (OLD.cover_expected_bytes IS NOT NEW.cover_expected_bytes
    OR OLD.cover_expected_mime IS NOT NEW.cover_expected_mime OR OLD.cover_required<>NEW.cover_required
    OR OLD.expected_latest_release_id IS NOT NEW.expected_latest_release_id
    OR OLD.expected_project_absent<>NEW.expected_project_absent
    OR OLD.idempotency_key IS NOT NEW.idempotency_key OR OLD.idempotency_payload_hash IS NOT NEW.idempotency_payload_hash))
  OR (OLD.channel='static' AND (OLD.cover_expected_sha256 IS NOT NEW.cover_expected_sha256
    OR OLD.title IS NOT NEW.title OR OLD.expires_at IS NOT NEW.expires_at OR OLD.session_id<>NEW.session_id
    OR (OLD.status<>'open' AND NEW.status<>OLD.status)))
  OR (NEW.remix_source_digest IS NULL)<>(NEW.remix_license_version IS NULL)
  OR (NEW.channel='legacy' AND (NEW.studio_check_id IS NOT NULL OR NEW.remix_source_digest IS NOT NULL))
  OR (NEW.channel='signed' AND (NEW.studio_check_id IS NULL OR (
    (NEW.studio_check_id IS NOT OLD.studio_check_id OR (OLD.status<>NEW.status AND NEW.status IN ('open','committed')))
    AND NOT EXISTS (SELECT 1 FROM studio_builds b JOIN studio_projects p USING(project_id)
      JOIN studio_checks c USING(build_id,artifact_digest)
      WHERE b.build_id=NEW.studio_build_id AND b.kind='formal' AND b.status='verified'
        AND b.artifact_digest=NEW.artifact_digest_hex AND p.owner_id=NEW.user_id
        AND c.check_id=NEW.studio_check_id AND c.purpose='boot' AND c.result='passed'
        AND c.authority='trusted_checker' AND c.policy_version=b.policy_version AND c.device_profile='desktop_pointer'
        AND julianday(c.expires_at)>julianday('now')))))
  OR (NEW.channel='static' AND (NEW.studio_check_id IS NOT NULL OR NEW.remix_source_digest IS NOT NULL
    OR NEW.allow_remix<>0 OR NEW.visibility<>'unlisted' OR NEW.original_studio_check_id IS NOT NULL
    OR (NEW.status<>OLD.status AND NEW.status IN ('open','committed')
    AND (NOT EXISTS (SELECT 1 FROM studio_valid_static a WHERE a.attestation_id=NEW.static_attestation_id
      AND a.owner_id=NEW.user_id AND a.project_id=NEW.project_key AND a.studio_build_id=NEW.studio_build_id
      AND a.artifact_digest=NEW.artifact_digest_hex)
      OR NEW.cover_required<>1 OR NEW.cover_expected_sha256 IS NULL
      OR (NEW.status='committed' AND NOT EXISTS (SELECT 1 FROM ugc_live_publications WHERE release_id=NEW.release_id))))))
BEGIN
  SELECT RAISE(ABORT,'Invalid managed publish binding');
END;

DROP TRIGGER managed_releases_insert;
CREATE TRIGGER managed_releases_insert BEFORE INSERT ON releases
WHEN EXISTS (SELECT 1 FROM releases WHERE release_id=NEW.release_id)
  OR (NEW.remix_source_digest IS NULL)<>(NEW.remix_license_version IS NULL)
  OR (NEW.channel='legacy' AND (NEW.studio_check_id IS NOT NULL OR NEW.remix_source_digest IS NOT NULL))
  OR (NEW.channel='signed' AND EXISTS (SELECT 1 FROM studio_static_attestations WHERE studio_build_id=NEW.studio_build_id))
  OR (NEW.channel='signed' AND (NEW.studio_check_id IS NULL OR (
    NOT EXISTS (SELECT 1 FROM studio_builds b JOIN studio_projects p USING(project_id)
      JOIN studio_checks c USING(build_id,artifact_digest)
      WHERE b.build_id=NEW.studio_build_id AND b.kind='formal' AND b.status='verified'
        AND b.artifact_digest=NEW.artifact_digest_hex AND p.owner_id=NEW.author_id
        AND c.check_id=NEW.studio_check_id AND c.purpose='boot' AND c.result='passed'
        AND c.authority='trusted_checker' AND c.policy_version=b.policy_version AND c.device_profile='desktop_pointer'
        AND julianday(c.expires_at)>julianday('now')))))
  OR (NEW.channel='static' AND (NEW.studio_check_id IS NOT NULL OR NEW.remix_source_digest IS NOT NULL
    OR NEW.allow_remix<>0 OR NEW.visibility<>'unlisted'
    OR ((NOT EXISTS (SELECT 1 FROM studio_valid_static a WHERE a.attestation_id=NEW.static_attestation_id
      AND a.owner_id=NEW.author_id AND a.project_id=NEW.project_key AND a.studio_build_id=NEW.studio_build_id
      AND a.artifact_digest=NEW.artifact_digest_hex)
      OR NOT EXISTS (SELECT 1 FROM publish_sessions s WHERE s.release_id=NEW.release_id
        AND s.status='open' AND s.user_id=NEW.author_id AND julianday(s.expires_at)>julianday('now')
        AND s.static_attestation_id=NEW.static_attestation_id AND s.artifact_digest_hex=NEW.artifact_digest_hex
        AND s.project_key=NEW.project_key AND s.title=NEW.title AND s.entry=NEW.entry AND s.engine_id=NEW.engine_id
        AND s.cover_uploaded=1 AND s.cover_extension=NEW.cover_extension AND s.cover_expected_bytes=NEW.cover_bytes)))))
  OR EXISTS (SELECT 1 FROM releases r WHERE r.author_id=NEW.author_id AND r.project_key=NEW.project_key
    AND (r.channel='static')<>(NEW.channel='static'))
BEGIN
  SELECT RAISE(ABORT,'Invalid managed publish binding');
END;

DROP TRIGGER managed_releases_update;
CREATE TRIGGER managed_releases_update BEFORE UPDATE ON releases
WHEN OLD.release_id IS NOT NEW.release_id OR OLD.author_id IS NOT NEW.author_id
  OR (OLD.channel='signed' AND NEW.studio_check_id IS NOT OLD.studio_check_id
    AND EXISTS (SELECT 1 FROM publish_sessions s WHERE s.release_id=NEW.release_id
      AND s.studio_check_id IS NOT NEW.studio_check_id))
  OR OLD.studio_build_id IS NOT NEW.studio_build_id OR OLD.static_attestation_id IS NOT NEW.static_attestation_id
  OR (OLD.channel<>'legacy' AND (OLD.project_key IS NOT NEW.project_key
    OR OLD.artifact_digest_hex IS NOT NEW.artifact_digest_hex OR OLD.engine_id IS NOT NEW.engine_id
    OR OLD.entry IS NOT NEW.entry OR OLD.remix_source_digest IS NOT NEW.remix_source_digest
    OR OLD.remix_license_version IS NOT NEW.remix_license_version))
  OR (NEW.remix_source_digest IS NULL)<>(NEW.remix_license_version IS NULL)
  OR (NEW.channel='legacy' AND (NEW.studio_check_id IS NOT NULL OR NEW.remix_source_digest IS NOT NULL))
  OR (NEW.channel='signed' AND (NEW.studio_check_id IS NULL OR (
    (NEW.studio_check_id IS NOT OLD.studio_check_id OR (NEW.status='active' AND
      (OLD.status<>'active' OR NEW.visibility<>OLD.visibility AND NEW.visibility='public' OR NEW.allow_remix>OLD.allow_remix)))
    AND NOT EXISTS (SELECT 1 FROM studio_builds b JOIN studio_projects p USING(project_id)
      JOIN studio_checks c USING(build_id,artifact_digest)
      WHERE b.build_id=NEW.studio_build_id AND b.kind='formal' AND b.status='verified'
        AND b.artifact_digest=NEW.artifact_digest_hex AND p.owner_id=NEW.author_id
        AND c.check_id=NEW.studio_check_id AND c.purpose='boot' AND c.result='passed'
        AND c.authority='trusted_checker' AND c.policy_version=b.policy_version AND c.device_profile='desktop_pointer'
        AND julianday(c.expires_at)>julianday('now')))))
  OR (NEW.channel='static' AND (NEW.studio_check_id IS NOT NULL OR NEW.remix_source_digest IS NOT NULL
    OR NEW.allow_remix<>0 OR NEW.visibility<>'unlisted'
    OR (NEW.status='active' AND (OLD.status<>'active' OR NEW.is_project_latest>OLD.is_project_latest
      OR NEW.assets_purged<OLD.assets_purged)
    AND (NOT EXISTS (SELECT 1 FROM studio_valid_static a WHERE a.attestation_id=NEW.static_attestation_id
      AND a.owner_id=NEW.author_id AND a.project_id=NEW.project_key AND a.studio_build_id=NEW.studio_build_id
      AND a.artifact_digest=NEW.artifact_digest_hex)
      OR NOT EXISTS (SELECT 1 FROM ugc_publications u WHERE u.release_id=OLD.release_id
        AND u.review_state='approved' AND u.title=NEW.title)))))
BEGIN
  SELECT RAISE(ABORT,'Invalid managed publish binding');
END;

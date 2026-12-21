-- Online upgrade. Original v1 receipts, projections and legacy column lists stay valid.
ALTER TABLE play_profile_checks ADD COLUMN claimed_at TEXT;
CREATE TRIGGER play_claim_time BEFORE UPDATE OF claimed_at ON play_profile_checks
WHEN NEW.claimed_at IS NOT OLD.claimed_at AND
  ((NEW.lease_owner IS NULL AND NEW.claimed_at IS NOT NULL) OR
    (NEW.lease_owner IS NOT NULL AND (NEW.claimed_at IS NOT NEW.updated_at OR
      (NEW.generation=OLD.generation AND OLD.claimed_at IS NOT NULL))))
BEGIN
  SELECT RAISE(ABORT,'Immutable play claim time');
END;

DROP TRIGGER play_device_revision_update;
CREATE TRIGGER play_device_revision_update AFTER UPDATE ON play_profile_checks
WHEN OLD.eligibility IS NOT NEW.eligibility OR OLD.check_id IS NOT NEW.check_id
  OR OLD.artifact_digest IS NOT NEW.artifact_digest OR OLD.trust_digest IS NOT NEW.trust_digest
BEGIN
  UPDATE community_feed_revision SET play_catalog_revision=play_catalog_revision+1 WHERE id=1;
END;
-- Existing runners can acquire a lease between migration and Worker cutover.
-- Fill its claim fence from the acquisition time and never from later heartbeats.
CREATE TRIGGER play_legacy_claim AFTER UPDATE OF lease_owner ON play_profile_checks
WHEN NEW.lease_owner IS NOT NULL AND NEW.generation>OLD.generation AND NEW.claimed_at IS OLD.claimed_at
BEGIN
  UPDATE play_profile_checks SET claimed_at=NEW.updated_at WHERE rowid=NEW.rowid;
END;

CREATE TRIGGER play_clear_claim AFTER UPDATE OF lease_owner ON play_profile_checks
WHEN NEW.lease_owner IS NULL AND NEW.claimed_at IS NOT NULL
BEGIN
  UPDATE play_profile_checks SET claimed_at=NULL WHERE rowid=NEW.rowid;
END;

-- A previously issued receipt may have expired while a renewal was downloading.
UPDATE play_profile_checks SET claimed_at=updated_at,
  eligibility=CASE WHEN eligibility IN ('eligible','featured') AND NOT EXISTS (
    SELECT 1 FROM play_valid_attestations v WHERE v.release_id=play_profile_checks.release_id
      AND v.device_profile=play_profile_checks.device_profile AND v.check_id=play_profile_checks.check_id
  ) THEN 'pending' ELSE eligibility END
WHERE lease_owner IS NOT NULL;
CREATE INDEX play_failure_history ON studio_checks(build_id,device_profile,checked_at) WHERE result='failed';
CREATE TRIGGER play_failure_revision AFTER INSERT ON studio_checks
WHEN NEW.result='failed' AND NEW.purpose IN ('play','featured') AND EXISTS (
  SELECT 1 FROM releases WHERE studio_build_id=NEW.build_id AND is_project_latest=1)
BEGIN
  UPDATE community_feed_revision SET play_catalog_revision=play_catalog_revision+1 WHERE id=1;
END;

-- Derive every lookup field from the exact signed payload.

CREATE TABLE official_certifications_v2 (
  claims TEXT NOT NULL CHECK(json_valid(claims)),
  signature TEXT NOT NULL CHECK(length(signature)=86),
  certification_id TEXT GENERATED ALWAYS AS (json_extract(claims,'$.certificationId')) STORED NOT NULL UNIQUE,
  project_id TEXT GENERATED ALWAYS AS (json_extract(claims,'$.projectId')) STORED NOT NULL,
  release_id TEXT GENERATED ALWAYS AS (json_extract(claims,'$.releaseId')) STORED NOT NULL REFERENCES releases(release_id),
  build_id TEXT GENERATED ALWAYS AS (json_extract(claims,'$.buildId')) STORED NOT NULL REFERENCES studio_builds(build_id),
  artifact_digest TEXT GENERATED ALWAYS AS (json_extract(claims,'$.artifactDigest')) STORED NOT NULL,
  manifest_digest TEXT GENERATED ALWAYS AS (json_extract(claims,'$.manifestDigest')) STORED NOT NULL,
  device_profile TEXT GENERATED ALWAYS AS (json_extract(claims,'$.deviceProfile')) STORED NOT NULL,
  purpose TEXT GENERATED ALWAYS AS (json_extract(claims,'$.purpose')) STORED NOT NULL,
  policy_version TEXT GENERATED ALWAYS AS (json_extract(claims,'$.policyVersion')) STORED NOT NULL,
  probe_plan_version TEXT GENERATED ALWAYS AS (json_extract(claims,'$.probePlanVersion')) STORED NOT NULL,
  runner_environment TEXT GENERATED ALWAYS AS (json_extract(claims,'$.runnerEnvironment')) STORED NOT NULL,
  browser_version TEXT GENERATED ALWAYS AS (json_extract(claims,'$.browserVersion')) STORED NOT NULL,
  kid TEXT GENERATED ALWAYS AS (json_extract(claims,'$.kid')) STORED NOT NULL,
  trust_generation INTEGER GENERATED ALWAYS AS (json_extract(claims,'$.trustGeneration')) STORED NOT NULL,
  checked_at TEXT GENERATED ALWAYS AS (json_extract(claims,'$.checkedAt')) STORED NOT NULL,
  expires_at TEXT GENERATED ALWAYS AS (json_extract(claims,'$.expiresAt')) STORED NOT NULL,
  verdict TEXT GENERATED ALWAYS AS (json_extract(claims,'$.verdict')) STORED NOT NULL,
  CHECK(julianday(checked_at) IS NOT NULL AND julianday(expires_at) IS NOT NULL AND
    julianday(expires_at)>julianday(checked_at) AND julianday(expires_at)<=julianday(checked_at,'+30 days')),
  CHECK(verdict IN ('passed','failed') AND purpose='play')
) STRICT;
CREATE INDEX official_certifications_v2_lookup ON official_certifications_v2(release_id,device_profile,checked_at DESC);
CREATE TRIGGER official_certifications_v2_unique BEFORE INSERT ON official_certifications_v2
WHEN EXISTS (SELECT 1 FROM official_certifications_v2 WHERE certification_id=NEW.certification_id)
BEGIN
  SELECT RAISE(ABORT,'Official evidence is append-only');
END;


CREATE TABLE official_distribution_permits_v2 (
  claims TEXT NOT NULL CHECK(json_valid(claims)),
  signature TEXT NOT NULL CHECK(length(signature)=86),
  permit_id TEXT GENERATED ALWAYS AS (json_extract(claims,'$.permitId')) STORED NOT NULL UNIQUE,
  certification_id TEXT GENERATED ALWAYS AS (json_extract(claims,'$.certificationId')) STORED NOT NULL REFERENCES official_certifications_v2(certification_id),
  kid TEXT GENERATED ALWAYS AS (json_extract(claims,'$.kid')) STORED NOT NULL,
  issued_at TEXT GENERATED ALWAYS AS (json_extract(claims,'$.issuedAt')) STORED NOT NULL,
  expires_at TEXT GENERATED ALWAYS AS (json_extract(claims,'$.expiresAt')) STORED NOT NULL,
  CHECK(julianday(issued_at) IS NOT NULL AND julianday(expires_at) IS NOT NULL AND
    julianday(expires_at)>julianday(issued_at) AND julianday(expires_at)<=julianday(issued_at,'+1 days'))
) STRICT;
CREATE INDEX official_distribution_permits_v2_lookup ON official_distribution_permits_v2(certification_id,issued_at DESC);
CREATE TRIGGER official_distribution_permits_v2_unique BEFORE INSERT ON official_distribution_permits_v2
WHEN EXISTS (SELECT 1 FROM official_distribution_permits_v2 WHERE permit_id=NEW.permit_id)
BEGIN
  SELECT RAISE(ABORT,'Official evidence is append-only');
END;

CREATE TABLE official_revocations_v2 (
  scope TEXT NOT NULL CHECK(scope IN ('kid','certification','release')),
  target TEXT NOT NULL, revoked_at TEXT NOT NULL, reason TEXT NOT NULL,
  PRIMARY KEY(scope,target)
) STRICT;
CREATE TRIGGER official_revocation_unique BEFORE INSERT ON official_revocations_v2
WHEN EXISTS (SELECT 1 FROM official_revocations_v2 WHERE scope=NEW.scope AND target=NEW.target)
BEGIN
  SELECT RAISE(ABORT,'Revocation is append-only');
END;
CREATE TRIGGER official_certifications_v2_no_update BEFORE UPDATE ON official_certifications_v2
BEGIN
  SELECT RAISE(ABORT,'Official evidence is append-only');
END;
CREATE TRIGGER official_certifications_v2_no_delete BEFORE DELETE ON official_certifications_v2
BEGIN
  SELECT RAISE(ABORT,'Official evidence is append-only');
END;
CREATE TRIGGER official_distribution_permits_v2_no_update BEFORE UPDATE ON official_distribution_permits_v2
BEGIN
  SELECT RAISE(ABORT,'Official evidence is append-only');
END;
CREATE TRIGGER official_distribution_permits_v2_no_delete BEFORE DELETE ON official_distribution_permits_v2
BEGIN
  SELECT RAISE(ABORT,'Official evidence is append-only');
END;
CREATE TRIGGER official_revocations_v2_no_update BEFORE UPDATE ON official_revocations_v2
BEGIN
  SELECT RAISE(ABORT,'Official evidence is append-only');
END;
CREATE TRIGGER official_revocations_v2_no_delete BEFORE DELETE ON official_revocations_v2
BEGIN
  SELECT RAISE(ABORT,'Official evidence is append-only');
END;

CREATE VIEW official_blocked_v2 AS
SELECT c.release_id,c.device_profile FROM official_certifications_v2 c
WHERE EXISTS (SELECT 1 FROM official_revocations_v2 x WHERE
  (x.scope='certification' AND x.target=c.certification_id) OR
  (x.scope='kid' AND (x.target=c.kid OR EXISTS (SELECT 1 FROM official_distribution_permits_v2 p
    WHERE p.certification_id=c.certification_id AND p.kid=x.target))));

CREATE TRIGGER official_permit_authority BEFORE INSERT ON official_distribution_permits_v2
WHEN NOT EXISTS (
  SELECT 1 FROM official_certifications_v2 c JOIN play_public_builds v USING(release_id,build_id,artifact_digest,policy_version)
  JOIN play_profiles f USING(release_id,artifact_digest,manifest_digest)
  JOIN releases r USING(release_id)
  JOIN play_profile_checks d ON d.release_id=c.release_id AND d.device_profile=c.device_profile
  WHERE c.certification_id=NEW.certification_id AND c.verdict='passed'
    AND c.project_id=r.project_key AND r.title=json_extract(c.claims,'$.title')
    AND d.eligibility NOT IN ('revoked','rejected') AND f.eligibility NOT IN ('revoked','rejected')
    AND julianday(c.checked_at)<=julianday(NEW.issued_at) AND julianday(c.expires_at)>=julianday(NEW.expires_at)
    AND NOT EXISTS (SELECT 1 FROM official_revocations_v2 WHERE (scope='release' AND target=c.release_id)
      OR (scope='kid' AND target=NEW.kid))
    AND NOT EXISTS (SELECT 1 FROM official_blocked_v2 x WHERE x.release_id=c.release_id AND x.device_profile=c.device_profile)
    AND NOT EXISTS (SELECT 1 FROM official_certifications_v2 newer WHERE newer.release_id=c.release_id
      AND newer.device_profile=c.device_profile AND newer.rowid<>c.rowid AND julianday(newer.checked_at)>=julianday(c.checked_at))
    AND NOT EXISTS (SELECT 1 FROM studio_checks bad WHERE bad.build_id=c.build_id AND bad.device_profile=c.device_profile
      AND bad.result='failed' AND bad.purpose IN ('play','featured') AND julianday(bad.checked_at)>=julianday(c.checked_at)))
BEGIN
  SELECT RAISE(ABORT,'Official permit denied');
END;
CREATE TRIGGER official_certifications_v2_revision AFTER INSERT ON official_certifications_v2
BEGIN
  UPDATE community_feed_revision SET play_catalog_revision=play_catalog_revision+1 WHERE id=1;
END;
CREATE TRIGGER official_distribution_permits_v2_revision AFTER INSERT ON official_distribution_permits_v2
WHEN NOT EXISTS (SELECT 1 FROM official_distribution_permits_v2 p WHERE p.certification_id=NEW.certification_id
  AND p.rowid<>NEW.rowid AND julianday(p.expires_at)>julianday(NEW.issued_at))
BEGIN
  UPDATE community_feed_revision SET play_catalog_revision=play_catalog_revision+1 WHERE id=1;
END;
CREATE TRIGGER official_revocations_v2_revision AFTER INSERT ON official_revocations_v2
BEGIN
  UPDATE community_feed_revision SET play_catalog_revision=play_catalog_revision+1 WHERE id=1;
END;

-- Old publishers can still approve shares. Only trusted moderation can supply these groups.
CREATE TABLE trial_groups (
  release_id TEXT PRIMARY KEY REFERENCES ugc_publications(release_id),
  cover_cluster TEXT NOT NULL, template_cluster TEXT NOT NULL, author_cluster TEXT NOT NULL
) STRICT;
CREATE TABLE trial_credits (
  viewer_hash TEXT NOT NULL, project_id TEXT NOT NULL, seen_at TEXT NOT NULL,
  spent INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(viewer_hash,project_id)
) STRICT;
CREATE INDEX trial_credit_expiry ON trial_credits(seen_at);
CREATE TABLE trial_cooldowns (
  project_id TEXT NOT NULL, device_profile TEXT NOT NULL, until_at TEXT NOT NULL,
  PRIMARY KEY(project_id,device_profile)
) STRICT;
CREATE TRIGGER trial_suppression AFTER UPDATE OF state ON ugc_distribution
WHEN NEW.state='suppressed' AND OLD.state<>'suppressed'
BEGIN
  INSERT INTO trial_cooldowns SELECT project_key,NEW.device_profile,strftime('%Y-%m-%dT%H:%M:%fZ','now','+7 days')
    FROM releases WHERE release_id=NEW.release_id
    ON CONFLICT(project_id,device_profile) DO UPDATE SET until_at=excluded.until_at;
END;

-- The slot is the durable denominator. Keep the original allocation and attempt wire states for rollback.
CREATE TABLE trial_slots (
  allocation_id TEXT PRIMARY KEY REFERENCES trial_allocations(allocation_id),
  viewer_hash TEXT NOT NULL, network_hash TEXT NOT NULL, session_hash TEXT NOT NULL,
  release_id TEXT NOT NULL REFERENCES trial_groups(release_id), project_id TEXT NOT NULL, author_id TEXT NOT NULL,
  device_profile TEXT NOT NULL, generation INTEGER NOT NULL, policy_version TEXT NOT NULL,
  artifact_digest TEXT NOT NULL, manifest_digest TEXT NOT NULL, cover_digest TEXT NOT NULL,
  cover_cluster TEXT NOT NULL, template_cluster TEXT NOT NULL, author_cluster TEXT NOT NULL,
  batch_id TEXT NOT NULL, issued_at TEXT NOT NULL, expires_at TEXT NOT NULL,
  visible_at TEXT, attempt_id TEXT UNIQUE REFERENCES trial_attempts(attempt_id), deadline TEXT,
  state TEXT NOT NULL DEFAULT 'issued' CHECK(state IN
    ('issued','visible','clicked','launch_consumed','settled','abandoned','timeout','resource_error','forced_teardown')),
  outage INTEGER NOT NULL DEFAULT 0,
  UNIQUE(viewer_hash,release_id,device_profile)
) STRICT;
CREATE INDEX trial_slot_active ON trial_slots(viewer_hash,state,expires_at);
CREATE INDEX trial_slot_author ON trial_slots(author_id,issued_at);
CREATE INDEX trial_slot_release ON trial_slots(release_id,device_profile,state);
CREATE INDEX trial_slot_graph ON trial_slots(artifact_digest,device_profile);
CREATE INDEX trial_slot_author_group ON trial_slots(author_cluster,issued_at);
CREATE INDEX trial_slot_cover ON trial_slots(cover_digest,device_profile);
CREATE INDEX trial_slot_cover_group ON trial_slots(cover_cluster,device_profile);
CREATE INDEX trial_slot_template_group ON trial_slots(template_cluster,device_profile);
CREATE INDEX trial_slot_deadline ON trial_slots(state,deadline);
CREATE TRIGGER trial_slot_reserve AFTER INSERT ON trial_slots
BEGIN
  UPDATE ugc_distribution SET state='trial',generation=generation+1
    WHERE release_id=NEW.release_id AND device_profile=NEW.device_profile AND state='share_only';
  INSERT INTO trial_allocations(allocation_id,batch_id,release_id,device_profile,generation,session_hash,issued_at,expires_at,state)
    VALUES(NEW.allocation_id,NEW.batch_id,NEW.release_id,NEW.device_profile,NEW.generation,NEW.session_hash,NEW.issued_at,NEW.expires_at,'issued');
  UPDATE trial_credits SET spent=1 WHERE viewer_hash=NEW.viewer_hash;
END;
CREATE TRIGGER trial_attempt_consumption AFTER UPDATE OF state ON trial_attempts
WHEN NEW.state IN ('consumed','expired')
BEGIN
  UPDATE trial_slots SET state=CASE WHEN NEW.state='consumed' THEN 'launch_consumed' ELSE 'abandoned' END
    WHERE attempt_id=NEW.attempt_id AND state='clicked';
END;
CREATE TRIGGER trial_terminal AFTER UPDATE OF state ON trial_slots
WHEN NEW.state IN ('settled','abandoned','timeout','resource_error','forced_teardown')
BEGIN
  UPDATE trial_attempts SET sequence=sequence+1,
    state=CASE WHEN NEW.state='settled' THEN 'completed' ELSE 'interrupted' END
    WHERE attempt_id=NEW.attempt_id AND state IN ('issued','consumed');
END;
CREATE TRIGGER trial_slot_binding BEFORE UPDATE ON trial_slots
WHEN NEW.allocation_id<>OLD.allocation_id OR NEW.viewer_hash<>OLD.viewer_hash OR NEW.network_hash<>OLD.network_hash
  OR NEW.session_hash<>OLD.session_hash OR NEW.release_id<>OLD.release_id OR NEW.project_id<>OLD.project_id
  OR NEW.author_id<>OLD.author_id OR NEW.device_profile<>OLD.device_profile OR NEW.generation<>OLD.generation
  OR NEW.policy_version<>OLD.policy_version OR NEW.artifact_digest<>OLD.artifact_digest
  OR NEW.manifest_digest<>OLD.manifest_digest OR NEW.cover_digest<>OLD.cover_digest
  OR NEW.cover_cluster<>OLD.cover_cluster OR NEW.template_cluster<>OLD.template_cluster OR NEW.author_cluster<>OLD.author_cluster
  OR NEW.issued_at<>OLD.issued_at OR NEW.expires_at<>OLD.expires_at OR NEW.batch_id<>OLD.batch_id
  OR (OLD.visible_at IS NOT NULL AND NEW.visible_at IS NOT OLD.visible_at)
  OR (OLD.attempt_id IS NOT NULL AND (NEW.attempt_id IS NOT OLD.attempt_id OR NEW.deadline IS NOT OLD.deadline))
BEGIN
  SELECT RAISE(ABORT,'Immutable trial binding');
END;
CREATE TRIGGER trial_slot_transitions BEFORE UPDATE ON trial_slots
WHEN NOT ((OLD.state='issued' AND NEW.state IN ('visible','abandoned'))
  OR (OLD.state='visible' AND NEW.state IN ('clicked','abandoned'))
  OR (OLD.state='clicked' AND NEW.state IN ('launch_consumed','abandoned'))
  OR (OLD.state='launch_consumed' AND NEW.state IN ('settled','abandoned','timeout','resource_error','forced_teardown')))
BEGIN
  SELECT RAISE(ABORT,'Invalid trial transition');
END;
CREATE TRIGGER trial_stop_loss AFTER UPDATE OF state ON trial_slots
WHEN NEW.state IN ('timeout','resource_error','forced_teardown') AND NEW.outage=0
BEGIN
  UPDATE ugc_distribution SET state='suppressed',generation=generation+1
  WHERE release_id=NEW.release_id AND device_profile=NEW.device_profile AND generation=NEW.generation
    AND state IN ('trial','click_ranked') AND EXISTS (
      SELECT 1 FROM trial_slots s WHERE s.release_id=NEW.release_id AND s.device_profile=NEW.device_profile
        AND s.generation=NEW.generation AND s.state=NEW.state AND s.outage=0
        AND s.viewer_hash<>NEW.viewer_hash AND s.network_hash<>NEW.network_hash);
END;

-- Completing the experiment never creates a play_profiles row or an execution grant.
-- A ranked poster still requires a click and an independent distribution budget.
CREATE TRIGGER trial_finish_wave AFTER UPDATE OF state ON trial_slots
WHEN NEW.visible_at IS NOT NULL AND NEW.state IN ('settled','abandoned')
BEGIN
  UPDATE ugc_distribution SET state='click_ranked',generation=generation+1
  WHERE release_id=NEW.release_id AND device_profile=NEW.device_profile AND generation=NEW.generation AND state='trial'
    AND EXISTS (SELECT 1 FROM trial_slots s WHERE s.release_id=NEW.release_id AND s.device_profile=NEW.device_profile
      AND s.generation=NEW.generation AND s.visible_at IS NOT NULL
      GROUP BY s.release_id HAVING count(*)=50 AND sum(s.state IN ('settled','abandoned'))=50
        AND sum(s.state='settled' AND s.outage=0)>=20
        AND count(DISTINCT CASE WHEN s.state='settled' AND s.outage=0 THEN s.network_hash END)>=5);
END;

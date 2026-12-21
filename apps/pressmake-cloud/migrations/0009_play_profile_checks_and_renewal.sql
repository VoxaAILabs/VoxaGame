-- Install before switching Workers. 0007 remains the manifest owner and
-- receives a single compatibility projection. Never fan out source rights.
-- On a later visibility restoration keep the original boot reference as
-- evidence even if a fresh check replaces the live release/session pointer.
ALTER TABLE publish_sessions ADD COLUMN original_studio_check_id TEXT REFERENCES studio_checks(check_id);
CREATE TRIGGER preserve_original_boot BEFORE UPDATE OF original_studio_check_id ON publish_sessions
WHEN OLD.original_studio_check_id IS NOT NULL AND OLD.original_studio_check_id IS NOT NEW.original_studio_check_id
BEGIN
  SELECT RAISE(ABORT,'Original publish evidence is immutable');
END;

CREATE TABLE play_profile_checks (
  release_id TEXT NOT NULL REFERENCES play_profiles(release_id) ON DELETE CASCADE,
  device_profile TEXT NOT NULL CHECK (device_profile IN ('touch_portrait','touch_landscape','desktop_pointer')),
  artifact_digest TEXT NOT NULL,
  check_id TEXT,
  eligibility TEXT NOT NULL CHECK (eligibility IN ('pending','eligible','featured','rejected','revoked')),
  sort_key REAL NOT NULL,
  lease_owner TEXT CHECK (length(lease_owner) BETWEEN 1 AND 128),
  lease_until TEXT,
  generation INTEGER NOT NULL DEFAULT 0 CHECK (generation >= 0),
  next_attempt_at TEXT,
  renewal_attempts INTEGER NOT NULL DEFAULT 0 CHECK (renewal_attempts BETWEEN 0 AND 2147483647),
  last_renewal_error TEXT CHECK (length(last_renewal_error) <= 128),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  trust_digest TEXT CHECK (length(trust_digest)=64),
  PRIMARY KEY (release_id, device_profile),
  CHECK ((lease_owner IS NULL) = (lease_until IS NULL)),
  CHECK (julianday(updated_at) IS NOT NULL),
  CHECK (lease_until IS NULL OR (julianday(lease_until) IS NOT NULL AND
    julianday(lease_until)>julianday(updated_at) AND next_attempt_at IS NULL AND
    eligibility IN ('pending','eligible','featured') AND
    julianday(lease_until) <= julianday(updated_at,'+15 minutes'))),
  CHECK (next_attempt_at IS NULL OR julianday(next_attempt_at) IS NOT NULL),
  CHECK (eligibility NOT IN ('eligible','featured') OR check_id IS NOT NULL),
  FOREIGN KEY (check_id, artifact_digest) REFERENCES studio_checks(check_id, artifact_digest)
) STRICT;
CREATE INDEX play_profile_candidates ON play_profile_checks(device_profile,eligibility,sort_key DESC,release_id DESC);
CREATE INDEX play_renewal_due ON play_profile_checks(eligibility,lease_until,next_attempt_at);

-- Archive state, draft pointers and the age of the original boot receipt
-- have no bearing on a published build's independent Play certification.
CREATE VIEW play_public_builds AS
SELECT f.release_id,f.artifact_digest,r.author_id,b.build_id,b.policy_version,boot.checker_id
FROM play_profiles f
JOIN releases r ON r.release_id=f.release_id AND r.artifact_digest_hex=f.artifact_digest
JOIN users u ON u.id=r.author_id AND u.suspended_at IS NULL
LEFT JOIN projects p ON p.author_id=r.author_id AND p.project_key=r.project_key
JOIN studio_builds b ON b.build_id=r.studio_build_id AND b.artifact_digest=f.artifact_digest
JOIN studio_projects s ON s.project_id=b.project_id AND s.owner_id=r.author_id AND s.engine=r.engine_id
JOIN studio_checks boot ON boot.check_id=r.studio_check_id AND boot.build_id=b.build_id
  AND boot.purpose='boot' AND boot.result='passed' AND boot.authority='trusted_checker'
  AND boot.policy_version=b.policy_version
WHERE r.status='active' AND r.visibility='public' AND r.assets_purged=0 AND r.is_project_latest=1
  AND b.kind='formal' AND b.status='verified' AND f.contract_version=1
  AND (r.project_key IS NULL OR (p.latest_release_id=r.release_id AND p.visibility='public' AND p.status='active'));

CREATE VIEW play_valid_attestations AS
SELECT v.release_id,v.artifact_digest,c.device_profile,c.check_id,c.purpose
FROM play_public_builds v JOIN studio_checks c USING(build_id,artifact_digest,checker_id,policy_version)
WHERE c.authority='trusted_checker' AND c.result='passed' AND c.purpose IN ('play','featured')
  AND julianday(c.checked_at)<=julianday('now') AND julianday(c.expires_at)>julianday('now');

-- Preserve previous evidence for retries. Invalid legacy bindings cannot
-- grant access. Never requeue an administrative removal or a rejection.
INSERT INTO play_profile_checks(release_id,device_profile,artifact_digest,check_id,eligibility,sort_key)
SELECT f.release_id,f.device_profile,f.artifact_digest,f.check_id,
  CASE WHEN f.eligibility IN ('revoked','rejected') THEN f.eligibility
       WHEN v.release_id IS NULL THEN 'revoked'
       WHEN a.check_id IS NULL THEN 'pending' ELSE f.eligibility END,f.sort_key
FROM play_profiles f LEFT JOIN play_public_builds v USING(release_id,artifact_digest)
LEFT JOIN play_valid_attestations a ON a.release_id=f.release_id AND a.artifact_digest=f.artifact_digest
  AND a.device_profile=f.device_profile AND a.check_id=f.check_id
  AND a.purpose=CASE WHEN f.eligibility='featured' THEN 'featured' ELSE 'play' END;
UPDATE community_feed_revision SET play_catalog_revision=play_catalog_revision+1 WHERE id=1;

CREATE TRIGGER play_device_attestation_insert BEFORE INSERT ON play_profile_checks
WHEN NOT EXISTS (SELECT 1 FROM play_profiles WHERE release_id=NEW.release_id AND artifact_digest=NEW.artifact_digest)
  OR (NEW.eligibility IN ('eligible','featured') AND NOT EXISTS (
    SELECT 1 FROM play_valid_attestations a
    WHERE a.release_id=NEW.release_id AND a.artifact_digest=NEW.artifact_digest
      AND a.device_profile=NEW.device_profile AND a.check_id=NEW.check_id
      AND a.purpose=CASE WHEN NEW.eligibility='featured' THEN 'featured' ELSE 'play' END))
BEGIN
  SELECT RAISE(ABORT,'Missing device play attestation');
END;

CREATE TRIGGER play_device_attestation_update BEFORE UPDATE ON play_profile_checks
WHEN NOT EXISTS (SELECT 1 FROM play_profiles WHERE release_id=NEW.release_id AND artifact_digest=NEW.artifact_digest)
  OR (NEW.eligibility IN ('eligible','featured') AND NOT EXISTS (
    SELECT 1 FROM play_valid_attestations a
    WHERE a.release_id=NEW.release_id AND a.artifact_digest=NEW.artifact_digest
      AND a.device_profile=NEW.device_profile AND a.check_id=NEW.check_id
      AND a.purpose=CASE WHEN NEW.eligibility='featured' THEN 'featured' ELSE 'play' END))
BEGIN
  SELECT RAISE(ABORT,'Missing device play attestation');
END;

CREATE TRIGGER play_device_fence BEFORE UPDATE ON play_profile_checks
WHEN NEW.generation<OLD.generation OR NEW.release_id<>OLD.release_id OR NEW.device_profile<>OLD.device_profile
BEGIN
  SELECT RAISE(ABORT,'Invalid play lease generation or device');
END;

CREATE TRIGGER play_device_revision_insert AFTER INSERT ON play_profile_checks
BEGIN
  UPDATE community_feed_revision SET play_catalog_revision=play_catalog_revision+1 WHERE id=1;
END;

CREATE TRIGGER play_device_revision_update AFTER UPDATE ON play_profile_checks
BEGIN
  UPDATE community_feed_revision SET play_catalog_revision=play_catalog_revision+1 WHERE id=1;
END;

CREATE TRIGGER play_device_revision_delete AFTER DELETE ON play_profile_checks
BEGIN
  UPDATE community_feed_revision SET play_catalog_revision=play_catalog_revision+1 WHERE id=1;
END;

-- Old publishers still write one row. New publishers add the other
-- device checks in the same D1 transaction.
CREATE TRIGGER play_compat_insert AFTER INSERT ON play_profiles
BEGIN
  INSERT INTO play_profile_checks(release_id,device_profile,artifact_digest,check_id,eligibility,sort_key)
  VALUES(NEW.release_id,NEW.device_profile,NEW.artifact_digest,NEW.check_id,NEW.eligibility,NEW.sort_key);
END;

CREATE TRIGGER play_compat_certify AFTER UPDATE OF check_id,device_profile,eligibility ON play_profiles
WHEN NEW.eligibility IN ('eligible','featured') AND NOT EXISTS (
  SELECT 1 FROM play_profile_checks WHERE release_id=NEW.release_id AND device_profile=NEW.device_profile
    AND eligibility=NEW.eligibility AND check_id=NEW.check_id)
BEGIN
  INSERT INTO play_profile_checks(release_id,device_profile,artifact_digest,check_id,eligibility,sort_key)
  VALUES(NEW.release_id,NEW.device_profile,NEW.artifact_digest,NEW.check_id,NEW.eligibility,NEW.sort_key)
  ON CONFLICT(release_id,device_profile) DO UPDATE SET check_id=excluded.check_id,
    eligibility=excluded.eligibility,trust_digest=NULL,lease_owner=NULL,lease_until=NULL,
    next_attempt_at=NULL,generation=generation+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now');
END;

CREATE TRIGGER play_compat_withdraw AFTER UPDATE OF eligibility ON play_profiles
WHEN NEW.eligibility='revoked'
BEGIN
  UPDATE play_profile_checks SET eligibility='revoked',lease_owner=NULL,lease_until=NULL,
    next_attempt_at=NULL,generation=generation+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
    WHERE eligibility<>'revoked' AND release_id=NEW.release_id;
END;

-- Also cover old Workers, moderation and direct changes of the public head.
CREATE TRIGGER play_withdraw_releases AFTER UPDATE OF status,visibility,is_project_latest,assets_purged,studio_build_id,artifact_digest_hex ON releases
WHEN NEW.status<>'active' OR NEW.visibility<>'public' OR NEW.is_project_latest<>1 OR NEW.assets_purged<>0
  OR NEW.studio_build_id IS NOT OLD.studio_build_id OR NEW.artifact_digest_hex<>OLD.artifact_digest_hex
BEGIN
  UPDATE play_profiles SET eligibility='revoked' WHERE release_id=OLD.release_id;
END;

CREATE TRIGGER play_withdraw_projects AFTER UPDATE OF status,visibility,latest_release_id ON projects
WHEN NEW.status<>'active' OR NEW.visibility<>'public' OR NEW.latest_release_id IS NOT OLD.latest_release_id
BEGIN
  UPDATE play_profiles SET eligibility='revoked' WHERE release_id=OLD.latest_release_id;
END;

CREATE TRIGGER play_withdraw_users AFTER UPDATE OF suspended_at ON users
WHEN NEW.suspended_at IS NOT NULL
BEGIN
  UPDATE play_profiles SET eligibility='revoked' WHERE release_id IN (SELECT release_id FROM releases WHERE author_id=NEW.id);
END;

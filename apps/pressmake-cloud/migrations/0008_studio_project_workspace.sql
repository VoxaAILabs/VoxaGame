ALTER TABLE studio_projects ADD COLUMN title TEXT
  CHECK (title IS NULL OR (length(trim(title)) BETWEEN 1 AND 80 AND length(title)<=80));
ALTER TABLE studio_projects ADD COLUMN cover_blob_digest TEXT
  CHECK (cover_blob_digest IS NULL OR
    (length(cover_blob_digest)=64 AND cover_blob_digest NOT GLOB '*[^0-9a-f]*'));
ALTER TABLE studio_projects ADD COLUMN archived_at TEXT;
ALTER TABLE studio_projects ADD COLUMN last_opened_at TEXT;
ALTER TABLE studio_projects ADD COLUMN metadata_version INTEGER NOT NULL DEFAULT 0
  CHECK (metadata_version >= 0);

CREATE TABLE studio_messages (
  message_id INTEGER PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES studio_projects(project_id),
  job_id TEXT,
  revision INTEGER,
  kind TEXT NOT NULL CHECK(kind IN ('user','assistant','milestone','repair','publish')),
  body TEXT NOT NULL CHECK(length(CAST(body AS BLOB)) BETWEEN 1 AND 16384),
  meta_json TEXT NOT NULL DEFAULT '{"v":1}'
    CHECK(length(CAST(meta_json AS BLOB))<=4096 AND json_valid(meta_json)
          AND json_type(meta_json)='object'),
  dedupe_key TEXT NOT NULL CHECK(length(dedupe_key) BETWEEN 1 AND 192),
  created_at TEXT NOT NULL,
  UNIQUE(project_id,dedupe_key),
  FOREIGN KEY(project_id,job_id) REFERENCES studio_jobs(project_id,job_id),
  FOREIGN KEY(project_id,revision) REFERENCES studio_revisions(project_id,revision)
) STRICT;
CREATE INDEX studio_messages_page ON studio_messages(project_id,message_id DESC);

-- Fence a grant issuer that read the build just before an archive committed.
CREATE TRIGGER studio_preview_active_project BEFORE INSERT ON studio_preview_grants
WHEN EXISTS (SELECT 1 FROM studio_projects p WHERE p.project_id=NEW.project_id
  AND p.owner_id=NEW.user_id AND p.archived_at IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT, 'Archived studio project');
END;

CREATE TRIGGER studio_messages_no_update BEFORE UPDATE ON studio_messages
BEGIN
  SELECT RAISE(ABORT, 'Studio messages are append-only');
END;
CREATE TRIGGER studio_messages_no_delete BEFORE DELETE ON studio_messages
BEGIN
  SELECT RAISE(ABORT, 'Studio messages are append-only');
END;
CREATE TRIGGER studio_messages_no_replace BEFORE INSERT ON studio_messages
WHEN EXISTS (SELECT 1 FROM studio_messages WHERE message_id=NEW.message_id
  OR (project_id=NEW.project_id AND dedupe_key=NEW.dedupe_key))
BEGIN
  SELECT RAISE(ABORT, 'Studio messages are append-only');
END;

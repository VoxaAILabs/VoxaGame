-- Stable projects are identified on releases by (author_id, project_key).
-- Keep the original release likes as attribution for per-release counts.
CREATE TABLE IF NOT EXISTS project_likes (
  project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (project_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_project_likes_user ON project_likes(user_id, project_id);

INSERT OR IGNORE INTO project_likes (project_id, user_id, created_at)
SELECT p.project_id, l.user_id, MIN(l.created_at)
FROM release_likes l INDEXED BY idx_release_likes_user
JOIN releases r ON r.release_id = l.release_id
JOIN projects p ON p.author_id = r.author_id AND p.project_key = r.project_key
GROUP BY p.project_id, l.user_id;

CREATE TRIGGER IF NOT EXISTS project_like_added AFTER INSERT ON project_likes
BEGIN
  UPDATE projects SET total_like_count = total_like_count + 1 WHERE project_id = NEW.project_id;
END;

CREATE TRIGGER IF NOT EXISTS project_like_removed AFTER DELETE ON project_likes
BEGIN
  UPDATE projects SET total_like_count = MAX(0, total_like_count - 1) WHERE project_id = OLD.project_id;
END;

-- A small, rebuildable index of latest releases, including standalone legacy games.
-- Keeping this separate avoids non-repeatable ALTERs and rewriting historical releases.
CREATE TABLE IF NOT EXISTS latest_release_ranks (
  release_id TEXT PRIMARY KEY REFERENCES releases(release_id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  visibility TEXT NOT NULL,
  engine_id TEXT NOT NULL,
  project_view_count INTEGER NOT NULL,
  project_like_count INTEGER NOT NULL,
  published_at TEXT NOT NULL
);

CREATE VIEW IF NOT EXISTS latest_release_scores AS
SELECT r.release_id, r.status, r.visibility, r.engine_id,
       COALESCE(p.total_view_count, r.view_count) AS project_view_count,
       COALESCE(p.total_like_count, r.like_count) AS project_like_count,
       r.published_at
FROM releases r
LEFT JOIN projects p ON p.author_id = r.author_id AND p.project_key = r.project_key
WHERE r.is_project_latest = 1;

-- Enumerate the 0005 status/visibility domains to seek only latest releases
-- through the existing composite index, skipping historical revisions.
INSERT OR IGNORE INTO latest_release_ranks
SELECT * FROM latest_release_scores
WHERE status IN ('active', 'hidden_under_review', 'unpublished_by_author', 'taken_down')
  AND visibility IN ('public', 'unlisted');

UPDATE community_feed_revision SET revision = revision + 1 WHERE id = 1 AND changes() > 0;

CREATE INDEX IF NOT EXISTS idx_latest_project_views
  ON latest_release_ranks(status, visibility, project_view_count DESC, published_at DESC, release_id DESC);
CREATE INDEX IF NOT EXISTS idx_latest_project_likes
  ON latest_release_ranks(status, visibility, project_like_count DESC, published_at DESC, release_id DESC);
CREATE INDEX IF NOT EXISTS idx_latest_project_engine_views
  ON latest_release_ranks(status, visibility, engine_id, project_view_count DESC, published_at DESC, release_id DESC);
CREATE INDEX IF NOT EXISTS idx_latest_project_engine_likes
  ON latest_release_ranks(status, visibility, engine_id, project_like_count DESC, published_at DESC, release_id DESC);

-- These run inside the publish batch. The new release inherits the existing
-- project's current totals before its pointer switches, even on a concurrent view.
CREATE TRIGGER IF NOT EXISTS latest_rank_insert AFTER INSERT ON releases
WHEN NEW.is_project_latest = 1
BEGIN
  INSERT INTO latest_release_ranks SELECT * FROM latest_release_scores WHERE release_id = NEW.release_id;
END;

CREATE TRIGGER IF NOT EXISTS latest_rank_update AFTER UPDATE OF status, visibility, is_project_latest ON releases
BEGIN
  DELETE FROM latest_release_ranks WHERE release_id = NEW.release_id;
  INSERT INTO latest_release_ranks SELECT * FROM latest_release_scores WHERE release_id = NEW.release_id;
END;

CREATE TRIGGER IF NOT EXISTS latest_rank_standalone AFTER UPDATE OF view_count, like_count ON releases
WHEN NEW.project_key IS NULL
BEGIN
  UPDATE latest_release_ranks SET project_view_count = NEW.view_count, project_like_count = NEW.like_count
  WHERE release_id = NEW.release_id;
END;

CREATE TRIGGER IF NOT EXISTS latest_rank_project_insert AFTER INSERT ON projects
BEGIN
  UPDATE latest_release_ranks SET project_view_count = NEW.total_view_count, project_like_count = NEW.total_like_count
  WHERE release_id = NEW.latest_release_id;
END;

-- An unlisted historical permalink can change the current public card, even
-- when the release-level public feed triggers from 0002 would not fire.
CREATE TRIGGER IF NOT EXISTS latest_rank_engagement AFTER UPDATE OF total_view_count, total_like_count ON projects
WHEN NEW.total_view_count <> OLD.total_view_count OR NEW.total_like_count <> OLD.total_like_count
BEGIN
  UPDATE latest_release_ranks SET project_view_count = NEW.total_view_count, project_like_count = NEW.total_like_count
  WHERE release_id = NEW.latest_release_id;
  UPDATE community_feed_revision SET revision = revision + 1 WHERE id = 1;
END;

-- Reconcile through idx_projects_latest_release. The trigger above refreshes
-- affected ranks and snapshots. Reapplying this migration makes no writes.
UPDATE projects
SET total_like_count = (SELECT COUNT(*) FROM project_likes WHERE project_id = projects.project_id)
WHERE latest_release_id IN (SELECT release_id FROM latest_release_ranks)
  AND total_like_count <> (SELECT COUNT(*) FROM project_likes WHERE project_id = projects.project_id);

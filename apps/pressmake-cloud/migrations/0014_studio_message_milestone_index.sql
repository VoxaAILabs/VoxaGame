-- Seek the latest milestone for each workspace revision without walking chat history.
CREATE INDEX IF NOT EXISTS idx_studio_messages_milestone
ON studio_messages(project_id, revision, message_id DESC)
WHERE kind = 'milestone';

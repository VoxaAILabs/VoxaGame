-- Read each revision's creator turns in message order without walking the project's chat.
CREATE INDEX IF NOT EXISTS idx_studio_messages_user_turn
ON studio_messages(project_id, job_id, message_id)
WHERE kind = 'user';

-- A usage statement and a recovered text reply can attest the same charge.
-- Preserve the first receipt in studio_operations for existing readers.
CREATE TABLE studio_text_receipts (
  operation_id TEXT PRIMARY KEY NOT NULL REFERENCES studio_operations(operation_id),
  usage_digest TEXT,
  reply_digest TEXT
);

-- Restored archive copies must stay distinguishable from new mail: they must
-- not be archived again, deleted and re-archived by delete_after_archive, or
-- trigger notifications, forwards and auto-replies.
ALTER TABLE imap_messages ADD COLUMN restored_from_archive INTEGER NOT NULL DEFAULT 0;
ALTER TABLE archived_messages ADD COLUMN restored_rfc_message_id TEXT;
ALTER TABLE archived_messages ADD COLUMN restored_at TEXT;

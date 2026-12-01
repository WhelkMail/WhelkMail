-- Independent index of archived message bodies.
--
-- Until now the storage reference lived only on `imap_messages`, so dropping the
-- mirror row (retention, prune after a folder move, a UIDVALIDITY reset) made an
-- archived copy unreachable and invisible to an account purge. This table keeps
-- the reference and enough metadata to identify the object on its own.
CREATE TABLE IF NOT EXISTS archived_messages (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  original_message_id TEXT NOT NULL,
  message_id TEXT,
  subject TEXT,
  from_email TEXT,
  sent_at TEXT,
  storage_driver TEXT NOT NULL,
  storage_key TEXT NOT NULL,
  archived_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'stored'
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_archived_messages_object ON archived_messages (account_id, storage_key);
CREATE INDEX IF NOT EXISTS idx_archived_messages_account ON archived_messages (account_id);

-- Seed the index from the archives that already exist so an upgrade does not
-- lose track of them.
INSERT INTO archived_messages (
  id, account_id, original_message_id, message_id, subject, from_email, sent_at,
  storage_driver, storage_key, archived_at, status
)
SELECT
  lower(hex(randomblob(16))), account_id, id, message_id, subject, from_email, sent_at,
  coalesce(archive_driver, 'archive'), archive_key, coalesce(updated_at, created_at), 'stored'
FROM imap_messages
WHERE archive_key IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM archived_messages am
    WHERE am.account_id = imap_messages.account_id AND am.storage_key = imap_messages.archive_key
  );

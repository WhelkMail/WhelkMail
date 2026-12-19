-- Recovery timestamp for an archive restore attempt. It lets a restore that
-- was interrupted in the 'restoring' or 'restore_unknown' state be recognized
-- as stale and retried, and promotes the row to 'restored' when the next sync
-- discovers the appended copy by its pre-registered Message-ID.
ALTER TABLE archived_messages ADD COLUMN restore_started_at TEXT;

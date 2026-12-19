-- Dedicated restore identifier and destination folder: a restored copy is
-- matched by its X-WhelkMail-Restore token in the chosen folder, never by the
-- original Message-ID that other copies (e.g. in Trash) may also share.
ALTER TABLE archived_messages ADD COLUMN restore_token TEXT;
ALTER TABLE archived_messages ADD COLUMN restore_folder TEXT;

-- One-time repair marker for legacy relay copy pointers (imap:<acc>:<folder>:<uid>)
-- so the sync rewrites them with UIDVALIDITY once after an upgrade.
ALTER TABLE imap_sync ADD COLUMN relay_pointers_repaired INTEGER NOT NULL DEFAULT 0;

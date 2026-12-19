-- Stability follow-ups: retention bookkeeping, deferred filter evaluation.
--
-- `retention_pruned` remembers how many mirror rows of the folder were removed
-- on purpose by metadata retention. Without it the sync compared the mirror
-- count with the provider count, took the intentional gap for an interrupted
-- backfill and downloaded the pruned metadata again on every run. The cutoff
-- lets a resumed backfill skip messages that are older than the retention
-- window instead of re-inserting them.
ALTER TABLE imap_sync ADD COLUMN retention_pruned INTEGER NOT NULL DEFAULT 0;
ALTER TABLE imap_sync ADD COLUMN retention_cutoff TEXT;

-- Marks a new message whose body-dependent filters could not be decided yet
-- because only its headers were mirrored. When the snippet is indexed the
-- filters are evaluated again and the forward side effect is queued too,
-- instead of being silently lost after the automation cursor moved past it.
ALTER TABLE imap_messages ADD COLUMN filter_pending INTEGER NOT NULL DEFAULT 0;

-- Fingerprint of APP_PASSWORD in the session row: rotating the password
-- invalidates every session created with the old one, and enabling 2FA or
-- changing it can revoke the others explicitly without killing the current one.
ALTER TABLE sessions ADD COLUMN password_fingerprint TEXT;

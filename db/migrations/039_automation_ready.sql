-- Explicit "the automation cursor has been seeded" flag.
--
-- `notified_uid = 0` is a valid cursor (an empty mailbox), so it cannot also
-- mean "never seeded": that made the first message into an empty mailbox look
-- like history and skip forwarding/auto-reply. The flag is set when a folder is
-- first established and reset on a UIDVALIDITY change.
ALTER TABLE imap_sync ADD COLUMN automation_ready INTEGER NOT NULL DEFAULT 0;

-- A mailbox that already has messages but whose automation cursor is still 0 was
-- synced but never drained (for example a Pages install without a cron yet).
-- Seed it at the current top so the upgrade does not process historical mail.
UPDATE imap_sync SET automation_ready = 1, notified_uid = max_uid
WHERE notified_uid = 0 AND max_uid > 0;

-- The rest (cursor already seeded, or an empty mailbox) is established as-is.
UPDATE imap_sync SET automation_ready = 1 WHERE automation_ready = 0;

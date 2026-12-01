-- Explicit "the automation cursor has been seeded" flag.
--
-- `notified_uid = 0` is a valid cursor (an empty mailbox), so it cannot also
-- mean "never seeded": that made the first message into an empty mailbox look
-- like history and skip forwarding/auto-reply. The flag is set when a folder is
-- first established and reset on a UIDVALIDITY change.
ALTER TABLE imap_sync ADD COLUMN automation_ready INTEGER NOT NULL DEFAULT 0;
-- Every mailbox that exists now is already established.
UPDATE imap_sync SET automation_ready = 1;

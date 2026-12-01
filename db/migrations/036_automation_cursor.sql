-- Automation cursor: the highest UID whose filters, forwarding, notification,
-- auto-reply and provider cleanup have run.
--
-- It is tracked separately from `max_uid` so a sync started by the UI (which
-- advances `max_uid` first) cannot hide new mail from the cron automations, and
-- it lets the cron drain a burst larger than one sync chunk.
--
-- Existing mailboxes are seeded at their current top so the upgrade does not
-- forward or announce historical mail.
ALTER TABLE imap_sync ADD COLUMN notified_uid INTEGER NOT NULL DEFAULT 0;
UPDATE imap_sync SET notified_uid = max_uid;

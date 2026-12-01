-- Durable queue of the side effects that follow a new message (forward, auto
-- reply). A failed or interrupted automation is retried with backoff; a
-- possibly-delivered send is recorded as `unknown` and never retried.
--
-- `status`: pending | running | done | failed | unknown
-- `next_attempt_at` is an epoch-second timestamp.
CREATE TABLE IF NOT EXISTS automation_tasks (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  target TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_automation_tasks_key ON automation_tasks (account_id, message_id, kind, target);
CREATE INDEX IF NOT EXISTS idx_automation_tasks_due ON automation_tasks (status, next_attempt_at);

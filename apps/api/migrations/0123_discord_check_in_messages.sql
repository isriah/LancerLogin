-- The Discord check-in message: one per meeting whose Discord check-in is on, posted in the attendance channel while the
-- meeting's attendance is open, with Check in and Check out buttons. The scheduler posts it, edits it when the meeting
-- changes, takes its buttons away when attendance closes, and removes it when the meeting is deleted, moved or turned off.
-- A row exists only while its message needs following: message_id is NULL until Discord accepts the post, and last_error
-- says why it has not. post_id makes a retried post the same post to Discord (its nonce).
-- meeting_id has no foreign key on purpose: a message must still be removed from Discord after its meeting's row is gone.
-- Operational, like discord_check_in_codes: it never travels in backups.
-- Additive: the previously deployed Worker never reads or writes this table.
CREATE TABLE IF NOT EXISTS discord_check_in_messages (
  installation_id TEXT NOT NULL REFERENCES installations(id) ON DELETE CASCADE,
  meeting_id TEXT NOT NULL,
  post_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  message_id TEXT,
  content_hash TEXT,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (installation_id, meeting_id)
);

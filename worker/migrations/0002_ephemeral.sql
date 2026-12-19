-- Short-lived bot UI messages that Telegram should delete on click, next message or after a TTL.

CREATE TABLE ephemeral_messages (
  chat_id TEXT NOT NULL,
  message_id INTEGER NOT NULL,
  user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (chat_id, message_id)
);
CREATE INDEX ephemeral_messages_expires ON ephemeral_messages(expires_at);
CREATE INDEX ephemeral_messages_user ON ephemeral_messages(user_id);

import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const migrationsDir = fileURLToPath(new URL("../migrations", import.meta.url));

test("all D1 migrations apply from an empty database and keep the schema constraints", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  const files = readdirSync(migrationsDir).filter((file) => file.endsWith(".sql")).sort();
  assert.ok(files.length > 0);
  for (const file of files) db.exec(readFileSync(`${migrationsDir}/${file}`, "utf8"));

  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>).map(
    (row) => row.name,
  );
  assert.deepEqual(tables, ["audit", "chat_messages", "ephemeral_messages", "links", "model_endpoints", "oauth_states", "sessions", "users"]);

  const ts = "2026-12-19T00:00:00Z";
  db.prepare(
    "INSERT INTO users (telegram_id, github_login, role, onboarding_state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run("1", "owner", "owner", "ready", ts, ts);
  const userId = Number((db.prepare("SELECT id FROM users WHERE telegram_id = '1'").get() as { id: number }).id);
  db.prepare(
    "INSERT INTO model_endpoints (id, user_id, label, base_url, model, key_ciphertext, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run("e1", userId, "main", "https://api.example.com", "m1", "sealed", ts, ts);
  db.prepare(
    "INSERT INTO ephemeral_messages (chat_id, message_id, user_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?)",
  ).run("1", 42, userId, ts, ts);
  assert.throws(() =>
    db.prepare(
      "INSERT INTO ephemeral_messages (chat_id, message_id, user_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?)",
    ).run("1", 42, userId, ts, ts),
  );

  const sessionColumns = (db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>).map((row) => row.name);
  assert.ok(sessionColumns.includes("last_seen_at"));
  db.prepare("INSERT INTO chat_messages (user_id, role, content, created_at) VALUES (?, ?, ?, ?)").run(userId, "user", "hello", ts);
  db.prepare("INSERT INTO chat_messages (user_id, role, content, created_at) VALUES (?, ?, ?, ?)").run(userId, "assistant", "hi", ts);
  assert.throws(() => db.prepare("INSERT INTO chat_messages (user_id, role, content, created_at) VALUES (?, ?, ?, ?)").run(userId, "system", "nope", ts));
  assert.throws(() => db.prepare("INSERT INTO chat_messages (user_id, role, content, created_at) VALUES (?, ?, ?, ?)").run(-1, "user", "orphan", ts));

  assert.throws(() =>
    db.prepare("INSERT INTO users (telegram_id, role, onboarding_state, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run("2", "admin", "start", ts, ts),
  );
  assert.throws(() =>
    db.prepare("INSERT INTO users (telegram_id, github_login, role, onboarding_state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)").run(
      "3",
      "OWNER",
      "member",
      "model",
      ts,
      ts,
    ),
  );

  db.prepare("DELETE FROM users WHERE id = ?").run(userId);
  assert.equal((db.prepare("SELECT COUNT(*) AS count FROM model_endpoints").get() as { count: number }).count, 0);
  assert.equal((db.prepare("SELECT COUNT(*) AS count FROM ephemeral_messages").get() as { count: number }).count, 0);
  assert.equal((db.prepare("SELECT COUNT(*) AS count FROM chat_messages").get() as { count: number }).count, 0);
  assert.equal((db.prepare("PRAGMA foreign_key_check").all() as unknown[]).length, 0);
});

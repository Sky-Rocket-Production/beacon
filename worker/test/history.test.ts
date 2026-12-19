import test from "node:test";
import assert from "node:assert/strict";

import { clearExpiredHistory, clearHistory, HISTORY_MAX_CONTENT, HISTORY_MAX_MESSAGES, HISTORY_RETENTION_DAYS, listHistory, recentHistory, recordChat } from "../src/history.ts";
import { ensureTelegramUser } from "../src/users.ts";
import { freshDb } from "./helpers.ts";

test("chat history keeps the latest 50 messages per user and exposes 10 turns to the model", async () => {
  const db = freshDb();
  const user = await ensureTelegramUser(db, "1001");
  const other = await ensureTelegramUser(db, "1002");
  await recordChat(db, other.id, "other user", "other answer");
  for (let index = 0; index < 60; index += 1) {
    await recordChat(db, user.id, `u${index}`, `a${index}`);
  }
  const count = await db.prepare("SELECT COUNT(*) AS count FROM chat_messages WHERE user_id = ?").bind(user.id).first<{ count: number }>();
  assert.equal(count?.count, HISTORY_MAX_MESSAGES);
  const latest = await listHistory(db, user.id, 100);
  assert.equal(latest[0].content, "u35");
  assert.equal(latest.at(-1)?.content, "a59");

  const recent = await recentHistory(db, user.id);
  assert.deepEqual(
    recent.map((turn) => `${turn.role}:${turn.content}`),
    ["user:u55", "assistant:a55", "user:u56", "assistant:a56", "user:u57", "assistant:a57", "user:u58", "assistant:a58", "user:u59", "assistant:a59"],
  );
  assert.equal((await clearHistory(db, user.id)), HISTORY_MAX_MESSAGES);
  assert.equal((await listHistory(db, user.id)).length, 0);
  assert.equal((await listHistory(db, other.id)).length, 2, "clearing one user does not touch another");
});

test("chat history caps long content, expires after the retention window and survives the scheduled cleanup", async () => {
  const db = freshDb();
  const user = await ensureTelegramUser(db, "1003");
  const now = Date.parse("2026-12-19T10:00:00Z");
  await recordChat(db, user.id, "u".repeat(HISTORY_MAX_CONTENT + 100), "a".repeat(HISTORY_MAX_CONTENT + 100), now);
  const rows = await listHistory(db, user.id, 10);
  assert.ok(rows.every((row) => row.content.length === HISTORY_MAX_CONTENT));

  const old = now - (HISTORY_RETENTION_DAYS + 1) * 24 * 60 * 60_000;
  await db
    .prepare("INSERT INTO chat_messages (user_id, role, content, created_at) VALUES (?, 'user', 'old', ?)")
    .bind(user.id, new Date(old).toISOString().replace(/\.\d{3}Z$/, "Z"))
    .run();
  assert.equal(await clearExpiredHistory(db, now), 1);
  assert.equal((await listHistory(db, user.id, 10)).length, 2);
});

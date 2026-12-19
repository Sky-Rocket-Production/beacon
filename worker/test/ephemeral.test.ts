import test from "node:test";
import assert from "node:assert/strict";

import worker from "../src/index.ts";
import { clearExpiredEphemeral, EPHEMERAL_TTL_MS, sendEphemeral } from "../src/ephemeral.ts";
import { freshDb, stubFetch, testEnv } from "./helpers.ts";

test("cron cleanup deletes only expired ephemeral messages and ignores Telegram delete failures", async () => {
  const db = freshDb();
  const env = testEnv(db);
  const deleted: Array<{ chat_id: string; message_id: number }> = [];
  const restore = stubFetch(async (url, init) => {
    if (url.startsWith("https://api.telegram.org/") && url.endsWith("/deleteMessage")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { chat_id: string; message_id: number };
      if (body.message_id === 200) return Response.json({ ok: false, description: "message to delete not found" });
      deleted.push(body);
      return Response.json({ ok: true, result: true });
    }
    throw new Error(`unexpected request: ${url}`);
  });
  try {
    const ts = "2026-12-19T00:00:00Z";
    const user = await db
      .prepare("INSERT INTO users (telegram_id, role, onboarding_state, created_at, updated_at) VALUES (?, ?, ?, ?, ?) RETURNING id")
      .bind("1", "owner", "start", ts, ts)
      .first<{ id: number }>();
    assert.ok(user?.id);
    await db
      .prepare("INSERT INTO ephemeral_messages (chat_id, message_id, user_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?)")
      .bind("1", 100, user!.id, "2026-12-18T23:59:00Z", ts)
      .run();
    await db
      .prepare("INSERT INTO ephemeral_messages (chat_id, message_id, user_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?)")
      .bind("1", 101, user!.id, "2026-12-19T00:10:00Z", ts)
      .run();
    await db
      .prepare("INSERT INTO ephemeral_messages (chat_id, message_id, user_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?)")
      .bind("2", 200, null, "2026-12-18T23:59:00Z", ts)
      .run();

    const cleared = await clearExpiredEphemeral(env, Date.parse("2026-12-19T00:00:00Z"));
    assert.equal(cleared, 2);
    assert.deepEqual(deleted, [{ chat_id: "1", message_id: 100 }]);
    const remaining = await db
      .prepare("SELECT chat_id, message_id FROM ephemeral_messages ORDER BY chat_id, message_id")
      .all<{ chat_id: string; message_id: number }>();
    assert.deepEqual(remaining.results.map((row) => ({ chat_id: row.chat_id, message_id: row.message_id })), [
      { chat_id: "1", message_id: 101 },
    ]);
  } finally {
    restore();
  }
});

test("the scheduled handler runs expiry cleanup and sendEphemeral records the TTL", async () => {
  const db = freshDb();
  const env = testEnv(db);
  const deleted: number[] = [];
  const restore = stubFetch(async (url, init) => {
    if (url.endsWith("/sendMessage")) return Response.json({ ok: true, result: { message_id: 77 } });
    if (url.endsWith("/deleteMessage")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { message_id: number };
      deleted.push(Number(body.message_id));
      return Response.json({ ok: true, result: true });
    }
    throw new Error(`unexpected request: ${url}`);
  });
  try {
    const sent = await sendEphemeral(env, "9", null, "temporary");
    assert.equal(sent.message_id, 77);
    const row = await db
      .prepare("SELECT expires_at, created_at FROM ephemeral_messages WHERE chat_id = '9' AND message_id = 77")
      .first<{ expires_at: string; created_at: string }>();
    assert.ok(row);
    assert.equal(Date.parse(row.expires_at) - Date.parse(row.created_at), EPHEMERAL_TTL_MS);
    await db
      .prepare("UPDATE ephemeral_messages SET expires_at = ? WHERE chat_id = '9' AND message_id = 77")
      .bind("2020-01-01T00:00:00Z")
      .run();
    const waits: Promise<unknown>[] = [];
    await worker.scheduled({} as ScheduledController, env, {
      waitUntil: (promise: Promise<unknown>) => waits.push(promise),
    } as unknown as ExecutionContext);
    await Promise.all(waits);
    assert.deepEqual(deleted, [77]);
    assert.equal((await db.prepare("SELECT COUNT(*) AS count FROM ephemeral_messages").first<{ count: number }>())?.count, 0);
  } finally {
    restore();
  }
});

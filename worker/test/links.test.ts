import test from "node:test";
import assert from "node:assert/strict";

import { freshDb, testEnv } from "./helpers.ts";
import { createKeyLink, consumeKeyLink, LINK_TTL_SECONDS } from "../src/links.ts";
import { ensureTelegramUser } from "../src/users.ts";

test("a key link is single-use, bound to its user and expires after five minutes", async () => {
  const db = freshDb();
  const env = testEnv(db);
  const user = await ensureTelegramUser(db, "555");
  const now = Date.parse("2026-12-19T10:00:00Z");
  const url = await createKeyLink(env, user.id, now);
  assert.ok(url);
  const token = new URL(url).hash.replace("#token=", "");
  const consumed = await consumeKeyLink(env, token, now + 1000);
  assert.equal(consumed?.id, user.id);
  assert.equal(await consumeKeyLink(env, token, now + 2000), null, "second use fails");

  const old = await createKeyLink(env, user.id, now - (LINK_TTL_SECONDS + 1) * 1000);
  const oldToken = new URL(old!).hash.replace("#token=", "");
  assert.equal(await consumeKeyLink(env, oldToken, now), null);
  assert.equal(await consumeKeyLink(env, "not-a-token", now), null);
});

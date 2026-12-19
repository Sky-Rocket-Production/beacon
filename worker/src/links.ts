/// <reference types="@cloudflare/workers-types" />

import type { Env } from "./env.ts";
import { publicOrigin } from "./config.ts";
import { randomToken, sha256Hex } from "./crypto.ts";
import { nowIso } from "./db.ts";
import { getUserById, type UserRow } from "./users.ts";

export const LINK_TTL_SECONDS = 5 * 60;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;

/** Create a single-use 5-minute key page link bound to one user; the token is only in the URL fragment. */
export async function createKeyLink(env: Env, userId: number, nowMs = Date.now()): Promise<string | null> {
  const origin = publicOrigin(env);
  if (!origin) return null;
  const token = randomToken(32);
  const createdAt = nowIso(nowMs);
  const expiresAt = nowIso(nowMs + LINK_TTL_SECONDS * 1000);
  await env.DB.prepare("DELETE FROM links WHERE expires_at <= ?").bind(createdAt).run();
  await env.DB.prepare("INSERT INTO links (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)")
    .bind(await sha256Hex(token), userId, expiresAt, createdAt)
    .run();
  return `${origin}/key#token=${token}`;
}

/** Consume a key page link once; returns the bound user or null when invalid, used or expired. */
export async function consumeKeyLink(env: Env, token: string, nowMs = Date.now()): Promise<UserRow | null> {
  if (!TOKEN_PATTERN.test(token)) return null;
  const hash = await sha256Hex(token);
  const row = await env.DB.prepare("SELECT token_hash, user_id, expires_at, used_at FROM links WHERE token_hash = ?")
    .bind(hash)
    .first<{ token_hash: string; user_id: number; expires_at: string; used_at: string | null }>();
  if (!row || row.used_at !== null) return null;
  const now = nowIso(nowMs);
  if (Date.parse(row.expires_at) <= nowMs) return null;
  const updated = await env.DB.prepare("UPDATE links SET used_at = ? WHERE token_hash = ? AND used_at IS NULL")
    .bind(now, hash)
    .run();
  if (updated.meta.changes !== 1) return null;
  return getUserById(env.DB, row.user_id);
}

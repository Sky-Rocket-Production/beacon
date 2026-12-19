/// <reference types="@cloudflare/workers-types" />

import { randomToken, safeEqual, sha256Hex } from "./crypto.ts";
import { nowIso } from "./db.ts";
import { getUserById, type UserRow } from "./users.ts";

export const SESSION_COOKIE = "beacon_session";
export const SESSION_TTL_SECONDS = 24 * 60 * 60;
export const INIT_DATA_MAX_AGE_SECONDS = 24 * 60 * 60;

export interface SessionRow {
  token_hash: string;
  user_id: number;
  csrf: string;
  expires_at: string;
  created_at: string;
  last_seen_at: string | null;
}

export interface SessionSummary {
  count: number;
  lastSeenAt: string | null;
}

export interface NewSession {
  token: string;
  csrf: string;
  expiresAt: string;
}

export async function createSession(db: D1Database, userId: number, nowMs = Date.now()): Promise<NewSession> {
  const token = randomToken(32);
  const csrf = randomToken(24);
  const createdAt = nowIso(nowMs);
  const expiresAt = nowIso(nowMs + SESSION_TTL_SECONDS * 1000);
  await db.prepare("DELETE FROM sessions WHERE expires_at <= ?").bind(createdAt).run();
  await db
    .prepare("INSERT INTO sessions (token_hash, user_id, csrf, expires_at, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(await sha256Hex(token), userId, csrf, expiresAt, createdAt, createdAt)
    .run();
  return { token, csrf, expiresAt };
}

export function sessionCookie(token: string): string {
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_TTL_SECONDS}`;
}

export function clearSessionCookie(): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

export function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get("Cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return null;
}

export interface LoadedSession {
  session: SessionRow;
  user: UserRow;
}

export async function loadSession(db: D1Database, request: Request, nowMs = Date.now()): Promise<LoadedSession | null> {
  const token = readCookie(request, SESSION_COOKIE);
  if (!token) return null;
  const hash = await sha256Hex(token);
  const session = await db.prepare("SELECT * FROM sessions WHERE token_hash = ?").bind(hash).first<SessionRow>();
  if (!session) return null;
  if (Date.parse(session.expires_at) <= nowMs) {
    await db.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(hash).run();
    return null;
  }
  const user = await getUserById(db, session.user_id);
  if (!user) return null;
  const seenAt = nowIso(nowMs);
  await db.prepare("UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?").bind(seenAt, hash).run();
  session.last_seen_at = seenAt;
  return { session, user };
}

export async function destroySession(db: D1Database, rawToken: string): Promise<void> {
  await db.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await sha256Hex(rawToken)).run();
}

export async function revokeUserSessions(db: D1Database, userId: number): Promise<number> {
  const result = await db.prepare("DELETE FROM sessions WHERE user_id = ?").bind(userId).run();
  return Number(result.meta.changes ?? 0);
}

export async function sessionSummary(db: D1Database, userId: number, nowMs = Date.now()): Promise<SessionSummary> {
  const row = await db
    .prepare(
      "SELECT COUNT(*) AS count, MAX(COALESCE(last_seen_at, created_at)) AS last_seen_at " +
        "FROM sessions WHERE user_id = ? AND expires_at > ?",
    )
    .bind(userId, nowIso(nowMs))
    .first<{ count: number; last_seen_at: string | null }>();
  return { count: row?.count ?? 0, lastSeenAt: row?.last_seen_at ?? null };
}

export function csrfMatches(provided: string | null, expected: string): boolean {
  return provided !== null && safeEqual(provided, expected);
}

/* ---------- Telegram Mini App initData ---------- */

export interface WebAppUser {
  id: number;
  first_name?: string;
  username?: string;
}

const encoder = new TextEncoder();

async function hmac(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const cryptoKey = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, data));
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Verify Telegram WebApp initData (https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app).
 * secret = HMAC_SHA256(key="WebAppData", data=bot_token); hash = HMAC_SHA256(key=secret, data=data_check_string).
 */
export async function verifyInitData(
  initData: string,
  botToken: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<WebAppUser | null> {
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) return null;
  params.delete("hash");
  const checkString = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");
  const secret = await hmac(encoder.encode("WebAppData"), encoder.encode(botToken));
  const digest = hex(await hmac(secret, encoder.encode(checkString)));
  if (!safeEqual(hash, digest)) return null;
  const authDate = Number(params.get("auth_date") ?? 0);
  if (!Number.isFinite(authDate) || nowSeconds - authDate > INIT_DATA_MAX_AGE_SECONDS) return null;
  const userJson = params.get("user");
  if (!userJson) return null;
  try {
    const user = JSON.parse(userJson) as { id?: unknown; first_name?: string; username?: string };
    if (typeof user.id !== "number") return null;
    return user as WebAppUser;
  } catch {
    return null;
  }
}

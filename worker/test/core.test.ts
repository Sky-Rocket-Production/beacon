import test from "node:test";
import assert from "node:assert/strict";

import { freshDb } from "./helpers.ts";
import { decrypt, encrypt, randomToken, safeEqual, sha256Hex } from "../src/crypto.ts";
import { ensureTelegramUser, createGithubUser, getUserByTelegramId, nextOnboardingState, updateUser } from "../src/users.ts";
import { createSession, csrfMatches, destroySession, loadSession, sessionCookie, verifyInitData } from "../src/session.ts";
import { roleStale } from "../src/roles.ts";

test("AES-GCM encrypt/decrypt round-trips and uses a fresh IV", async () => {
  const first = await encrypt("my-secret", "sk-test-value");
  const second = await encrypt("my-secret", "sk-test-value");
  assert.notEqual(first, second);
  assert.equal(await decrypt("my-secret", first), "sk-test-value");
  await assert.rejects(() => decrypt("other-secret", first));
});

test("random tokens are URL-safe and compare in constant time", async () => {
  const a = randomToken(32);
  assert.match(a, /^[A-Za-z0-9_-]{43}$/);
  assert.ok(safeEqual(a, a));
  assert.ok(!safeEqual(a, randomToken(32)));
  assert.match(await sha256Hex("x"), /^[0-9a-f]{64}$/);
});

test("migration runs from an empty database and users/onboarding round-trip", async () => {
  const db = freshDb();
  const user = await ensureTelegramUser(db, "555");
  assert.equal(user.onboarding_state, "start");
  assert.equal(user.role, "guest");
  const again = await ensureTelegramUser(db, "555");
  assert.equal(again.id, user.id);
  await updateUser(db, user.id, { github_login: "TPC-Pascal", role: "owner", active_endpoint_id: "e1" });
  const updated = await getUserByTelegramId(db, "555");
  assert.equal(updated?.github_login, "TPC-Pascal");
  assert.equal(nextOnboardingState(updated!), "ready");
  assert.equal(nextOnboardingState({ ...updated!, active_endpoint_id: null }), "model");
  assert.equal(nextOnboardingState({ ...updated!, role: "guest" }), "github");
  const ghUser = await createGithubUser(db, "other-owner", "owner");
  assert.equal(ghUser.github_login, "other-owner");
});

test("sessions live 24 hours, hash their token and are destroyed on logout", async () => {
  const db = freshDb();
  const user = await ensureTelegramUser(db, "777");
  const now = Date.parse("2026-12-19T10:00:00Z");
  const session = await createSession(db, user.id, now);
  const request = new Request("https://worker.test/api/me", { headers: { Cookie: sessionCookie(session.token) } });
  const loaded = await loadSession(db, request, now + 1000);
  assert.equal(loaded?.user.id, user.id);
  assert.equal(loaded?.session.last_seen_at, "2026-12-19T10:00:01Z");
  assert.ok(csrfMatches(session.csrf, loaded!.session.csrf));
  assert.ok(!csrfMatches("wrong", loaded!.session.csrf));
  assert.equal(await loadSession(db, request, now + 25 * 60 * 60 * 1000), null);
  const second = await createSession(db, user.id, now);
  await destroySession(db, second.token);
  assert.equal(await loadSession(db, new Request("https://x", { headers: { Cookie: sessionCookie(second.token) } }), now), null);
});

test("role staleness uses the 24-hour window", () => {
  const now = Date.parse("2026-12-19T10:00:00Z");
  assert.equal(roleStale({ role_checked_at: null }, now), true);
  assert.equal(roleStale({ role_checked_at: new Date(now - 23 * 3600_000).toISOString() }, now), false);
  assert.equal(roleStale({ role_checked_at: new Date(now - 25 * 3600_000).toISOString() }, now), true);
});

const TOKEN = "123456:test-token";
const encoder = new TextEncoder();

async function hmac(key: Uint8Array | string, data: string): Promise<Uint8Array> {
  const material = typeof key === "string" ? encoder.encode(key) : key;
  const cryptoKey = await crypto.subtle.importKey("raw", material, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(data)));
}

function toHex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function initData(fields: Record<string, string>, token = TOKEN): Promise<string> {
  const check = Object.entries(fields).sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => `${key}=${value}`).join("\n");
  const secret = await hmac("WebAppData", token);
  const hash = toHex(await hmac(secret, check));
  return new URLSearchParams({ ...fields, hash }).toString();
}

const nowSeconds = Math.floor(Date.now() / 1000);
const userJson = JSON.stringify({ id: 5559704154, first_name: "Admin" });

test("valid initData returns the user", async () => {
  const data = await initData({ auth_date: String(nowSeconds), query_id: "AAE", user: userJson });
  const parsed = await verifyInitData(data, TOKEN, nowSeconds);
  assert.equal(parsed?.id, 5559704154);
});

test("a wrong bot token or tampered fields fails the signature", async () => {
  const data = await initData({ auth_date: String(nowSeconds), user: userJson });
  assert.equal(await verifyInitData(data, "999:other", nowSeconds), null);
  assert.equal(await verifyInitData(data.replace("5559704154", "1111111111"), TOKEN, nowSeconds), null);
});

test("initData stays valid for the one-day session and rejects stale or malformed values", async () => {
  const twoHours = nowSeconds - 7200;
  assert.ok(await verifyInitData(await initData({ auth_date: String(twoHours), user: userJson }), TOKEN, nowSeconds));
  assert.equal(await verifyInitData(await initData({ auth_date: String(nowSeconds - 25 * 60 * 60), user: userJson }), TOKEN, nowSeconds), null);
  assert.equal(await verifyInitData("auth_date=1&user=x", TOKEN, nowSeconds), null);
  assert.equal(await verifyInitData(await initData({ auth_date: String(nowSeconds) }), TOKEN, nowSeconds), null);
  assert.equal(await verifyInitData("", TOKEN, nowSeconds), null);
});

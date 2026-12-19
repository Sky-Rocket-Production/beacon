import test from "node:test";
import assert from "node:assert/strict";

import { freshDb, signInitData, stubFetch, testEnv } from "./helpers.ts";
import worker from "../src/index.ts";
import { createSession, sessionCookie } from "../src/session.ts";
import { createKeyLink } from "../src/links.ts";
import { ensureTelegramUser, getUserById, updateUser } from "../src/users.ts";
import { getEndpointRow } from "../src/endpoints.ts";
import { clearTokenCache } from "../src/github.ts";

async function memberUser(db: D1Database, telegramId = "555") {
  const user = await ensureTelegramUser(db, telegramId);
  await updateUser(db, user.id, {
    github_login: "tpc-pascal",
    role: "member",
    role_checked_at: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
  });
  return (await getUserById(db, user.id))!;
}

test("the key page is served as a minimal single page", async () => {
  const res = await worker.fetch(new Request("https://worker.test/key"), testEnv(freshDb()));
  assert.equal(res.status, 200);
  assert.match(res.headers.get("Content-Security-Policy") ?? "", /default-src 'self'/);
  const html = await res.text();
  assert.match(html, /Beacon key page/);
  assert.match(html, /\/api\/link/);
  assert.doesNotMatch(html, /\/api\/action/);
  assert.match(html, /Web sessions:/);
  assert.doesNotMatch(html, /\/api\/logout/);
  assert.doesNotMatch(html, />Logout</);
  assert.match(html, /syncSession/);
});

test("initData opens a session, exposes no keys and allows endpoint CRUD with CSRF", async () => {
  const db = freshDb();
  const env = testEnv(db);
  const user = await memberUser(db);
  const nowSeconds = Math.floor(Date.now() / 1000);
  const init = await signInitData({ auth_date: String(nowSeconds), user: JSON.stringify({ id: 555, first_name: "Member" }) });
  const meRes = await worker.fetch(
    new Request("https://worker.test/api/me", { headers: { "X-Telegram-Init-Data": init } }),
    env,
  );
  assert.equal(meRes.status, 200);
  const cookie = meRes.headers.get("Set-Cookie") ?? "";
  assert.match(cookie, /beacon_session=/);
  const me = (await meRes.json()) as { ok: boolean; csrf: string; user: { role: string }; models: unknown[] };
  assert.equal(me.ok, true);
  assert.equal(me.user.role, "member");
  assert.equal(me.models.length, 0);
  const sessionCookieHeader = cookie.split(";")[0];

  const noCsrf = await worker.fetch(
    new Request("https://worker.test/api/endpoints", {
      method: "POST",
      headers: { Cookie: sessionCookieHeader, "Content-Type": "application/json" },
      body: JSON.stringify({ label: "main", base_url: "https://api.example.com/v1", model: "m1", api_key: "sk-secret-123" }),
    }),
    env,
  );
  assert.equal(noCsrf.status, 403);

  const created = await worker.fetch(
    new Request("https://worker.test/api/endpoints", {
      method: "POST",
      headers: { Cookie: sessionCookieHeader, "Content-Type": "application/json", "X-CSRF-Token": me.csrf },
      body: JSON.stringify({ label: "main", base_url: "https://api.example.com/v1", model: "m1", api_key: "sk-secret-123" }),
    }),
    env,
  );
  assert.equal(created.status, 200);
  const createdBody = (await created.json()) as { models: Array<{ id: string; active: boolean; label: string }>; user: { active_endpoint_id: string } };
  assert.equal(createdBody.models.length, 1);
  assert.equal(createdBody.models[0].active, true);
  assert.ok(!JSON.stringify(createdBody).includes("sk-secret-123"));
  const id = createdBody.models[0].id;
  const row = await getEndpointRow(db, user.id, id);
  assert.ok(row && row.key_ciphertext !== "sk-secret-123" && !row.key_ciphertext.includes("sk-secret-123"));
  const afterCreate = (await getUserById(db, user.id))!;
  assert.equal(afterCreate.onboarding_state, "ready");

  const updated = await worker.fetch(
    new Request(`https://worker.test/api/endpoints/${id}`, {
      method: "PATCH",
      headers: { Cookie: sessionCookieHeader, "Content-Type": "application/json", "X-CSRF-Token": me.csrf },
      body: JSON.stringify({ label: "renamed", base_url: "https://api.example.com/v1", model: "m2" }),
    }),
    env,
  );
  assert.equal(updated.status, 200);
  const afterUpdate = await getEndpointRow(db, user.id, id);
  assert.equal(afterUpdate?.label, "renamed");
  assert.equal(afterUpdate?.model, "m2");
  assert.equal(afterUpdate?.key_ciphertext, row!.key_ciphertext);

  const deleted = await worker.fetch(
    new Request(`https://worker.test/api/endpoints/${id}`, {
      method: "DELETE",
      headers: { Cookie: sessionCookieHeader, "X-CSRF-Token": me.csrf },
    }),
    env,
  );
  assert.equal(deleted.status, 200);
  const afterDelete = (await getUserById(db, user.id))!;
  assert.equal(afterDelete.active_endpoint_id, null);
  assert.equal(afterDelete.onboarding_state, "model");
});

test("guests cannot manage endpoints and logged-out callers get 401", async () => {
  const db = freshDb();
  const env = testEnv(db);
  const user = await ensureTelegramUser(db, "556");
  const nowSeconds = Math.floor(Date.now() / 1000);
  const init = await signInitData({ auth_date: String(nowSeconds), user: JSON.stringify({ id: 556 }) });
  const meRes = await worker.fetch(new Request("https://worker.test/api/me", { headers: { "X-Telegram-Init-Data": init } }), env);
  const me = (await meRes.json()) as { csrf: string; user: { role: string } };
  assert.equal(me.user.role, "guest");
  const cookie = (meRes.headers.get("Set-Cookie") ?? "").split(";")[0];
  const denied = await worker.fetch(
    new Request("https://worker.test/api/endpoints", {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "application/json", "X-CSRF-Token": me.csrf },
      body: JSON.stringify({ label: "main", base_url: "https://api.example.com", model: "m", api_key: "k" }),
    }),
    env,
  );
  assert.equal(denied.status, 403);
  assert.equal((await worker.fetch(new Request("https://worker.test/api/me"), env)).status, 401);
  void user;
});

test("a one-time bot link creates a session once and fails after reuse", async () => {
  const db = freshDb();
  const env = testEnv(db);
  const user = await memberUser(db, "557");
  const url = await createKeyLink(env, user.id);
  const token = new URL(url!).hash.replace("#token=", "");
  const first = await worker.fetch(
    new Request("https://worker.test/api/link", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token }),
    }),
    env,
  );
  assert.equal(first.status, 200);
  assert.match(first.headers.get("Set-Cookie") ?? "", /beacon_session=/);
  const sessionCookieHeader = (first.headers.get("Set-Cookie") ?? "").split(";")[0];
  const secondLink = await createKeyLink(env, user.id);
  const secondToken = new URL(secondLink!).hash.replace("#token=", "");
  const reused = await worker.fetch(
    new Request("https://worker.test/api/link", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: sessionCookieHeader },
      body: JSON.stringify({ token: secondToken }),
    }),
    env,
  );
  assert.equal(reused.status, 200);
  const reusedBody = (await reused.json()) as { sessions: number };
  assert.equal(reusedBody.sessions, 1);
  const sessionCount = await db.prepare("SELECT COUNT(*) AS count FROM sessions WHERE user_id = ?").bind(user.id).first<{ count: number }>();
  assert.equal(sessionCount?.count, 1, "reopening the key page reuses the existing web session");
  const second = await worker.fetch(
    new Request("https://worker.test/api/link", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token }),
    }),
    env,
  );
  assert.equal(second.status, 401);
});

test("cookie sessions work and logout clears them", async () => {
  const db = freshDb();
  const env = testEnv(db);
  const user = await memberUser(db, "558");
  const session = await createSession(db, user.id);
  const headers = { Cookie: sessionCookie(session.token), "X-CSRF-Token": session.csrf };
  const me = await worker.fetch(new Request("https://worker.test/api/me", { headers }), env);
  assert.equal(me.status, 200);
  const meData = (await me.json()) as { sessions: number; session: { created_at: string; last_seen_at: string } };
  assert.equal(meData.sessions, 1);
  assert.ok(meData.session.created_at);
  assert.ok(meData.session.last_seen_at);
  const out = await worker.fetch(new Request("https://worker.test/api/logout", { method: "POST", headers }), env);
  assert.equal(out.status, 200);
  assert.match(out.headers.get("Set-Cookie") ?? "", /Max-Age=0/);
  assert.equal((await worker.fetch(new Request("https://worker.test/api/me", { headers }), env)).status, 401);
});

test("GitHub OAuth login binds the GitHub account once and opens a web session", async () => {
  const db = freshDb();
  const env = testEnv(db);
  clearTokenCache();
  const restore = stubFetch((url) => {
    if (url === "https://github.com/login/oauth/access_token") return Response.json({ access_token: "ghu_test" });
    if (url === "https://api.github.com/user") return Response.json({ login: "tpc-pascal" });
    if (url.includes("/app/installations/") && url.endsWith("/access_tokens")) return Response.json({ token: "installation-token" });
    if (url.includes("/orgs/Sky-Rocket-Production/members?role=admin")) return Response.json([{ login: "tpc-pascal" }]);
    return new Response("unexpected", { status: 500 });
  });
  try {
    const start = await worker.fetch(new Request("https://worker.test/login/start"), env);
    assert.equal(start.status, 302);
    const authorize = new URL(start.headers.get("Location") ?? "");
    assert.equal(authorize.origin, "https://github.com");
    assert.equal(authorize.pathname, "/login/oauth/authorize");
    const state = authorize.searchParams.get("state") ?? "";
    assert.ok(state);
    const callback = await worker.fetch(
      new Request(`https://worker.test/login/callback?code=test-code&state=${encodeURIComponent(state)}`),
      env,
    );
    assert.equal(callback.status, 303);
    assert.equal(callback.headers.get("Location"), "/key");
    const cookie = (callback.headers.get("Set-Cookie") ?? "").split(";")[0];
    assert.match(cookie, /beacon_session=/);
    const me = await worker.fetch(new Request("https://worker.test/api/me", { headers: { Cookie: cookie } }), env);
    assert.equal(me.status, 200);
    const data = (await me.json()) as { user: { github: string; role: string } };
    assert.equal(data.user.github, "tpc-pascal");
    assert.equal(data.user.role, "owner");
    const replay = await worker.fetch(
      new Request(`https://worker.test/login/callback?code=test-code&state=${encodeURIComponent(state)}`),
      env,
    );
    assert.equal(replay.status, 303);
    assert.match(replay.headers.get("Location") ?? "", /login=expired/);
  } finally {
    restore();
    clearTokenCache();
  }
});

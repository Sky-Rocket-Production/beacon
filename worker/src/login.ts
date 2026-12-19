/// <reference types="@cloudflare/workers-types" />

import type { Env } from "./env.ts";
import { createPkce, exchangeCode, fetchGitHubUser, githubAuthorizeUrl, pkceChallenge, recheckRole, ORG } from "./auth.ts";
import { audit } from "./audit.ts";
import { callbackUrl } from "./config.ts";
import { randomToken } from "./crypto.ts";
import { nowIso } from "./db.ts";
import { installationToken } from "./github.ts";
import { errorText } from "./redact.ts";
import { createSession, loadSession, sessionCookie } from "./session.ts";
import { createGithubUser, getUserByGithubLogin, getUserById, linkGithubIdentity, type UserRow } from "./users.ts";

export const OAUTH_TTL_SECONDS = 10 * 60;
const STATE_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;

export interface OAuthStateRow {
  state: string;
  user_id: number | null;
  mode: "bot" | "web";
  code_verifier: string;
  redirect_uri: string;
  expires_at: string;
  created_at: string;
}

function redirect(location: string, cookie?: string): Response {
  const headers: Record<string, string> = {
    Location: location,
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
  };
  if (cookie) headers["Set-Cookie"] = cookie;
  return new Response(null, { status: 303, headers });
}

export async function createOAuthState(
  env: Env,
  userId: number | null,
  mode: "web" | "bot",
  nowMs = Date.now(),
): Promise<{ state: string; verifier: string; redirectUri: string } | null> {
  const redirectUri = callbackUrl(env);
  if (!redirectUri || !env.SKY_ROCKET_OAUTH_CLIENT_ID || !env.SKY_ROCKET_OAUTH_CLIENT_SECRET) return null;
  const state = randomToken(32);
  const { verifier } = await createPkce();
  const createdAt = nowIso(nowMs);
  const expiresAt = nowIso(nowMs + OAUTH_TTL_SECONDS * 1000);
  await env.DB.prepare("DELETE FROM oauth_states WHERE expires_at <= ?").bind(createdAt).run();
  await env.DB.prepare(
    "INSERT INTO oauth_states (state, user_id, mode, code_verifier, redirect_uri, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  )
    .bind(state, userId, mode, verifier, redirectUri, expiresAt, createdAt)
    .run();
  return { state, verifier, redirectUri };
}

async function loadOAuthState(db: D1Database, state: string): Promise<OAuthStateRow | null> {
  if (!STATE_PATTERN.test(state)) return null;
  const row = await db.prepare("SELECT * FROM oauth_states WHERE state = ?").bind(state).first<OAuthStateRow>();
  if (!row) return null;
  if (Date.parse(row.expires_at) <= Date.now()) {
    await db.prepare("DELETE FROM oauth_states WHERE state = ?").bind(state).run();
    return null;
  }
  return row;
}

/** GET /login/start: begin a GitHub OAuth web flow (from the key page or a bot button). */
export async function handleLoginStart(env: Env, request: Request): Promise<Response> {
  const url = new URL(request.url);
  const state = url.searchParams.get("state");
  if (!state) {
    const existing = await loadSession(env.DB, request);
    const created = await createOAuthState(env, existing?.user.id ?? null, "web");
    if (!created) return redirect("/key?login=config");
    const challenge = await pkceChallenge(created.verifier);
    return new Response(null, {
      status: 302,
      headers: {
        Location: githubAuthorizeUrl(env.SKY_ROCKET_OAUTH_CLIENT_ID, created.redirectUri, created.state, challenge),
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
      },
    });
  }
  const row = await loadOAuthState(env.DB, state);
  if (!row || row.mode !== "web" || row.redirect_uri !== callbackUrl(env)) return redirect("/key?login=expired");
  const challenge = await pkceChallenge(row.code_verifier);
  return new Response(null, {
    status: 302,
    headers: {
      Location: githubAuthorizeUrl(env.SKY_ROCKET_OAUTH_CLIENT_ID, row.redirect_uri, state, challenge),
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    },
  });
}

/** GET /login/callback: exchange the code once, apply the GitHub role and open a web session. */
export async function handleLoginCallback(env: Env, request: Request): Promise<Response> {
  const url = new URL(request.url);
  const state = url.searchParams.get("state") ?? "";
  const code = url.searchParams.get("code") ?? "";
  const oauthError = url.searchParams.get("error");
  const row = await loadOAuthState(env.DB, state);
  if (!row) return redirect("/key?login=expired");
  await env.DB.prepare("DELETE FROM oauth_states WHERE state = ?").bind(state).run();
  if (row.mode !== "web") return redirect("/key?login=expired");
  if (row.redirect_uri !== callbackUrl(env) || !env.SKY_ROCKET_OAUTH_CLIENT_ID || !env.SKY_ROCKET_OAUTH_CLIENT_SECRET) {
    return redirect("/key?login=config");
  }
  if (oauthError || !code) return redirect("/key?login=cancelled");

  let loginName: string;
  try {
    const token = await exchangeCode({
      clientId: env.SKY_ROCKET_OAUTH_CLIENT_ID,
      clientSecret: env.SKY_ROCKET_OAUTH_CLIENT_SECRET,
      code,
      redirectUri: row.redirect_uri,
      codeVerifier: row.code_verifier,
    });
    loginName = await fetchGitHubUser(token);
  } catch (error) {
    console.error("login callback exchange failed:", errorText(error));
    return redirect("/key?login=failed");
  }

  let role: "owner" | "member" | null;
  try {
    const token = await installationToken({
      appId: env.SKY_ROCKET_APP_ID,
      installationId: env.SKY_ROCKET_APP_INSTALLATION_ID,
      privateKey: env.SKY_ROCKET_APP_PRIVATE_KEY,
    });
    role = await recheckRole(token, ORG, loginName);
  } catch (error) {
    console.error("login callback role lookup failed:", errorText(error));
    await audit(env.DB, row.user_id, "login", `github role lookup failed for ${loginName}`).catch(() => {});
    return redirect("/key?login=github_unavailable");
  }

  let target: UserRow | null = row.user_id !== null ? await getUserById(env.DB, row.user_id) : null;
  if (!target) {
    target = (await getUserByGithubLogin(env.DB, loginName)) ?? (await createGithubUser(env.DB, loginName, role ?? "guest"));
  }
  const linked = await linkGithubIdentity(env.DB, target.id, loginName, role ?? "guest");
  if (!linked.ok) {
    await audit(env.DB, target.id, "login", linked.error).catch(() => {});
    return redirect("/key?login=github_in_use");
  }
  await audit(env.DB, linked.user.id, "login", `github ${loginName} role ${linked.user.role}`).catch(() => {});
  const session = await createSession(env.DB, linked.user.id);
  return redirect("/key", sessionCookie(session.token));
}

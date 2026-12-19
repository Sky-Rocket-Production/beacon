/// <reference types="@cloudflare/workers-types" />

import type { Env } from "./env.ts";
import { createPkce, exchangeCode, fetchGitHubUser, githubAuthorizeUrl, pkceChallenge, recheckRole, ORG } from "./auth.ts";
import { audit } from "./audit.ts";
import { callbackUrl, publicOrigin } from "./config.ts";
import { randomToken } from "./crypto.ts";
import { nowIso } from "./db.ts";
import { installationToken } from "./github.ts";
import { errorText } from "./redact.ts";
import { createSession, loadSession, sessionCookie } from "./session.ts";
import { sendEphemeral } from "./ephemeral.ts";
import { getMe, type TelegramReplyMarkup } from "./telegram.ts";
import { createGithubUser, getUserByGithubLogin, getUserById, linkGithubIdentity, type UserRow } from "./users.ts";
import { githubPromptView, modelView, readyView } from "./views.ts";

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

/** Browser sign-in URL for a Telegram user; the callback sends the next-step message to the bot. */
export async function botLoginUrl(env: Env, userId: number): Promise<string | null> {
  const origin = publicOrigin(env);
  if (!origin) return null;
  const created = await createOAuthState(env, userId, "bot");
  if (!created) return null;
  return `${origin}/login/start?state=${encodeURIComponent(created.state)}`;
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

/** GET /login/start: begin a GitHub OAuth flow (from the key page or a bot button). */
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
  if (!row || row.redirect_uri !== callbackUrl(env) || !env.SKY_ROCKET_OAUTH_CLIENT_ID) {
    return redirect("/login/done?status=error");
  }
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

async function botNotify(
  env: Env,
  userId: number | null,
  text: string,
  replyMarkup?: TelegramReplyMarkup,
): Promise<void> {
  if (userId === null) return;
  const user = await getUserById(env.DB, userId);
  if (!user?.telegram_id) return;
  await sendEphemeral(env, user.telegram_id, user.id, text, replyMarkup).catch(() => {});
}

async function finishBotLogin(
  env: Env,
  request: Request,
  row: OAuthStateRow,
  code: string,
  oauthError: string | null,
): Promise<Response> {
  const done = (status: "ok" | "error") => redirect(`/login/done?status=${status}`);
  if (row.redirect_uri !== callbackUrl(env) || !env.SKY_ROCKET_OAUTH_CLIENT_ID || !env.SKY_ROCKET_OAUTH_CLIENT_SECRET) {
    await botNotify(env, row.user_id, "GitHub sign-in is not configured yet.");
    return done("error");
  }
  if (oauthError || !code) {
    await botNotify(env, row.user_id, "GitHub sign-in was cancelled. Send /start to try again.");
    return done("error");
  }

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
    console.error("bot login exchange failed:", errorText(error));
    await botNotify(env, row.user_id, "GitHub sign-in failed. Send /start to try again.");
    return done("error");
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
    console.error("bot login role lookup failed:", errorText(error));
    await audit(env.DB, row.user_id, "login", `github role lookup failed for ${loginName}`).catch(() => {});
    await botNotify(env, row.user_id, `Could not verify your role in ${ORG} right now. Send /start to try again.`);
    return done("error");
  }

  const target = row.user_id !== null ? await getUserById(env.DB, row.user_id) : null;
  if (!target) return done("error");
  const linked = await linkGithubIdentity(env.DB, target.id, loginName, role ?? "guest");
  if (!linked.ok) {
    await audit(env.DB, target.id, "login", linked.error).catch(() => {});
    await botNotify(env, target.id, linked.error);
    return done("error");
  }
  await audit(env.DB, linked.user.id, "login", `github ${loginName} role ${linked.user.role}`).catch(() => {});

  const user = linked.user;
  if (user.role === "guest") {
    const view = githubPromptView(user, await botLoginUrl(env, user.id), true);
    await botNotify(env, user.id, view.text, view.reply_markup);
  } else if (user.active_endpoint_id) {
    const view = await readyView(env, user);
    await botNotify(env, user.id, view.text, view.reply_markup);
  } else {
    const view = await modelView(env, user);
    await botNotify(env, user.id, view.text, view.reply_markup);
  }
  const existing = await loadSession(env.DB, request);
  if (existing && existing.user.id === user.id) return redirect("/login/done?status=ok");
  const session = await createSession(env.DB, user.id);
  return redirect("/login/done?status=ok", sessionCookie(session.token));
}

/** GET /login/callback: exchange the code once, apply the GitHub role, then open a web session or notify the bot. */
export async function handleLoginCallback(env: Env, request: Request): Promise<Response> {
  const url = new URL(request.url);
  const state = url.searchParams.get("state") ?? "";
  const code = url.searchParams.get("code") ?? "";
  const oauthError = url.searchParams.get("error");
  const row = await loadOAuthState(env.DB, state);
  if (!row) return redirect("/key?login=expired");
  await env.DB.prepare("DELETE FROM oauth_states WHERE state = ?").bind(state).run();
  if (row.mode === "bot") return finishBotLogin(env, request, row, code, oauthError);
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

const DONE_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline' https://telegram.org; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
};

async function botUsername(env: Env): Promise<string> {
  try {
    const me = await getMe(env.TELEGRAM_BOT_TOKEN);
    return /^[A-Za-z0-9_]{4,64}$/.test(me.username) ? me.username : "";
  } catch {
    return "";
  }
}

/** GET /login/done: close the browser tab or Mini App and return to the bot. */
export async function loginDonePage(env: Env, statusParam: string | null): Promise<Response> {
  const ok = statusParam === "ok";
  const username = await botUsername(env);
  const botUrl = username ? `https://t.me/${username}` : "";
  const title = ok ? "Signed in" : "Sign-in not completed";
  const message = ok ? "Returning to Telegram..." : "Sign-in did not complete. Returning to Telegram...";
  const link = botUrl ? `<p><a href="${botUrl}">Return to Telegram</a></p>` : "";
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${title}</title>
<style>
body { font-family: system-ui, sans-serif; margin: 0; padding: 2rem; color: #111; background: #fff; }
main { max-width: 28rem; margin: 10vh auto; text-align: center; }
a { color: #0969da; }
</style>
</head>
<body>
<main>
<h1>${title}</h1>
<p>${message}</p>
${link}
</main>
<script src="https://telegram.org/js/telegram-web-app.js"></script>
<script>
(function () {
  var botUrl = ${JSON.stringify(botUrl)};
  function leave() {
    try {
      if (window.Telegram && window.Telegram.WebApp && typeof window.Telegram.WebApp.close === "function") {
        window.Telegram.WebApp.ready();
        window.Telegram.WebApp.close();
      }
    } catch (error) {}
    try { window.close(); } catch (error) {}
    if (botUrl) setTimeout(function () { window.location.href = botUrl; }, 800);
  }
  leave();
})();
</script>
</body>
</html>`;
  return new Response(html, { headers: DONE_HEADERS });
}

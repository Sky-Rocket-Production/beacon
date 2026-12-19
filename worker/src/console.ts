/// <reference types="@cloudflare/workers-types" />

import type { Env } from "./env.ts";
import { audit } from "./audit.ts";
import { nowIso } from "./db.ts";
import { csrfMatches, clearSessionCookie, createSession, destroySession, loadSession, readCookie, SESSION_COOKIE, sessionCookie, sessionSummary, verifyInitData } from "./session.ts";
import { consumeKeyLink } from "./links.ts";
import {
  addEndpoint,
  deleteEndpoint,
  listEndpoints,
  setActiveEndpoint,
  updateEndpoint,
} from "./endpoints.ts";
import { errorText } from "./redact.ts";
import { refreshRole } from "./roles.ts";
import { ensureTelegramUser, getUserById, type UserRow } from "./users.ts";

interface SessionInfo {
  created_at: string;
  last_seen_at: string;
}

interface Caller {
  user: UserRow;
  csrf: string;
  setCookie?: string;
  sessionToken?: string;
  session: SessionInfo;
}

const NO_STORE = { "Cache-Control": "no-store" };

function json(data: unknown, status = 200, headers?: Record<string, string>): Response {
  return Response.json(data, { status, headers: { ...NO_STORE, ...headers } });
}

function cookieHeader(setCookie?: string): Record<string, string> {
  return setCookie ? { "Set-Cookie": setCookie } : {};
}

async function authenticate(env: Env, request: Request, allowInitData: boolean, nowMs = Date.now()): Promise<Caller | null> {
  const loaded = await loadSession(env.DB, request, nowMs);
  if (loaded) {
    await refreshRole(env, loaded.user);
    return {
      user: loaded.user,
      csrf: loaded.session.csrf,
      sessionToken: readCookie(request, SESSION_COOKIE) ?? undefined,
      session: {
        created_at: loaded.session.created_at,
        last_seen_at: loaded.session.last_seen_at ?? loaded.session.created_at,
      },
    };
  }
  if (!allowInitData) return null;
  const initData = request.headers.get("X-Telegram-Init-Data");
  if (!initData) return null;
  const tg = await verifyInitData(initData, env.TELEGRAM_BOT_TOKEN, Math.floor(nowMs / 1000));
  if (!tg) return null;
  const user = await ensureTelegramUser(env.DB, String(tg.id));
  await refreshRole(env, user);
  const session = await createSession(env.DB, user.id, nowMs);
  const createdAt = nowIso(nowMs);
  return {
    user,
    csrf: session.csrf,
    setCookie: sessionCookie(session.token),
    sessionToken: session.token,
    session: { created_at: createdAt, last_seen_at: createdAt },
  };
}

async function mePayload(
  env: Env,
  user: UserRow,
  csrf: string,
  session: SessionInfo,
  nowMs: number,
): Promise<Record<string, unknown>> {
  const fresh = (await getUserById(env.DB, user.id)) ?? user;
  const models = await listEndpoints(env.DB, fresh.id, fresh.active_endpoint_id);
  const sessions = await sessionSummary(env.DB, fresh.id, nowMs);
  return {
    ok: true,
    csrf,
    user: {
      github: fresh.github_login,
      role: fresh.role,
      active_endpoint_id: fresh.active_endpoint_id,
    },
    session,
    sessions: sessions.count,
    models,
  };
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  try {
    const body = (await request.json()) as unknown;
    return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function requireCsrf(request: Request, caller: Caller): Response | null {
  if (csrfMatches(request.headers.get("X-CSRF-Token"), caller.csrf)) return null;
  return json({ ok: false, error: "Invalid CSRF token. Reload the page." }, 403, cookieHeader(caller.setCookie));
}

function endpointId(pathname: string, suffix = ""): string | null {
  const match = pathname.match(new RegExp(`^/api/endpoints/([A-Za-z0-9_-]{8,64})${suffix}$`));
  return match ? match[1] : null;
}

async function apiRoute(request: Request, env: Env, url: URL, nowMs: number): Promise<Response | null> {
  const path = url.pathname;
  const method = request.method;

  if (path === "/api/me") {
    if (method !== "GET") return json({ ok: false, error: "method not allowed" }, 405);
    const caller = await authenticate(env, request, true, nowMs);
    if (!caller) return json({ ok: false, error: "Open the key page from the bot or sign in." }, 401);
    return json(await mePayload(env, caller.user, caller.csrf, caller.session, nowMs), 200, cookieHeader(caller.setCookie));
  }

  if (path === "/api/link") {
    if (method !== "POST") return json({ ok: false, error: "method not allowed" }, 405);
    const body = await readJson(request);
    const token = typeof body.token === "string" ? body.token : "";
    const user = await consumeKeyLink(env, token, nowMs);
    if (!user) return json({ ok: false, error: "This key link is invalid or expired. Ask the bot for a new one." }, 401);
    const existing = await loadSession(env.DB, request, nowMs);
    await refreshRole(env, user);
    await audit(env.DB, user.id, "link", "key page opened from bot").catch(() => {});
    if (existing && existing.user.id === user.id) {
      const sessionInfo = {
        created_at: existing.session.created_at,
        last_seen_at: existing.session.last_seen_at ?? existing.session.created_at,
      };
      return json(await mePayload(env, user, existing.session.csrf, sessionInfo, nowMs), 200);
    }
    const session = await createSession(env.DB, user.id, nowMs);
    const createdAt = nowIso(nowMs);
    return json(
      await mePayload(env, user, session.csrf, { created_at: createdAt, last_seen_at: createdAt }, nowMs),
      200,
      { "Set-Cookie": sessionCookie(session.token) },
    );
  }

  if (path === "/api/logout") {
    if (method !== "POST") return json({ ok: false, error: "method not allowed" }, 405);
    const caller = await authenticate(env, request, false, nowMs);
    if (!caller) return json({ ok: true }, 200, { "Set-Cookie": clearSessionCookie() });
    const badCsrf = requireCsrf(request, caller);
    if (badCsrf) return badCsrf;
    if (caller.sessionToken) await destroySession(env.DB, caller.sessionToken);
    await audit(env.DB, caller.user.id, "logout", "web session ended").catch(() => {});
    return json({ ok: true }, 200, { "Set-Cookie": clearSessionCookie() });
  }

  const isEndpointCreate = path === "/api/endpoints";
  const isEndpointItem = endpointId(path, "") !== null;
  const isEndpointActive = endpointId(path, "/active") !== null;
  if (!isEndpointCreate && !isEndpointItem && !isEndpointActive) {
    if (path.startsWith("/api/")) return json({ ok: false, error: "not found" }, 404);
    return null;
  }

  const allowed =
    (isEndpointCreate && method === "POST") ||
    (isEndpointItem && (method === "PATCH" || method === "DELETE")) ||
    (isEndpointActive && method === "POST");
  if (!allowed) return json({ ok: false, error: "method not allowed" }, 405);

  const caller = await authenticate(env, request, true, nowMs);
  if (!caller) return json({ ok: false, error: "Sign in from the bot or with GitHub first." }, 401);
  const badCsrf = requireCsrf(request, caller);
  if (badCsrf) return badCsrf;
  if (caller.user.role === "guest") {
    return json({ ok: false, error: "Only members of Sky-Rocket-Production can manage model endpoints." }, 403, cookieHeader(caller.setCookie));
  }
  const headers = cookieHeader(caller.setCookie);

  if (isEndpointCreate) {
    const result = await addEndpoint(env, caller.user, await readJson(request));
    if (result.error !== undefined) return json({ ok: false, error: result.error }, 400, headers);
    await audit(env.DB, caller.user.id, "endpoint add", result.endpoint?.label ?? "").catch(() => {});
    return json(await mePayload(env, caller.user, caller.csrf, caller.session, nowMs), 200, headers);
  }

  const id = isEndpointActive ? endpointId(path, "/active")! : endpointId(path)!;
  if (isEndpointActive) {
    const result = await setActiveEndpoint(env, caller.user, id);
    if (result.error !== undefined) return json({ ok: false, error: result.error }, result.notFound ? 404 : 400, headers);
    await audit(env.DB, caller.user.id, "endpoint active", id).catch(() => {});
    return json(await mePayload(env, caller.user, caller.csrf, caller.session, nowMs), 200, headers);
  }
  if (method === "DELETE") {
    const result = await deleteEndpoint(env, caller.user, id);
    if (result.error !== undefined) return json({ ok: false, error: result.error }, 404, headers);
    await audit(env.DB, caller.user.id, "endpoint delete", id).catch(() => {});
    return json(await mePayload(env, caller.user, caller.csrf, caller.session, nowMs), 200, headers);
  }
  const result = await updateEndpoint(env, caller.user, id, await readJson(request));
  if (result.error !== undefined) return json({ ok: false, error: result.error }, result.notFound ? 404 : 400, headers);
  await audit(env.DB, caller.user.id, "endpoint update", result.endpoint?.label ?? id).catch(() => {});
  return json(await mePayload(env, caller.user, caller.csrf, caller.session, nowMs), 200, headers);
}

export async function handleApi(request: Request, env: Env, url: URL, nowMs = Date.now()): Promise<Response | null> {
  try {
    return await apiRoute(request, env, url, nowMs);
  } catch (error) {
    console.error("key page API failed:", errorText(error));
    return json({ ok: false, error: "Something went wrong. Try again." }, 500);
  }
}

const PAGE_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self' 'unsafe-inline' https://telegram.org; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'",
};

/** The single minimal key page: sign in with GitHub or arrive from the bot, then manage your endpoints. */
export function keyPage(): Response {
  return new Response(KEY_PAGE_HTML, { headers: PAGE_HEADERS });
}

const KEY_PAGE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Beacon key page</title>
<style>
:root { color-scheme: light dark; }
* { box-sizing: border-box; }
body { margin: 0; padding: 20px 14px 40px; font: 15px/1.45 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  background: Canvas; color: CanvasText; }
main { max-width: 560px; margin: 0 auto; }
h1 { font-size: 20px; margin: 0 0 4px; }
h2 { font-size: 16px; margin: 24px 0 10px; }
p { margin: 6px 0; }
.muted { opacity: .68; font-size: 13px; }
.card { border: 1px solid color-mix(in srgb, CanvasText 18%, transparent); border-radius: 10px; padding: 12px; margin: 10px 0; }
.row { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; justify-content: space-between; }
.badge { font-size: 12px; padding: 1px 7px; border-radius: 999px; background: #1a7f37; color: #fff; }
button, .button { font: inherit; padding: 7px 11px; border-radius: 8px; border: 1px solid color-mix(in srgb, CanvasText 28%, transparent);
  background: ButtonFace; color: ButtonText; cursor: pointer; text-decoration: none; display: inline-block; }
button.primary { background: #0969da; border-color: #0969da; color: #fff; }
button.danger { color: #cf222e; }
label { display: block; font-size: 13px; margin: 10px 0 4px; }
input { width: 100%; font: inherit; padding: 8px 10px; border-radius: 8px; border: 1px solid color-mix(in srgb, CanvasText 28%, transparent);
  background: Field; color: FieldText; }
.actions { display: flex; gap: 6px; flex-wrap: wrap; }
.notice { padding: 9px 11px; border-radius: 8px; background: color-mix(in srgb, #0969da 12%, transparent); margin: 10px 0; }
.error { padding: 9px 11px; border-radius: 8px; background: color-mix(in srgb, #cf222e 14%, transparent); margin: 10px 0; }
a { color: #0969da; }
</style>
<script src="https://telegram.org/js/telegram-web-app.js"></script>
</head>
<body>
<main id="app"><p class="muted">Loading...</p></main>
<script>
(function () {
  var app = document.getElementById('app');
  var csrf = '';
  var state = null;
  var editing = null;
  var notice = '';
  var error = '';
  var query = new URLSearchParams(location.search);
  var loginCode = query.get('login');
  var loginMessages = {
    expired: 'The GitHub sign-in request expired. Try again.',
    cancelled: 'GitHub sign-in was cancelled.',
    config: 'GitHub sign-in is not configured yet.',
    failed: 'GitHub sign-in failed. Try again.',
    github_unavailable: 'Could not verify your GitHub role right now. Try again.',
    github_in_use: 'This GitHub account is already linked to another Telegram user.'
  };
  if (loginMessages[loginCode]) error = loginMessages[loginCode];

  function initData() {
    try {
      if (window.Telegram && window.Telegram.WebApp && window.Telegram.WebApp.initData) return window.Telegram.WebApp.initData;
    } catch (e) {}
    return new URLSearchParams(location.hash.slice(1)).get('tgWebAppData') || '';
  }

  async function api(path, method, body, extraHeaders) {
    var headers = extraHeaders || {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (csrf) headers['X-CSRF-Token'] = csrf;
    var res = await fetch(path, {
      method: method || 'GET',
      headers: headers,
      credentials: 'same-origin',
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    var data = {};
    try { data = await res.json(); } catch (e) {}
    if (!res.ok || data.ok === false) {
      var err = new Error(data.error || ('Request failed (' + res.status + ')'));
      err.status = res.status;
      throw err;
    }
    return data;
  }

  function make(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function clear() {
    while (app.firstChild) app.removeChild(app.firstChild);
  }

  function openLogin() {
    var url = location.origin + '/login/start';
    try {
      if (window.Telegram && window.Telegram.WebApp && window.Telegram.WebApp.openLink) {
        window.Telegram.WebApp.openLink(url);
        return;
      }
    } catch (e) {}
    location.href = url;
  }

  function loginButton(text) {
    var b = make('button', 'primary', text);
    b.type = 'button';
    b.addEventListener('click', openLogin);
    return b;
  }

  function render() {
    clear();
    var title = make('h1', '', 'Beacon key page');
    app.appendChild(title);
    if (error) app.appendChild(make('div', 'error', error));
    if (notice) app.appendChild(make('div', 'notice', notice));
    if (!state) {
      var signedOut = make('div', 'card');
      signedOut.appendChild(make('p', '', 'Open this page from the bot key button, or sign in with GitHub.'));
      signedOut.appendChild(loginButton('Sign in with GitHub'));
      app.appendChild(signedOut);
      return;
    }

    var user = state.user;
    var idLine = user.github ? ('@' + user.github + ' · ' + user.role) : 'No GitHub account linked yet';
    app.appendChild(make('p', 'muted', idLine));
    var sessionLine = 'Web sessions: ' + (state.sessions || 0);
    if (state.session && state.session.created_at) {
      sessionLine += ' · this session since ' + new Date(state.session.created_at).toLocaleString();
    }
    app.appendChild(make('p', 'muted', sessionLine));

    if (!user.github) {
      var box = make('div', 'card');
      box.appendChild(make('p', '', 'Sign in with GitHub to verify your role in Sky-Rocket-Production.'));
      box.appendChild(loginButton('Sign in with GitHub'));
      app.appendChild(box);
      return;
    }

    if (user.role === 'guest') {
      var guest = make('div', 'card');
      guest.appendChild(make('p', '', 'Your GitHub account is not a member of Sky-Rocket-Production yet.'));
      guest.appendChild(make('p', 'muted', 'Ask an owner to invite it, then sign in again.'));
      guest.appendChild(loginButton('Sign in with another GitHub account'));
      app.appendChild(guest);
      return;
    }

    if (!state.models.length) {
      app.appendChild(make('p', '', 'No model endpoint yet. Add the OpenAI-compatible endpoint you want the bot to use.'));
    }

    state.models.forEach(function (model) {
      var card = make('div', 'card');
      var head = make('div', 'row');
      var name = make('strong', '', model.label);
      head.appendChild(name);
      if (model.active) head.appendChild(make('span', 'badge', 'active'));
      card.appendChild(head);
      card.appendChild(make('p', 'muted', model.model));
      card.appendChild(make('p', 'muted', model.base_url));
      var actions = make('div', 'actions');
      if (!model.active) {
        var use = make('button', '', 'Use');
        use.type = 'button';
        use.addEventListener('click', async function () {
          error = ''; notice = '';
          try {
            state = await api('/api/endpoints/' + encodeURIComponent(model.id) + '/active', 'POST', {});
            notice = 'Active endpoint: ' + model.label + '.';
            render();
          } catch (e) { error = e.message; render(); }
        });
        actions.appendChild(use);
      }
      var edit = make('button', '', 'Edit');
      edit.type = 'button';
      edit.addEventListener('click', function () {
        editing = model;
        error = ''; notice = '';
        render();
      });
      actions.appendChild(edit);
      var del = make('button', 'danger', 'Delete');
      del.type = 'button';
      del.addEventListener('click', async function () {
        if (!confirm('Delete ' + model.label + '?')) return;
        error = ''; notice = '';
        try {
          state = await api('/api/endpoints/' + encodeURIComponent(model.id), 'DELETE');
          if (editing && editing.id === model.id) editing = null;
          notice = 'Deleted ' + model.label + '.';
          render();
        } catch (e) { error = e.message; render(); }
      });
      actions.appendChild(del);
      card.appendChild(actions);
      app.appendChild(card);
    });

    app.appendChild(make('h2', '', editing ? 'Edit endpoint' : 'Add endpoint'));
    var form = make('form', 'card');
    function field(name, labelText, type, value, placeholder) {
      var label = make('label', '', labelText);
      var input = document.createElement('input');
      input.name = name;
      input.type = type;
      if (value) input.value = value;
      if (placeholder) input.placeholder = placeholder;
      if (type === 'password') { input.autocomplete = 'off'; input.spellcheck = false; }
      if (name === 'base_url') { input.placeholder = 'https://api.example.com/v1'; }
      if (name === 'model') { input.placeholder = 'gpt-oss-20b'; }
      label.appendChild(input);
      form.appendChild(label);
      return input;
    }
    field('label', 'Label', 'text', editing ? editing.label : '', 'main');
    field('base_url', 'Base URL', 'text', editing ? editing.base_url : '');
    field('model', 'Model', 'text', editing ? editing.model : '');
    field('api_key', editing ? 'API key (leave blank to keep current)' : 'API key', 'password', '', 'sk-...');
    form.appendChild(make('p', 'muted', 'Keys are stored encrypted, never shown again and never sent through Telegram.'));
    var buttons = make('div', 'actions');
    var save = make('button', 'primary', editing ? 'Save changes' : 'Add endpoint');
    save.type = 'submit';
    buttons.appendChild(save);
    if (editing) {
      var cancel = make('button', '', 'Cancel');
      cancel.type = 'button';
      cancel.addEventListener('click', function () { editing = null; error = ''; render(); });
      buttons.appendChild(cancel);
    }
    form.appendChild(buttons);
    form.addEventListener('submit', async function (event) {
      event.preventDefault();
      error = ''; notice = '';
      var data = {
        label: form.elements.label.value,
        base_url: form.elements.base_url.value,
        model: form.elements.model.value
      };
      var key = form.elements.api_key.value;
      if (key || !editing) data.api_key = key;
      try {
        if (editing) {
          state = await api('/api/endpoints/' + encodeURIComponent(editing.id), 'PATCH', data);
          notice = 'Saved ' + editing.label + '.';
        } else {
          state = await api('/api/endpoints', 'POST', data);
          notice = 'Endpoint saved. Return to the bot and send a message.';
        }
        editing = null;
        render();
      } catch (e) { error = e.message; render(); }
    });
    app.appendChild(form);
  }

  async function load() {
    error = loginMessages[loginCode] || '';
    var hash = new URLSearchParams(location.hash.slice(1));
    var token = hash.get('token');
    try {
      var data;
      if (token) {
        data = await api('/api/link', 'POST', { token: token });
        history.replaceState(null, '', location.pathname);
      } else {
        var headers = {};
        var init = initData();
        if (init) headers['X-Telegram-Init-Data'] = init;
        data = await api('/api/me', 'GET', undefined, headers);
      }
      csrf = data.csrf;
      state = data;
      if (loginCode) history.replaceState(null, '', location.pathname);
      render();
    } catch (e) {
      state = null;
      error = e.status === 401 && !token ? '' : e.message;
      render();
    }
  }

  var syncing = false;
  async function syncSession() {
    if (syncing) return;
    syncing = true;
    try {
      var res = await fetch('/api/me', { credentials: 'same-origin' });
      if (res.status === 401) {
        if (state) {
          csrf = '';
          state = null;
          error = '';
          notice = 'Session ended. Open the key page from the bot to sign in again.';
          render();
        }
        return;
      }
      if (!res.ok) return;
      var data = await res.json();
      var changed = !state ||
        state.user.github !== data.user.github ||
        state.user.role !== data.user.role ||
        state.user.active_endpoint_id !== data.user.active_endpoint_id ||
        JSON.stringify(state.models) !== JSON.stringify(data.models);
      csrf = data.csrf;
      state = data;
      if (changed) {
        error = '';
        if (!notice || notice === 'Session ended. Open the key page from the bot to sign in again.') notice = '';
        render();
      }
    } catch (e) {
    } finally {
      syncing = false;
    }
  }
  setInterval(function () { if (!document.hidden) syncSession(); }, 15000);
  document.addEventListener('visibilitychange', function () { if (!document.hidden) syncSession(); });
  window.addEventListener('focus', syncSession);

  load();
})();
</script>
</body>
</html>`;

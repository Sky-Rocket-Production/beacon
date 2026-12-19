/// <reference types="@cloudflare/workers-types" />

import type { Env } from "./env.ts";
import { handleTelegramWebhook } from "./bot.ts";
import { handleApi, keyPage } from "./console.ts";
import { clearExpiredEphemeral } from "./ephemeral.ts";
import { clearExpiredHistory } from "./history.ts";
import { handleLoginCallback, handleLoginStart, loginDonePage } from "./login.ts";
import { rememberSecret } from "./redact.ts";

export default {
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(clearExpiredEphemeral(env));
    ctx.waitUntil(clearExpiredHistory(env.DB));
  },
  async fetch(request: Request, env: Env): Promise<Response> {
    for (const value of [
      env.TELEGRAM_BOT_TOKEN,
      env.TELEGRAM_WEBHOOK_SECRET,
      env.MODEL_KEY_ENCRYPTION_KEY,
      env.SKY_ROCKET_APP_PRIVATE_KEY,
      env.SKY_ROCKET_OAUTH_CLIENT_SECRET,
    ]) {
      rememberSecret(value);
    }
    const url = new URL(request.url);
    if (url.pathname === "/health") {
      return Response.json({ ok: true, service: "skyrocket-beacon" }, { headers: { "Cache-Control": "no-store" } });
    }
    if (url.pathname === "/" || url.pathname === "/key") {
      if (request.method !== "GET") return new Response("method not allowed", { status: 405 });
      if (url.pathname === "/") return new Response(null, { status: 302, headers: { Location: "/key" } });
      return keyPage();
    }
    if (url.pathname.startsWith("/api/")) {
      const response = await handleApi(request, env, url);
      return response ?? new Response("not found", { status: 404 });
    }
    if (url.pathname === "/login/start") {
      if (request.method !== "GET") return new Response("method not allowed", { status: 405 });
      return handleLoginStart(env, request);
    }
    if (url.pathname === "/login/callback") {
      if (request.method !== "GET") return new Response("method not allowed", { status: 405 });
      return handleLoginCallback(env, request);
    }
    if (url.pathname === "/login/done") {
      if (request.method !== "GET") return new Response("method not allowed", { status: 405 });
      return loginDonePage(env, url.searchParams.get("status"));
    }
    if (url.pathname === "/telegram") {
      return handleTelegramWebhook(env, request);
    }
    return new Response("not found", { status: 404 });
  },
};

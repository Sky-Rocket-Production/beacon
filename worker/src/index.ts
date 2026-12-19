/// <reference types="@cloudflare/workers-types" />

import type { Env } from "./env.ts";
import { rememberSecret } from "./redact.ts";

export default {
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
    return new Response("not found", { status: 404 });
  },
};

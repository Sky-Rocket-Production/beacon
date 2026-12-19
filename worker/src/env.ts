/// <reference types="@cloudflare/workers-types" />

/** Bindings, variables and Worker secrets configured in wrangler.toml and Cloudflare. */
export interface Env {
  DB: D1Database;
  TELEGRAM_BOT_TOKEN: string;
  TELEGRAM_WEBHOOK_SECRET: string;
  MODEL_KEY_ENCRYPTION_KEY: string;
  SKY_ROCKET_APP_ID: string;
  SKY_ROCKET_APP_INSTALLATION_ID: string;
  SKY_ROCKET_APP_PRIVATE_KEY: string;
  SKY_ROCKET_OAUTH_CLIENT_ID: string;
  SKY_ROCKET_OAUTH_CLIENT_SECRET: string;
  PUBLIC_URL: string;
}

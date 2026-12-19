import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const migrationsDir = fileURLToPath(new URL("../migrations", import.meta.url));
export const MIGRATION_SQL = readdirSync(migrationsDir)
  .filter((file) => file.endsWith(".sql"))
  .sort()
  .map((file) => readFileSync(`${migrationsDir}/${file}`, "utf8"))
  .join("\n");

function normalize(value: unknown): unknown {
  if (value === undefined) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  return value;
}

/** A small D1-shaped adapter over node:sqlite so worker SQL is tested against real SQLite. */
export function freshDb(): D1Database {
  const raw = new DatabaseSync(":memory:");
  raw.exec(MIGRATION_SQL);
  const statement = (sql: string, bound: unknown[] = []) => ({
    bind(...values: unknown[]) {
      return statement(sql, values.map(normalize));
    },
    async first<T = unknown>(column?: string): Promise<T | null> {
      const row = raw.prepare(sql).get(...(bound as never[])) as Record<string, unknown> | undefined;
      if (!row) return null;
      if (column !== undefined) return (row[column] ?? null) as T | null;
      return row as T;
    },
    async all<T = unknown>() {
      const results = raw.prepare(sql).all(...(bound as never[])) as T[];
      return {
        results,
        success: true,
        meta: { duration: 0, changes: 0, last_row_id: 0, served_by: "test", size_after: 0, rows_read: 0, rows_written: 0, changed_db: false },
      };
    },
    async run() {
      const info = raw.prepare(sql).run(...(bound as never[]));
      return {
        success: true,
        results: [],
        meta: {
          duration: 0,
          changes: Number(info.changes),
          last_row_id: Number(info.lastInsertRowid),
          served_by: "test",
          size_after: 0,
          rows_read: 0,
          rows_written: 0,
          changed_db: Number(info.changes) > 0,
        },
      };
    },
    async raw<T = unknown>() {
      const rows = raw.prepare(sql).all(...(bound as never[])) as Array<Record<string, unknown>>;
      return rows.map((row) => Object.values(row)) as T[];
    },
  });
  return {
    prepare: (sql: string) => statement(sql),
    async exec(sql: string) {
      raw.exec(sql);
      return { count: 1, duration: 0 };
    },
    async batch(statements: object[]) {
      const results: unknown[] = [];
      for (const item of statements as { run: () => Promise<unknown> }[]) results.push(await item.run());
      return results;
    },
    async dump() {
      return new ArrayBuffer(0);
    },
  } as unknown as D1Database;
}

import type { Env } from "../src/env.ts";
import { generateKeyPairSync } from "node:crypto";

const TEST_PRIVATE_KEY = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs8", format: "pem" })
  .toString();

export function testEnv(db: D1Database, overrides: Partial<Env> = {}): Env {
  return {
    DB: db,
    TELEGRAM_BOT_TOKEN: "123456:test-token",
    TELEGRAM_WEBHOOK_SECRET: "webhook-secret",
    MODEL_KEY_ENCRYPTION_KEY: "model-key-secret-for-tests",
    SKY_ROCKET_APP_ID: "6092741",
    SKY_ROCKET_APP_INSTALLATION_ID: "189909404",
    SKY_ROCKET_APP_PRIVATE_KEY: TEST_PRIVATE_KEY,
    SKY_ROCKET_OAUTH_CLIENT_ID: "Iv23testclient",
    SKY_ROCKET_OAUTH_CLIENT_SECRET: "client-secret-value",
    PUBLIC_URL: "https://worker.test",
    ...overrides,
  };
}

/** Build Telegram WebApp initData exactly as Telegram does. */
export async function signInitData(fields: Record<string, string>, botToken = "123456:test-token"): Promise<string> {
  const encoder = new TextEncoder();
  const sign = async (keyBytes: Uint8Array, data: string): Promise<Uint8Array> => {
    const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    return new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(data)));
  };
  const check = Object.entries(fields)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");
  const secret = await sign(encoder.encode("WebAppData"), botToken);
  const hash = Array.from(await sign(secret, check))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return new URLSearchParams({ ...fields, hash }).toString();
}

export function stubFetch(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("https://api.github.com") && !new Headers(init?.headers).has("User-Agent")) {
      return new Response("Request forbidden by administrative rules.", { status: 403 });
    }
    return handler(url, init);
  }) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

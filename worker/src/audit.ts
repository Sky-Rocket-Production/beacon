/// <reference types="@cloudflare/workers-types" />

import { nowIso } from "./db.ts";

/** Record one security-relevant action; never pass an API key or token as action or outcome. */
export async function audit(db: D1Database, userId: number | null, action: string, outcome: string): Promise<void> {
  await db
    .prepare("INSERT INTO audit (ts, user_id, action, outcome) VALUES (?, ?, ?, ?)")
    .bind(nowIso(), userId, action.slice(0, 120), outcome.slice(0, 500))
    .run();
}

export async function listAudit(db: D1Database, userId: number, limit = 20): Promise<Array<{ ts: string; action: string; outcome: string }>> {
  const result = await db
    .prepare("SELECT ts, action, outcome FROM audit WHERE user_id = ? ORDER BY id DESC LIMIT ?")
    .bind(userId, limit)
    .all<{ ts: string; action: string; outcome: string }>();
  return result.results;
}

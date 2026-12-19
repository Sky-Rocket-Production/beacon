/// <reference types="@cloudflare/workers-types" />

import { nowIso } from "./db.ts";

export const HISTORY_MAX_MESSAGES = 50;
export const HISTORY_CONTEXT_MESSAGES = 10;
export const HISTORY_RETENTION_DAYS = 30;
export const HISTORY_MAX_CONTENT = 4_000;
const HISTORY_RETENTION_MS = HISTORY_RETENTION_DAYS * 24 * 60 * 60_000;

export type ChatRole = "user" | "assistant";

export interface ChatTurn {
  role: ChatRole;
  content: string;
}

export interface ChatMessageRow extends ChatTurn {
  id: number;
  user_id: number;
  created_at: string;
}

function capContent(text: string): string {
  return text.slice(0, HISTORY_MAX_CONTENT);
}

/** Save one successful exchange, then keep only the latest messages and the retention window. */
export async function recordChat(
  db: D1Database,
  userId: number,
  userText: string,
  assistantText: string,
  nowMs = Date.now(),
): Promise<void> {
  const ts = nowIso(nowMs);
  await db
    .prepare("INSERT INTO chat_messages (user_id, role, content, created_at) VALUES (?, 'user', ?, ?)")
    .bind(userId, capContent(userText), ts)
    .run();
  await db
    .prepare("INSERT INTO chat_messages (user_id, role, content, created_at) VALUES (?, 'assistant', ?, ?)")
    .bind(userId, capContent(assistantText), ts)
    .run();
  await db
    .prepare(
      "DELETE FROM chat_messages WHERE user_id = ? AND id NOT IN " +
        "(SELECT id FROM chat_messages WHERE user_id = ? ORDER BY id DESC LIMIT ?)",
    )
    .bind(userId, userId, HISTORY_MAX_MESSAGES)
    .run();
  await db
    .prepare("DELETE FROM chat_messages WHERE user_id = ? AND created_at <= ?")
    .bind(userId, nowIso(nowMs - HISTORY_RETENTION_MS))
    .run();
}

/** Latest turns in chronological order, for short-term model memory. */
export async function recentHistory(
  db: D1Database,
  userId: number,
  limit = HISTORY_CONTEXT_MESSAGES,
): Promise<ChatTurn[]> {
  const result = await db
    .prepare("SELECT role, content FROM chat_messages WHERE user_id = ? ORDER BY id DESC LIMIT ?")
    .bind(userId, limit)
    .all<ChatTurn>();
  return result.results.reverse();
}

export async function listHistory(
  db: D1Database,
  userId: number,
  limit = HISTORY_CONTEXT_MESSAGES,
): Promise<ChatMessageRow[]> {
  const result = await db
    .prepare("SELECT id, user_id, role, content, created_at FROM chat_messages WHERE user_id = ? ORDER BY id DESC LIMIT ?")
    .bind(userId, limit)
    .all<ChatMessageRow>();
  return result.results.reverse();
}

export async function clearHistory(db: D1Database, userId: number): Promise<number> {
  const result = await db.prepare("DELETE FROM chat_messages WHERE user_id = ?").bind(userId).run();
  return Number(result.meta.changes ?? 0);
}

export async function clearExpiredHistory(db: D1Database, nowMs = Date.now()): Promise<number> {
  const result = await db
    .prepare("DELETE FROM chat_messages WHERE created_at <= ?")
    .bind(nowIso(nowMs - HISTORY_RETENTION_MS))
    .run();
  return Number(result.meta.changes ?? 0);
}

/// <reference types="@cloudflare/workers-types" />

import type { Env } from "./env.ts";
import { nowIso } from "./db.ts";
import { deleteMessage, send, type SentMessage, type TelegramReplyMarkup } from "./telegram.ts";

export const EPHEMERAL_TTL_MS = 5 * 60_000;
export const EPHEMERAL_BATCH = 100;

/** Send a short-lived bot UI message and remember its Telegram message id for cleanup. */
export async function sendEphemeral(
  env: Env,
  chatId: string,
  userId: number | null,
  text: string,
  replyMarkup?: TelegramReplyMarkup,
): Promise<SentMessage> {
  const message = await send(env.TELEGRAM_BOT_TOKEN, chatId, text, replyMarkup);
  const now = Date.now();
  await env.DB.prepare(
    "INSERT INTO ephemeral_messages (chat_id, message_id, user_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?)",
  )
    .bind(chatId, message.message_id, userId, nowIso(now + EPHEMERAL_TTL_MS), nowIso(now))
    .run();
  return message;
}

async function deleteQuietly(token: string, chatId: string, messageId: number): Promise<void> {
  try {
    await deleteMessage(token, chatId, messageId);
  } catch {
    // Already gone, older than 48 hours or a transient Telegram error: forget it either way.
  }
}

/** Delete this chat's pending bot UI bubbles right away; extraMessageId is the clicked callback message. */
export async function clearChatEphemeral(env: Env, chatId: string, extraMessageId?: number): Promise<void> {
  const rows = await env.DB.prepare("SELECT message_id FROM ephemeral_messages WHERE chat_id = ?")
    .bind(chatId)
    .all<{ message_id: number }>();
  const ids = new Set(rows.results.map((row) => row.message_id));
  if (extraMessageId !== undefined) ids.add(extraMessageId);
  for (const messageId of ids) await deleteQuietly(env.TELEGRAM_BOT_TOKEN, chatId, messageId);
  await env.DB.prepare("DELETE FROM ephemeral_messages WHERE chat_id = ?").bind(chatId).run();
}

/** Cron cleanup: delete due bot UI bubbles in small batches and drop their rows. */
export async function clearExpiredEphemeral(env: Env, nowMs = Date.now()): Promise<number> {
  const rows = await env.DB.prepare(
    "SELECT chat_id, message_id FROM ephemeral_messages WHERE expires_at <= ? ORDER BY expires_at LIMIT ?",
  )
    .bind(nowIso(nowMs), EPHEMERAL_BATCH)
    .all<{ chat_id: string; message_id: number }>();
  for (const row of rows.results) {
    await deleteQuietly(env.TELEGRAM_BOT_TOKEN, row.chat_id, row.message_id);
    await env.DB.prepare("DELETE FROM ephemeral_messages WHERE chat_id = ? AND message_id = ?")
      .bind(row.chat_id, row.message_id)
      .run();
  }
  return rows.results.length;
}

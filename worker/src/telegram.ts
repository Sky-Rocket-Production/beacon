/// <reference types="@cloudflare/workers-types" />

const API = "https://api.telegram.org";
const MAX_TEXT = 3800;

export interface TelegramMessage {
  message_id?: number;
  chat?: { id?: number | string; type?: string };
  from?: { id?: number | string; username?: string; first_name?: string };
  text?: string;
}

export interface TelegramCallbackQuery {
  id: string;
  from?: { id?: number | string; username?: string; first_name?: string };
  message?: TelegramMessage;
  data?: string;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
}

export interface SentMessage {
  message_id: number;
}

export interface InlineKeyboardButton {
  text: string;
  callback_data?: string;
  url?: string;
}

export interface TelegramReplyMarkup {
  inline_keyboard: InlineKeyboardButton[][];
}

async function call<T>(token: string, method: string, params: Record<string, unknown>): Promise<T> {
  const response = await fetch(`${API}/bot${token}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
  });
  const body = (await response.json()) as { ok?: boolean; result?: T; description?: string };
  if (body.ok !== true) throw new Error(`telegram ${method} failed: ${body.description ?? response.status}`);
  return body.result as T;
}

export function clamp(text: string): string {
  return text.length <= MAX_TEXT ? text : `${text.slice(0, MAX_TEXT - 20)}\n...(truncated)`;
}

export async function send(
  token: string,
  chatId: string,
  text: string,
  replyMarkup?: TelegramReplyMarkup,
): Promise<SentMessage> {
  return call<SentMessage>(token, "sendMessage", {
    chat_id: chatId,
    text: clamp(text),
    disable_web_page_preview: true,
    ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
  });
}

export async function deleteMessage(token: string, chatId: string, messageId: number): Promise<void> {
  await call<boolean>(token, "deleteMessage", { chat_id: chatId, message_id: messageId });
}

export async function editMessageText(
  token: string,
  chatId: string,
  messageId: number,
  text: string,
  replyMarkup?: TelegramReplyMarkup,
): Promise<void> {
  await call<unknown>(token, "editMessageText", {
    chat_id: chatId,
    message_id: messageId,
    text: clamp(text),
    disable_web_page_preview: true,
    ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
  });
}

export async function answerCallbackQuery(token: string, callbackQueryId: string, text?: string): Promise<void> {
  await call<boolean>(token, "answerCallbackQuery", {
    callback_query_id: callbackQueryId,
    ...(text ? { text } : {}),
  });
}

export async function sendChatAction(token: string, chatId: string, action = "typing"): Promise<void> {
  await call<boolean>(token, "sendChatAction", { chat_id: chatId, action });
}

export async function getMe(token: string): Promise<{ username: string }> {
  return call<{ username: string }>(token, "getMe", {});
}

/// <reference types="@cloudflare/workers-types" />

import type { Env } from "./env.ts";
import { audit } from "./audit.ts";
import { buildOrgContext } from "./context.ts";
import { safeEqual } from "./crypto.ts";
import { nowIso } from "./db.ts";
import { getActiveEndpoint } from "./endpoints.ts";
import { clearChatEphemeral, sendEphemeral } from "./ephemeral.ts";
import { client, orgRepos, type OrgRepo } from "./github.ts";
import { createKeyLink } from "./links.ts";
import { botLoginUrl } from "./login.ts";
import { complete } from "./models.ts";
import { errorText } from "./redact.ts";
import { githubCreds, refreshRole, verifyRole } from "./roles.ts";
import {
  answerCallbackQuery,
  send,
  sendChatAction,
  type TelegramCallbackQuery,
  type TelegramMessage,
  type TelegramReplyMarkup,
  type TelegramUpdate,
} from "./telegram.ts";
import { ensureTelegramUser, getUserById, nextOnboardingState, updateUser, type OnboardingState, type UserRow } from "./users.ts";
import { ORG_NAME, githubPromptView, modelView, readyView, startView } from "./views.ts";

export const DAILY_LIMIT = 500;

function commandWord(text: string): string {
  return (text.trim().split(/\s+/, 1)[0] ?? "").split("@")[0].toLowerCase();
}

function chatErrorText(error: unknown): string {
  const name = error && typeof error === "object" && "name" in error ? String((error as { name?: unknown }).name) : "";
  const message = error instanceof Error ? error.message : "";
  if (message === "model endpoint is not allowed") return "This model endpoint is not allowed.";
  if (message === "model endpoint returned invalid JSON" || message === "model response too large") {
    return "The model endpoint returned an unusable response. Check the key page.";
  }
  const status = message.match(/^model endpoint returned (\d{3})$/);
  if (status) return `The model endpoint failed (HTTP ${status[1]}). Check the key page.`;
  if (name === "AbortError" || /aborted|timed? ?out/i.test(message)) return "The model endpoint timed out. Try again.";
  return "The model endpoint could not answer. Check the key page.";
}

async function setStage(env: Env, user: UserRow, stage: OnboardingState): Promise<UserRow> {
  if (user.onboarding_state === stage) return user;
  await updateUser(env.DB, user.id, { onboarding_state: stage });
  return { ...user, onboarding_state: stage };
}

/** Keep the stored onboarding step aligned with the current role and active endpoint. */
async function syncStage(env: Env, user: UserRow): Promise<UserRow> {
  if (!user.github_login) return setStage(env, user, "start");
  return setStage(env, user, nextOnboardingState(user));
}

async function reply(env: Env, chatId: string, userId: number, view: { text: string; reply_markup?: TelegramReplyMarkup }): Promise<void> {
  await sendEphemeral(env, chatId, userId, view.text, view.reply_markup);
}

async function sendEntry(env: Env, user: UserRow, chatId: string): Promise<void> {
  if (!user.github_login) {
    await reply(env, chatId, user.id, startView());
    return;
  }
  if (user.role === "guest") {
    await reply(env, chatId, user.id, githubPromptView(user, await botLoginUrl(env, user.id), true));
    return;
  }
  if (!user.active_endpoint_id) {
    await reply(env, chatId, user.id, await modelView(env, user));
    return;
  }
  await reply(env, chatId, user.id, await readyView(env, user));
}

export async function handleMessage(env: Env, message: TelegramMessage): Promise<void> {
  const text = typeof message.text === "string" ? message.text : "";
  const chatId = message.chat?.id;
  if (!text.trim() || chatId === undefined) return;
  if (message.chat?.type && message.chat.type !== "private") return;
  const senderId = String(message.from?.id ?? chatId);
  const chat = String(chatId);
  await clearChatEphemeral(env, chat).catch(() => {});

  let user = await ensureTelegramUser(env.DB, senderId);
  await refreshRole(env, user);
  user = await syncStage(env, user);

  if (commandWord(text) === "/start") {
    await sendEntry(env, user, chat);
    return;
  }

  if (!user.github_login || user.role === "guest" || !user.active_endpoint_id) {
    await sendEntry(env, user, chat);
    return;
  }

  const endpoint = await getActiveEndpoint(env, user);
  if (!endpoint) {
    user = await setStage(env, user, "model");
    await reply(env, chat, user.id, await modelView(env, user));
    return;
  }

  const today = nowIso().slice(0, 10);
  const used = user.usage_date === today ? user.usage_count : 0;
  if (used >= DAILY_LIMIT) {
    await sendEphemeral(env, chat, user.id, `Daily limit of ${DAILY_LIMIT} messages reached. Try again tomorrow.`);
    return;
  }

  await sendChatAction(env.TELEGRAM_BOT_TOKEN, chat, "typing").catch(() => {});
  const system = await buildOrgContext(env, user);
  let answer: string;
  try {
    answer = await complete(
      { base_url: endpoint.base_url, model: endpoint.model, api_key: endpoint.api_key },
      text,
      { system },
    );
  } catch (error) {
    console.error("chat relay failed:", errorText(error));
    await audit(env.DB, user.id, "chat error", errorText(error)).catch(() => {});
    await sendEphemeral(env, chat, user.id, chatErrorText(error));
    return;
  }
  await updateUser(env.DB, user.id, { usage_date: today, usage_count: used + 1 });
  await send(env.TELEGRAM_BOT_TOKEN, chat, answer);
}

export function formatOrgRepos(repos: OrgRepo[]): string {
  if (!repos.length) return `${ORG_NAME} repositories: none.`;
  const lines = repos.map((repo) => {
    const flags = [repo.archived ? "archived" : "", repo.private ? "private" : ""].filter(Boolean).join(", ");
    const description = repo.description ? ` — ${repo.description.replace(/\s+/g, " ").trim().slice(0, 80)}` : "";
    return `• ${repo.name}${flags ? ` (${flags})` : ""}${description}`;
  });
  return `${ORG_NAME} repositories (${repos.length}):\n${lines.join("\n")}`;
}

async function handleOrg(env: Env, user: UserRow, chatId: string): Promise<void> {
  const role = await verifyRole(env, user);
  if (role === null) {
    await sendEphemeral(env, chatId, user.id, "Could not verify your role right now. Try again.");
    return;
  }
  if (role === "guest") {
    await sendEphemeral(env, chatId, user.id, `Only ${ORG_NAME} members can view the organization overview.`);
    return;
  }
  try {
    const repos = await orgRepos(client(githubCreds(env)), ORG_NAME);
    await sendEphemeral(env, chatId, user.id, formatOrgRepos(repos));
  } catch (error) {
    console.error("org overview failed:", errorText(error));
    await sendEphemeral(env, chatId, user.id, "Could not load the organization overview right now.");
  }
}

export async function handleCallback(env: Env, query: TelegramCallbackQuery): Promise<void> {
  const chatType = query.message?.chat?.type;
  if (chatType && chatType !== "private") return;
  const sender = query.from?.id ?? query.message?.chat?.id;
  if (sender === undefined) return;
  const chatId = String(query.message?.chat?.id ?? sender);
  const data = query.data ?? "";
  const clickedMessageId = typeof query.message?.message_id === "number" ? query.message.message_id : undefined;
  await clearChatEphemeral(env, chatId, clickedMessageId).catch(() => {});

  let user = await ensureTelegramUser(env.DB, String(sender));
  await refreshRole(env, user);
  user = await syncStage(env, user);

  if (data === "start") {
    user = await setStage(env, user, "github");
    const url = await botLoginUrl(env, user.id);
    await reply(env, chatId, user.id, githubPromptView(user, url, false));
    return;
  }

  if (data === "check") {
    const fresh = (await getUserById(env.DB, user.id)) ?? user;
    user = await syncStage(env, fresh);
    await sendEntry(env, user, chatId);
    return;
  }

  if (data === "key") {
    if (!user.github_login || user.role === "guest") {
      await sendEntry(env, user, chatId);
      return;
    }
    const url = await createKeyLink(env, user.id);
    if (!url) {
      await sendEphemeral(env, chatId, user.id, "The key page is not configured yet.");
      return;
    }
    await sendEphemeral(env, chatId, user.id, "Open the key page to manage your model endpoint:", {
      inline_keyboard: [[{ text: "Open key page", url }]],
    });
    return;
  }

  if (data === "org") {
    await handleOrg(env, user, chatId);
    return;
  }
}

export async function processUpdate(env: Env, update: TelegramUpdate): Promise<void> {
  if (update.callback_query) {
    await answerCallbackQuery(env.TELEGRAM_BOT_TOKEN, update.callback_query.id).catch(() => {});
    await handleCallback(env, update.callback_query);
    return;
  }
  if (update.message) await handleMessage(env, update.message);
}

/** POST /telegram: verify Telegram's webhook secret and process one private-chat update. */
export async function handleTelegramWebhook(env: Env, request: Request): Promise<Response> {
  if (request.method !== "POST") return new Response("method not allowed", { status: 405 });
  const provided = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
  if (!env.TELEGRAM_WEBHOOK_SECRET || provided === null || !safeEqual(provided, env.TELEGRAM_WEBHOOK_SECRET)) {
    return Response.json({ ok: false }, { status: 401 });
  }
  let update: TelegramUpdate;
  try {
    update = (await request.json()) as TelegramUpdate;
  } catch {
    return Response.json({ ok: false }, { status: 400 });
  }
  try {
    await processUpdate(env, update);
  } catch (error) {
    console.error("telegram update failed:", errorText(error));
  }
  return Response.json({ ok: true });
}

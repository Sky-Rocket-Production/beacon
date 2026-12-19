/// <reference types="@cloudflare/workers-types" />

import type { Env } from "./env.ts";
import { audit, listAudit } from "./audit.ts";
import { buildOrgContext } from "./context.ts";
import { safeEqual } from "./crypto.ts";
import { nowIso } from "./db.ts";
import { getActiveEndpoint } from "./endpoints.ts";
import { clearChatEphemeral, clearOtherEphemeral, editEphemeral, sendEphemeral } from "./ephemeral.ts";
import { client, orgRepos, type OrgRepo } from "./github.ts";
import { clearHistory, listHistory, recentHistory, recordChat } from "./history.ts";
import { createKeyLink } from "./links.ts";
import { botLoginUrl } from "./login.ts";
import { complete } from "./models.ts";
import { errorText } from "./redact.ts";
import { githubCreds, refreshRole, verifyRole } from "./roles.ts";
import { revokeUserSessions, sessionSummary } from "./session.ts";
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
import { BACK_MARKUP, ORG_NAME, accountView, activityView, githubPromptView, historyView, logoutConfirmView, modelView, readyView, startView } from "./views.ts";
import {
  parseWalletAdd,
  parseWalletRemove,
  requestWalletChange,
  WALLET_PENDING_TTL_MS,
} from "./wallet.ts";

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

async function clearPending(env: Env, user: UserRow): Promise<void> {
  if (user.pending_action === null && user.pending_expires_at === null) return;
  await updateUser(env.DB, user.id, { pending_action: null, pending_expires_at: null });
  user.pending_action = null;
  user.pending_expires_at = null;
}

/** Fresh GitHub role check for owner-only wallet actions; a lookup failure fails closed. */
async function verifyOwner(env: Env, user: UserRow, chatId: string, panelId?: number): Promise<boolean> {
  const role = await verifyRole(env, user);
  if (role === null) {
    await showEphemeral(env, chatId, user.id, "Could not verify your role right now. Try again.", BACK_MARKUP, panelId);
    return false;
  }
  if (role !== "owner") {
    const stage = nextOnboardingState({ ...user, role });
    if (stage !== user.onboarding_state) {
      await updateUser(env.DB, user.id, { onboarding_state: stage }).catch(() => {});
      user.onboarding_state = stage;
    }
    await showEphemeral(env, chatId, user.id, "Only an organization owner can request wallet changes.", BACK_MARKUP, panelId);
    return false;
  }
  return true;
}

async function handlePendingWallet(env: Env, user: UserRow, chatId: string, text: string): Promise<boolean> {
  const action = user.pending_action;
  if (action !== "wallet_add" && action !== "wallet_remove") return false;
  const expires = user.pending_expires_at ? Date.parse(user.pending_expires_at) : NaN;
  if (!Number.isFinite(expires) || expires <= Date.now()) {
    await clearPending(env, user);
    return false;
  }
  if (!(await verifyOwner(env, user, chatId))) {
    await clearPending(env, user);
    return true;
  }
  const parsed = action === "wallet_add" ? parseWalletAdd(text) : parseWalletRemove(text);
  if ("error" in parsed) {
    await sendEphemeral(env, chatId, user.id, parsed.error, BACK_MARKUP);
    return true;
  }
  try {
    await requestWalletChange(env, parsed.change);
  } catch (error) {
    console.error("wallet request failed:", errorText(error));
    await audit(env.DB, user.id, `wallet ${parsed.change.action}`, `failed: ${errorText(error)}`).catch(() => {});
    await clearPending(env, user);
    await sendEphemeral(env, chatId, user.id, "Could not start the wallet pull request right now. Try again later.", BACK_MARKUP);
    return true;
  }
  const change = parsed.change;
  await audit(env.DB, user.id, `wallet ${change.action}`, `${change.chain} requested`).catch(() => {});
  await clearPending(env, user);
  const what = change.action === "add" ? `adding the ${change.chain} address` : `removing the ${change.chain} address`;
  await sendEphemeral(
    env,
    chatId,
    user.id,
    `Requested ${what}.\nThe vault workflow will open a pull request; merging it is the approval.`,
    BACK_MARKUP,
  );
  return true;
}

async function showEphemeral(
  env: Env,
  chatId: string,
  userId: number,
  text: string,
  replyMarkup?: TelegramReplyMarkup,
  panelId?: number,
): Promise<void> {
  if (panelId !== undefined) await editEphemeral(env, chatId, userId, panelId, text, replyMarkup);
  else await sendEphemeral(env, chatId, userId, text, replyMarkup);
}

/** Edit the live panel in place for callbacks, or send a new ephemeral bubble for messages. */
async function reply(
  env: Env,
  chatId: string,
  userId: number,
  view: { text: string; reply_markup?: TelegramReplyMarkup },
  panelId?: number,
): Promise<void> {
  await showEphemeral(env, chatId, userId, view.text, view.reply_markup, panelId);
}

async function sendEntry(env: Env, user: UserRow, chatId: string, panelId?: number): Promise<void> {
  if (!user.github_login) {
    await reply(env, chatId, user.id, startView(), panelId);
    return;
  }
  if (user.role === "guest") {
    await reply(env, chatId, user.id, githubPromptView(user, await botLoginUrl(env, user.id), true), panelId);
    return;
  }
  if (!user.active_endpoint_id) {
    await reply(env, chatId, user.id, await modelView(env, user), panelId);
    return;
  }
  await reply(env, chatId, user.id, await readyView(env, user), panelId);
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
    await clearPending(env, user);
    await sendEntry(env, user, chat);
    return;
  }

  if (user.pending_action !== null) {
    const consumed = await handlePendingWallet(env, user, chat, text);
    if (consumed) return;
    if (user.pending_action !== null) await clearPending(env, user);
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
    await sendEphemeral(env, chat, user.id, `Daily limit of ${DAILY_LIMIT} messages reached. Try again tomorrow.`, BACK_MARKUP);
    return;
  }

  await sendChatAction(env.TELEGRAM_BOT_TOKEN, chat, "typing").catch(() => {});
  const system = await buildOrgContext(env, user);
  const history = await recentHistory(env.DB, user.id);
  let answer: string;
  try {
    answer = await complete(
      { base_url: endpoint.base_url, model: endpoint.model, api_key: endpoint.api_key },
      text,
      { system, history },
    );
  } catch (error) {
    console.error("chat relay failed:", errorText(error));
    await audit(env.DB, user.id, "chat error", errorText(error)).catch(() => {});
    await sendEphemeral(env, chat, user.id, chatErrorText(error), BACK_MARKUP);
    return;
  }
  await updateUser(env.DB, user.id, { usage_date: today, usage_count: used + 1 });
  await send(env.TELEGRAM_BOT_TOKEN, chat, answer);
  await recordChat(env.DB, user.id, text, answer).catch((error) => console.error("history save failed:", errorText(error)));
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

async function handleOrg(env: Env, user: UserRow, chatId: string, panelId?: number): Promise<void> {
  const role = await verifyRole(env, user);
  if (role === null) {
    await showEphemeral(env, chatId, user.id, "Could not verify your role right now. Try again.", BACK_MARKUP, panelId);
    return;
  }
  if (role === "guest") {
    await showEphemeral(env, chatId, user.id, `Only ${ORG_NAME} members can view the organization overview.`, BACK_MARKUP, panelId);
    return;
  }
  try {
    const repos = await orgRepos(client(githubCreds(env)), ORG_NAME);
    await showEphemeral(env, chatId, user.id, formatOrgRepos(repos), BACK_MARKUP, panelId);
  } catch (error) {
    console.error("org overview failed:", errorText(error));
    await showEphemeral(env, chatId, user.id, "Could not load the organization overview right now.", BACK_MARKUP, panelId);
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
  const panelId = clickedMessageId;
  if (panelId !== undefined) await clearOtherEphemeral(env, chatId, panelId).catch(() => {});
  else await clearChatEphemeral(env, chatId).catch(() => {});

  let user = await ensureTelegramUser(env.DB, String(sender));
  await refreshRole(env, user);
  user = await syncStage(env, user);

  if (data === "start") {
    user = await setStage(env, user, "github");
    const url = await botLoginUrl(env, user.id);
    await reply(env, chatId, user.id, githubPromptView(user, url, false), panelId);
    return;
  }

  if (data === "check") {
    const fresh = (await getUserById(env.DB, user.id)) ?? user;
    user = await syncStage(env, fresh);
    await sendEntry(env, user, chatId, panelId);
    return;
  }

  if (data === "wallets") {
    if (!(await verifyOwner(env, user, chatId, panelId))) return;
    await clearPending(env, user);
    await showEphemeral(
      env,
      chatId,
      user.id,
      "Wallet changes open a pull request in vault for review.\nOnly public receiving addresses; never send a private key or seed phrase.",
      {
        inline_keyboard: [
          [
            { text: "Add address", callback_data: "wallet_add" },
            { text: "Remove address", callback_data: "wallet_remove" },
          ],
          [{ text: "Back", callback_data: "back" }],
        ],
      },
      panelId,
    );
    return;
  }

  if (data === "wallet_add" || data === "wallet_remove") {
    if (!(await verifyOwner(env, user, chatId, panelId))) return;
    const pending = nowIso(Date.now() + WALLET_PENDING_TTL_MS);
    await updateUser(env.DB, user.id, { pending_action: data, pending_expires_at: pending });
    user.pending_action = data;
    user.pending_expires_at = pending;
    await showEphemeral(
      env,
      chatId,
      user.id,
      data === "wallet_add"
        ? "Send the chain and public address separated by a space, for example:\nevm 0x..."
        : "Send the chain to remove, for example:\nsolana",
      BACK_MARKUP,
      panelId,
    );
    return;
  }

  if (data === "back" || data === "cancel") {
    await clearPending(env, user);
    await sendEntry(env, user, chatId, panelId);
    return;
  }

  if (data === "key") {
    if (!user.github_login || user.role === "guest") {
      await sendEntry(env, user, chatId, panelId);
      return;
    }
    const url = await createKeyLink(env, user.id);
    if (!url) {
      await showEphemeral(env, chatId, user.id, "The key page is not configured yet.", BACK_MARKUP, panelId);
      return;
    }
    await showEphemeral(
      env,
      chatId,
      user.id,
      "Open the key page to manage your model endpoint:",
      {
        inline_keyboard: [
          [{ text: "Open key page", url }],
          [{ text: "Back", callback_data: "back" }],
        ],
      },
      panelId,
    );
    return;
  }

  if (data === "org") {
    await handleOrg(env, user, chatId, panelId);
    return;
  }

  if (data === "account") {
    const sessions = await sessionSummary(env.DB, user.id);
    await reply(env, chatId, user.id, accountView(user, sessions), panelId);
    return;
  }

  if (data === "activity") {
    const rows = await listAudit(env.DB, user.id, 10);
    await reply(env, chatId, user.id, activityView(rows), panelId);
    return;
  }

  if (data === "logout") {
    if (!user.github_login) {
      await sendEntry(env, user, chatId, panelId);
      return;
    }
    await reply(env, chatId, user.id, logoutConfirmView(), panelId);
    return;
  }

  if (data === "logout_yes") {
    const revoked = await revokeUserSessions(env.DB, user.id);
    await env.DB.prepare("DELETE FROM links WHERE user_id = ?").bind(user.id).run();
    await env.DB.prepare("DELETE FROM oauth_states WHERE user_id = ?").bind(user.id).run();
    await updateUser(env.DB, user.id, {
      github_login: null,
      role: "guest",
      role_checked_at: null,
      onboarding_state: "start",
      pending_action: null,
      pending_expires_at: null,
    });
    await audit(env.DB, user.id, "logout", `bot logout; ${revoked} web session(s) revoked`).catch(() => {});
    await reply(env, chatId, user.id, startView(), panelId);
    return;
  }

  if (data === "history") {
    const messages = await listHistory(env.DB, user.id);
    await reply(env, chatId, user.id, historyView(messages), panelId);
    return;
  }

  if (data === "history_clear") {
    const deleted = await clearHistory(env.DB, user.id);
    await audit(env.DB, user.id, "history clear", `${deleted} message(s) deleted`).catch(() => {});
    await showEphemeral(env, chatId, user.id, "Chat history cleared.", BACK_MARKUP, panelId);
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

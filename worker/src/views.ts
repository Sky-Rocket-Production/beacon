/// <reference types="@cloudflare/workers-types" />

/** Small message builders shared by the bot and the bot-mode OAuth callback. */

import type { Env } from "./env.ts";
import { createKeyLink } from "./links.ts";
import type { InlineKeyboardButton, TelegramReplyMarkup } from "./telegram.ts";
import type { UserRow } from "./users.ts";

export const ORG_NAME = "Sky-Rocket-Production";

async function keyButton(env: Env, user: UserRow, text = "Open key page"): Promise<InlineKeyboardButton | null> {
  const url = await createKeyLink(env, user.id);
  return url ? { text, url } : null;
}

export async function quickActions(env: Env, user: UserRow): Promise<TelegramReplyMarkup | undefined> {
  const rows: InlineKeyboardButton[][] = [];
  const key = await keyButton(env, user);
  if (key) rows.push([key]);
  const actions: InlineKeyboardButton[] = [];
  if (user.role === "owner") actions.push({ text: "Wallets", callback_data: "wallets" });
  actions.push({ text: "Organization", callback_data: "org" });
  rows.push(actions);
  return { inline_keyboard: rows };
}

export async function readyView(env: Env, user: UserRow): Promise<{ text: string; reply_markup?: TelegramReplyMarkup }> {
  return {
    text:
      `You are ready, @${user.github_login ?? "member"} (${user.role}).\n` +
      "Send a message here and it will go to your active model endpoint.",
    reply_markup: await quickActions(env, user),
  };
}

export async function modelView(env: Env, user: UserRow): Promise<{ text: string; reply_markup?: TelegramReplyMarkup }> {
  const rows: InlineKeyboardButton[][] = [];
  const key = await keyButton(env, user);
  if (key) rows.push([key]);
  rows.push([{ text: "Check again", callback_data: "check" }]);
  return {
    text:
      `Signed in as @${user.github_login ?? "member"} · role: ${user.role}.\n` +
      "Next: add a model endpoint on the key page. Your API key is entered there only, never in Telegram.",
    reply_markup: { inline_keyboard: rows },
  };
}

export function githubPromptView(
  user: Pick<UserRow, "github_login" | "role">,
  loginUrl: string | null,
  guest = false,
): { text: string; reply_markup?: TelegramReplyMarkup } {
  const text = guest
    ? `@${user.github_login ?? "unknown"} is not a member of ${ORG_NAME}.\n` +
      "Ask an org owner to invite your GitHub account, then sign in again."
    : `Connect your GitHub account to verify your role in ${ORG_NAME}.`;
  const rows: InlineKeyboardButton[][] = [];
  if (loginUrl) rows.push([{ text: guest ? "Sign in with another GitHub account" : "Sign in with GitHub", url: loginUrl }]);
  return {
    text: loginUrl ? text : `${text}\nGitHub sign-in is not configured yet.`,
    ...(rows.length ? { reply_markup: { inline_keyboard: rows } } : {}),
  };
}

export function startView(): { text: string; reply_markup: TelegramReplyMarkup } {
  return {
    text:
      "Welcome to Sky Rocket Beacon.\n" +
      "I can open the key page where you enter your own model endpoint, check your role, or show the organization overview.",
    reply_markup: { inline_keyboard: [[{ text: "Start", callback_data: "start" }]] },
  };
}

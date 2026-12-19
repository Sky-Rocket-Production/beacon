/// <reference types="@cloudflare/workers-types" />

/** Small message builders shared by the bot and the bot-mode OAuth callback. */

import type { Env } from "./env.ts";
import type { ChatMessageRow } from "./history.ts";
import { createKeyLink } from "./links.ts";
import type { SessionSummary } from "./session.ts";
import type { InlineKeyboardButton, TelegramReplyMarkup } from "./telegram.ts";
import type { UserRow } from "./users.ts";

export const ORG_NAME = "Sky-Rocket-Production";

function shortTime(iso: string): string {
  return `${iso.slice(0, 16).replace("T", " ")} UTC`;
}

async function keyButton(env: Env, user: UserRow, text = "Open key page"): Promise<InlineKeyboardButton | null> {
  const url = await createKeyLink(env, user.id);
  return url ? { text, url } : null;
}

export const BACK_MARKUP: TelegramReplyMarkup = {
  inline_keyboard: [[{ text: "Back", callback_data: "back" }]],
};

export async function quickActions(env: Env, user: UserRow): Promise<TelegramReplyMarkup | undefined> {
  const rows: InlineKeyboardButton[][] = [];
  const key = await keyButton(env, user);
  if (key) rows.push([key]);
  const actions: InlineKeyboardButton[] = [];
  if (user.role === "owner") actions.push({ text: "Wallets", callback_data: "wallets" });
  actions.push({ text: "Organization", callback_data: "org" });
  rows.push(actions);
  rows.push([
    { text: "History", callback_data: "history" },
    { text: "Account", callback_data: "account" },
  ]);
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
  rows.push([{ text: "Account", callback_data: "account" }]);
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
  rows.push([{ text: "Account", callback_data: "account" }]);
  return {
    text: loginUrl ? text : `${text}\nGitHub sign-in is not configured yet.`,
    reply_markup: { inline_keyboard: rows },
  };
}

export function accountView(
  user: UserRow,
  sessions: SessionSummary,
): { text: string; reply_markup: TelegramReplyMarkup } {
  const lines = [
    "Account",
    user.github_login ? `GitHub: @${user.github_login} (${user.role})` : "GitHub: not linked",
    sessions.count
      ? `Web sessions: ${sessions.count} active${sessions.lastSeenAt ? ` · latest ${shortTime(sessions.lastSeenAt)}` : ""}`
      : "Web sessions: none",
  ];
  const rows: InlineKeyboardButton[][] = [[{ text: "Activity", callback_data: "activity" }]];
  if (user.github_login) rows.push([{ text: "Logout", callback_data: "logout" }]);
  rows.push([{ text: "Back", callback_data: "back" }]);
  return { text: lines.join("\n"), reply_markup: { inline_keyboard: rows } };
}

export function logoutConfirmView(): { text: string; reply_markup: TelegramReplyMarkup } {
  return {
    text:
      "Log out of Beacon?\n" +
      "This unlinks GitHub, ends all web sessions and returns you to the start. " +
      "Saved model endpoints and chat history are kept.",
    reply_markup: {
      inline_keyboard: [
        [{ text: "Log out", callback_data: "logout_yes" }],
        [{ text: "Back", callback_data: "account" }],
      ],
    },
  };
}

export function historyView(messages: ChatMessageRow[]): { text: string; reply_markup: TelegramReplyMarkup } {
  const lines = messages.map((message) => {
    const who = message.role === "user" ? "You" : "Assistant";
    const content = message.content.replace(/\s+/g, " ").trim().slice(0, 300);
    return `${who}: ${content}`;
  });
  const text = lines.length ? `Recent history (${messages.length})\n\n${lines.join("\n\n")}` : "No chat history yet.";
  const rows: InlineKeyboardButton[][] = [];
  if (messages.length) rows.push([{ text: "Clear history", callback_data: "history_clear" }]);
  rows.push([{ text: "Back", callback_data: "back" }]);
  return { text, reply_markup: { inline_keyboard: rows } };
}

export function activityView(
  rows: Array<{ ts: string; action: string; outcome: string }>,
): { text: string; reply_markup: TelegramReplyMarkup } {
  const lines = rows.map((row) => `${shortTime(row.ts)} · ${row.action}: ${row.outcome.slice(0, 160)}`);
  return {
    text: lines.length ? `Recent activity\n\n${lines.join("\n")}` : "No activity yet.",
    reply_markup: { inline_keyboard: [[{ text: "Back to account", callback_data: "account" }]] },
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

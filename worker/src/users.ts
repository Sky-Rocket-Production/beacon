/// <reference types="@cloudflare/workers-types" />

import { nowIso } from "./db.ts";

export type Role = "owner" | "member" | "guest";
export type OnboardingState = "start" | "github" | "model" | "ready";

export interface UserRow {
  id: number;
  telegram_id: string | null;
  github_login: string | null;
  role: Role;
  role_checked_at: string | null;
  onboarding_state: OnboardingState;
  active_endpoint_id: string | null;
  pending_action: string | null;
  pending_expires_at: string | null;
  usage_date: string | null;
  usage_count: number;
  created_at: string;
  updated_at: string;
}

export type UserPatch = Partial<
  Pick<
    UserRow,
    | "telegram_id"
    | "github_login"
    | "role"
    | "role_checked_at"
    | "onboarding_state"
    | "active_endpoint_id"
    | "pending_action"
    | "pending_expires_at"
    | "usage_date"
    | "usage_count"
  >
>;

const PATCH_COLUMNS = new Set<keyof UserPatch>([
  "telegram_id",
  "github_login",
  "role",
  "role_checked_at",
  "onboarding_state",
  "active_endpoint_id",
  "pending_action",
  "pending_expires_at",
  "usage_date",
  "usage_count",
]);

export async function getUserById(db: D1Database, id: number): Promise<UserRow | null> {
  return db.prepare("SELECT * FROM users WHERE id = ?").bind(id).first<UserRow>();
}

export async function getUserByTelegramId(db: D1Database, telegramId: string): Promise<UserRow | null> {
  return db.prepare("SELECT * FROM users WHERE telegram_id = ?").bind(telegramId).first<UserRow>();
}

export async function getUserByGithubLogin(db: D1Database, login: string): Promise<UserRow | null> {
  return db.prepare("SELECT * FROM users WHERE github_login = ? COLLATE NOCASE").bind(login).first<UserRow>();
}

export async function ensureTelegramUser(db: D1Database, telegramId: string): Promise<UserRow> {
  const existing = await getUserByTelegramId(db, telegramId);
  if (existing) return existing;
  const ts = nowIso();
  await db
    .prepare(
      "INSERT OR IGNORE INTO users (telegram_id, role, onboarding_state, created_at, updated_at) VALUES (?, 'guest', 'start', ?, ?)",
    )
    .bind(telegramId, ts, ts)
    .run();
  const created = await getUserByTelegramId(db, telegramId);
  if (!created) throw new Error("user: could not create Telegram user");
  return created;
}

export async function createGithubUser(db: D1Database, login: string, role: Role): Promise<UserRow> {
  const ts = nowIso();
  await db
    .prepare(
      "INSERT INTO users (github_login, role, role_checked_at, onboarding_state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(login, role, ts, role === "guest" ? "github" : "model", ts, ts)
    .run();
  const created = await getUserByGithubLogin(db, login);
  if (!created) throw new Error("user: could not create GitHub user");
  return created;
}

export async function updateUser(db: D1Database, id: number, patch: UserPatch): Promise<void> {
  const keys = (Object.keys(patch) as Array<keyof UserPatch>).filter((key) => PATCH_COLUMNS.has(key));
  if (!keys.length) return;
  const assignments = keys.map((key) => `${key} = ?`);
  const values = keys.map((key) => patch[key] ?? null);
  assignments.push("updated_at = ?");
  values.push(nowIso());
  await db
    .prepare(`UPDATE users SET ${assignments.join(", ")} WHERE id = ?`)
    .bind(...values, id)
    .run();
}

/** Recompute the stored onboarding step from identity and active endpoint. */
export function nextOnboardingState(user: Pick<UserRow, "github_login" | "role" | "active_endpoint_id">): OnboardingState {
  if (!user.github_login || user.role === "guest") return "github";
  return user.active_endpoint_id ? "ready" : "model";
}

export async function finishOnboardingIfReady(db: D1Database, userId: number): Promise<void> {
  const user = await getUserById(db, userId);
  if (!user) return;
  if (user.github_login && user.role !== "guest" && user.active_endpoint_id) {
    await updateUser(db, userId, { onboarding_state: "ready" });
  }
}

export async function deleteUser(db: D1Database, id: number): Promise<void> {
  await db.prepare("DELETE FROM model_endpoints WHERE user_id = ?").bind(id).run();
  await db.prepare("DELETE FROM sessions WHERE user_id = ?").bind(id).run();
  await db.prepare("DELETE FROM links WHERE user_id = ?").bind(id).run();
  await db.prepare("DELETE FROM oauth_states WHERE user_id = ?").bind(id).run();
  await db.prepare("DELETE FROM users WHERE id = ?").bind(id).run();
}

export type LinkResult = { ok: true; user: UserRow } | { ok: false; error: string };

/** Bind a GitHub login and role to one user, merging an orphan web-only account when it is safe. */
export async function linkGithubIdentity(db: D1Database, userId: number, login: string, role: Role): Promise<LinkResult> {
  let target = await getUserById(db, userId);
  if (!target) return { ok: false, error: "User not found." };
  const existing = await getUserByGithubLogin(db, login);
  let active = target.active_endpoint_id;
  if (existing && existing.id !== target.id) {
    if (existing.telegram_id !== null) {
      return { ok: false, error: "This GitHub account is already linked to another Telegram user." };
    }
    await db.prepare("UPDATE model_endpoints SET user_id = ? WHERE user_id = ?").bind(target.id, existing.id).run();
    if (!active) active = existing.active_endpoint_id;
    await db.prepare("DELETE FROM sessions WHERE user_id = ?").bind(existing.id).run();
    await db.prepare("DELETE FROM links WHERE user_id = ?").bind(existing.id).run();
    await db.prepare("DELETE FROM oauth_states WHERE user_id = ?").bind(existing.id).run();
    await db.prepare("DELETE FROM users WHERE id = ?").bind(existing.id).run();
    target = { ...target, active_endpoint_id: active };
  }
  const ts = nowIso();
  const onboarding_state = nextOnboardingState({ ...target, github_login: login, role, active_endpoint_id: active });
  await updateUser(db, userId, {
    github_login: login,
    role,
    role_checked_at: ts,
    active_endpoint_id: active,
    onboarding_state,
  });
  const user = await getUserById(db, userId);
  return user ? { ok: true, user } : { ok: false, error: "User not found." };
}

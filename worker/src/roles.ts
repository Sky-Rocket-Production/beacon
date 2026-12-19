/// <reference types="@cloudflare/workers-types" />

import type { Env } from "./env.ts";
import { recheckRole, ORG } from "./auth.ts";
import { installationToken } from "./github.ts";
import { updateUser, type Role, type UserRow } from "./users.ts";

export const ROLE_RECHECK_MS = 24 * 60 * 60_000;

export function roleStale(user: Pick<UserRow, "role_checked_at">, nowMs = Date.now()): boolean {
  if (!user.role_checked_at) return true;
  const checked = Date.parse(user.role_checked_at);
  return Number.isNaN(checked) || nowMs - checked >= ROLE_RECHECK_MS;
}

function creds(env: Env) {
  return {
    appId: env.SKY_ROCKET_APP_ID,
    installationId: env.SKY_ROCKET_APP_INSTALLATION_ID,
    privateKey: env.SKY_ROCKET_APP_PRIVATE_KEY,
  };
}

/** Re-check a signed-in role once a day (or now with force); a failed lookup keeps the previous role. */
export async function refreshRole(env: Env, user: UserRow, force = false): Promise<boolean> {
  if (!user.github_login) return false;
  if (!force && !roleStale(user)) return false;
  try {
    const token = await installationToken(creds(env));
    const role = await recheckRole(token, ORG, user.github_login);
    user.role = role ?? "guest";
    user.role_checked_at = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
    await updateUser(env.DB, user.id, { role: user.role, role_checked_at: user.role_checked_at });
    return true;
  } catch {
    return false;
  }
}

/** Fresh GitHub role for sensitive writes; null means GitHub could not confirm, so writes fail closed. */
export async function verifyRole(env: Env, user: UserRow): Promise<Role | null> {
  if (!user.github_login) return null;
  try {
    const token = await installationToken(creds(env));
    const found = await recheckRole(token, ORG, user.github_login);
    const role: Role = found ?? "guest";
    user.role = role;
    user.role_checked_at = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
    await updateUser(env.DB, user.id, { role, role_checked_at: user.role_checked_at });
    return role;
  } catch {
    return null;
  }
}

export function githubCreds(env: Env) {
  return creds(env);
}

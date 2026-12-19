/// <reference types="@cloudflare/workers-types" />

import type { Env } from "./env.ts";
import { decrypt, encrypt, randomToken } from "./crypto.ts";
import { nowIso } from "./db.ts";
import { publicUrlError } from "./url.ts";
import { nextOnboardingState, updateUser, type UserRow } from "./users.ts";

export const MAX_ENDPOINTS = 10;
export const UNKNOWN_ENDPOINT = "Unknown model endpoint.";

export interface EndpointRow {
  id: string;
  user_id: number;
  label: string;
  base_url: string;
  model: string;
  key_ciphertext: string;
  created_at: string;
  updated_at: string;
}

export interface PublicEndpoint {
  id: string;
  label: string;
  base_url: string;
  model: string;
  active: boolean;
}

export interface EndpointFields {
  label: string;
  base_url: string;
  model: string;
  api_key: string | null;
}

export type EndpointValidation = { fields: EndpointFields; error?: undefined } | { fields?: undefined; error: string };

export function validateEndpointFields(input: Record<string, unknown>, requireKey: boolean): EndpointValidation {
  const rawLabel = typeof input.label === "string" ? input.label.trim() : "";
  const label = rawLabel || (typeof input.model === "string" ? input.model.trim() : "");
  const model = typeof input.model === "string" ? input.model.trim() : "";
  const apiKey = typeof input.api_key === "string" ? input.api_key.trim() : "";
  const rawBase = typeof input.base_url === "string" ? input.base_url.trim() : "";
  if (!label || label.length > 48 || /[\u0000-\u001f\u007f]/.test(label)) {
    return { error: "Label must be 1-48 characters without line breaks." };
  }
  if (!model || model.length > 128 || /\s/.test(model)) return { error: "Model must be 1-128 characters without spaces." };
  if (requireKey && !apiKey) return { error: "API key is required." };
  if (apiKey && (apiKey.length > 512 || /\s/.test(apiKey))) {
    return { error: "API key must be 1-512 characters without spaces." };
  }
  if (!rawBase || rawBase.length > 500) return { error: "Base URL is required (max 500 characters)." };
  let url: URL;
  try {
    url = new URL(rawBase);
  } catch {
    return { error: "Base URL is not valid." };
  }
  if (url.search || url.hash) return { error: "Base URL must not contain a query or fragment." };
  const unsafe = publicUrlError(url.toString());
  if (unsafe) return { error: unsafe };
  return {
    fields: {
      label,
      base_url: `${url.origin}${url.pathname.replace(/\/+$/, "")}`,
      model,
      api_key: apiKey || null,
    },
  };
}

export async function listEndpoints(db: D1Database, userId: number, activeId: string | null): Promise<PublicEndpoint[]> {
  const result = await db
    .prepare("SELECT id, label, base_url, model FROM model_endpoints WHERE user_id = ? ORDER BY created_at, id")
    .bind(userId)
    .all<{ id: string; label: string; base_url: string; model: string }>();
  return result.results.map((row) => ({ ...row, active: row.id === activeId }));
}

export async function getEndpointRow(db: D1Database, userId: number, id: string): Promise<EndpointRow | null> {
  return db.prepare("SELECT * FROM model_endpoints WHERE id = ? AND user_id = ?").bind(id, userId).first<EndpointRow>();
}

export async function getActiveEndpoint(env: Env, user: UserRow): Promise<(EndpointRow & { api_key: string }) | null> {
  if (!user.active_endpoint_id) return null;
  const row = await getEndpointRow(env.DB, user.id, user.active_endpoint_id);
  if (!row) return null;
  return { ...row, api_key: await decrypt(env.MODEL_KEY_ENCRYPTION_KEY, row.key_ciphertext) };
}

type MutationResult = { endpoint?: EndpointRow; error?: string; notFound?: boolean };

export async function addEndpoint(env: Env, user: UserRow, input: Record<string, unknown>): Promise<MutationResult> {
  const checked = validateEndpointFields(input, true);
  if (checked.error !== undefined) return { error: checked.error };
  const count = await env.DB.prepare("SELECT COUNT(*) AS count FROM model_endpoints WHERE user_id = ?")
    .bind(user.id)
    .first<{ count: number }>();
  if ((count?.count ?? 0) >= MAX_ENDPOINTS) return { error: `At most ${MAX_ENDPOINTS} model endpoints are allowed.` };
  const fields = checked.fields;
  const ts = nowIso();
  const id = randomToken(12);
  await env.DB.prepare(
    "INSERT INTO model_endpoints (id, user_id, label, base_url, model, key_ciphertext, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  )
    .bind(id, user.id, fields.label, fields.base_url, fields.model, await encrypt(env.MODEL_KEY_ENCRYPTION_KEY, fields.api_key!), ts, ts)
    .run();
  if (!user.active_endpoint_id) {
    const onboarding_state = nextOnboardingState({ ...user, active_endpoint_id: id });
    await updateUser(env.DB, user.id, { active_endpoint_id: id, onboarding_state });
  }
  const row = await getEndpointRow(env.DB, user.id, id);
  return row ? { endpoint: row } : { error: "Could not save the model endpoint." };
}

export async function updateEndpoint(
  env: Env,
  user: UserRow,
  id: string,
  input: Record<string, unknown>,
): Promise<MutationResult> {
  const existing = await getEndpointRow(env.DB, user.id, id);
  if (!existing) return { error: UNKNOWN_ENDPOINT, notFound: true };
  const checked = validateEndpointFields(input, false);
  if (checked.error !== undefined) return { error: checked.error };
  const fields = checked.fields;
  let ciphertext = existing.key_ciphertext;
  if (fields.api_key) ciphertext = await encrypt(env.MODEL_KEY_ENCRYPTION_KEY, fields.api_key);
  await env.DB.prepare(
    "UPDATE model_endpoints SET label = ?, base_url = ?, model = ?, key_ciphertext = ?, updated_at = ? WHERE id = ? AND user_id = ?",
  )
    .bind(fields.label, fields.base_url, fields.model, ciphertext, nowIso(), id, user.id)
    .run();
  const row = await getEndpointRow(env.DB, user.id, id);
  return row ? { endpoint: row } : { error: UNKNOWN_ENDPOINT, notFound: true };
}

export async function deleteEndpoint(env: Env, user: UserRow, id: string): Promise<{ active: string | null; error?: string }> {
  const existing = await getEndpointRow(env.DB, user.id, id);
  if (!existing) return { active: null, error: UNKNOWN_ENDPOINT };
  await env.DB.prepare("DELETE FROM model_endpoints WHERE id = ? AND user_id = ?").bind(id, user.id).run();
  let active = user.active_endpoint_id;
  if (active === id) {
    const next = await env.DB.prepare("SELECT id FROM model_endpoints WHERE user_id = ? ORDER BY created_at, id LIMIT 1")
      .bind(user.id)
      .first<{ id: string }>();
    active = next?.id ?? null;
    const onboarding_state = nextOnboardingState({ ...user, active_endpoint_id: active });
    await updateUser(env.DB, user.id, { active_endpoint_id: active, onboarding_state });
  }
  return { active };
}

export async function setActiveEndpoint(env: Env, user: UserRow, id: string): Promise<{ error?: string; notFound?: boolean }> {
  const existing = await getEndpointRow(env.DB, user.id, id);
  if (!existing) return { error: UNKNOWN_ENDPOINT, notFound: true };
  const onboarding_state = nextOnboardingState({ ...user, active_endpoint_id: id });
  await updateUser(env.DB, user.id, { active_endpoint_id: id, onboarding_state });
  return {};
}

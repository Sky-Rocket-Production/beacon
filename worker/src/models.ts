/// <reference types="@cloudflare/workers-types" />

import { publicUrlError } from "./url.ts";

export const MAX_RESPONSE_BYTES = 200_000;
const DEFAULT_TIMEOUT_MS = 45_000;

export interface ChatEndpoint {
  base_url: string;
  model: string;
  api_key: string;
}

export interface ModelTurn {
  role: "user" | "assistant";
  content: string;
}

const SYSTEM_PROMPT =
  "You are the private assistant for Sky-Rocket Production (https://github.com/Sky-Rocket-Production). " +
  "Answer the user's message briefly and helpfully. If you do not know something, say so instead of inventing it.";

async function readTextCapped(response: Response, maxBytes: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error("model response too large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(joined);
}

/** Call the caller's own OpenAI-compatible endpoint; there is no fallback provider or shared key. */
export async function complete(
  endpoint: ChatEndpoint,
  text: string,
  options: { maxTokens?: number; timeoutMs?: number; system?: string; history?: ModelTurn[] } = {},
): Promise<string> {
  const base = endpoint.base_url.replace(/\/+$/, "");
  const unsafe = publicUrlError(base);
  if (unsafe) throw new Error("model endpoint is not allowed");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  try {
    const response = await fetch(`${base}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${endpoint.api_key}` },
      body: JSON.stringify({
        model: endpoint.model,
        messages: [
          { role: "system", content: options.system ?? SYSTEM_PROMPT },
          ...(options.history ?? []).map((turn) => ({ role: turn.role, content: turn.content })),
          { role: "user", content: text },
        ],
        stream: false,
        ...(options.maxTokens ? { max_tokens: options.maxTokens } : {}),
      }),
      redirect: "manual",
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`model endpoint returned ${response.status}`);
    const raw = await readTextCapped(response, MAX_RESPONSE_BYTES);
    let body: { choices?: Array<{ message?: { content?: unknown } }> };
    try {
      body = JSON.parse(raw) as { choices?: Array<{ message?: { content?: unknown } }> };
    } catch {
      throw new Error("model endpoint returned invalid JSON");
    }
    const content = body.choices?.[0]?.message?.content;
    if (typeof content !== "string" || !content.trim()) return "(empty reply)";
    return content;
  } finally {
    clearTimeout(timer);
  }
}

/// <reference types="@cloudflare/workers-types" />

export function nowIso(nowMs = Date.now()): string {
  return new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, "Z");
}

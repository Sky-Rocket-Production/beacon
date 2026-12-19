import type { Env } from "./env.ts";

/** Public HTTPS origin of this Worker, or null when PUBLIC_URL is not configured as HTTPS. */
export function publicOrigin(env: Pick<Env, "PUBLIC_URL">): string | null {
  try {
    const url = new URL(env.PUBLIC_URL);
    return url.protocol === "https:" ? url.origin : null;
  } catch {
    return null;
  }
}

export function callbackUrl(env: Pick<Env, "PUBLIC_URL">): string | null {
  const origin = publicOrigin(env);
  return origin ? `${origin}/login/callback` : null;
}

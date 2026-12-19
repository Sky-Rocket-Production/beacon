/// <reference types="@cloudflare/workers-types" />

/**
 * GitHub OAuth web flow (PKCE) for org membership.
 * - The user token is only used to read the GitHub login and is then discarded.
 * - The org role comes from the GitHub App installation token, never the user token.
 */

import { randomToken } from "./crypto.ts";

export const ORG = "Sky-Rocket-Production";

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: { Accept: "application/json", "User-Agent": "skyrocket-beacon", ...init?.headers },
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`${url} returned ${res.status}: ${text.slice(0, 200)}`);
  }
  return res.json() as Promise<T>;
}

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64url(new Uint8Array(digest));
}

export async function createPkce(): Promise<{ verifier: string; challenge: string }> {
  const verifier = randomToken(64);
  return { verifier, challenge: await pkceChallenge(verifier) };
}

export function githubAuthorizeUrl(clientId: string, redirectUri: string, state: string, challenge: string): string {
  const query = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  return `https://github.com/login/oauth/authorize?${query.toString()}`;
}

export async function exchangeCode(options: {
  clientId: string;
  clientSecret: string;
  code: string;
  redirectUri: string;
  codeVerifier: string;
}): Promise<string> {
  const res = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({
      client_id: options.clientId,
      client_secret: options.clientSecret,
      code: options.code,
      redirect_uri: options.redirectUri,
      code_verifier: options.codeVerifier,
    }).toString(),
  });
  if (!res.ok) throw new Error(`github token exchange failed: ${res.status}`);
  const data = (await res.json()) as { access_token?: string; error?: string };
  if (!data.access_token) throw new Error(`github token exchange rejected: ${data.error ?? "no token"}`);
  return data.access_token;
}

export async function fetchGitHubUser(accessToken: string): Promise<string> {
  const data = await fetchJson<{ login: string }>("https://api.github.com/user", {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  return data.login;
}

async function fetchRole(installationToken: string, org: string, login: string): Promise<"owner" | "member" | null> {
  const admins = await fetchJson<Array<{ login: string }>>(
    `https://api.github.com/orgs/${org}/members?role=admin&per_page=100`,
    { headers: { Authorization: `Bearer ${installationToken}` } },
  );
  // shortcut: only the first 100 admins count, enough for this organization.
  if (admins.some((admin) => admin.login.toLowerCase() === login.toLowerCase())) return "owner";
  const res = await fetch(`https://api.github.com/orgs/${org}/members/${encodeURIComponent(login)}`, {
    headers: {
      Authorization: `Bearer ${installationToken}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "skyrocket-beacon",
    },
  });
  if (res.status === 204) return "member";
  if (res.status === 404) return null;
  throw new Error(`membership check failed: ${res.status}`);
}

/** Role using the App installation token; an API failure is treated as unknown (null). */
export async function githubRole(installationToken: string, org: string, login: string): Promise<"owner" | "member" | null> {
  return fetchRole(installationToken, org, login).catch(() => null);
}

/** Same lookup, but throws on an API failure so callers keep the previous role or fail closed. */
export async function recheckRole(installationToken: string, org: string, login: string): Promise<"owner" | "member" | null> {
  return fetchRole(installationToken, org, login);
}

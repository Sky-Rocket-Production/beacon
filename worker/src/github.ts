/// <reference types="@cloudflare/workers-types" />

/** Mint a GitHub App installation token (RS256 JWT) and call the REST API. */

const API_ROOT = "https://api.github.com";

function base64url(data: Uint8Array | string): string {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function pemBody(pem: string): ArrayBuffer {
  const body = pem.replace(/-----(BEGIN|END) [A-Z ]*KEY-----/g, "").replace(/\s+/g, "");
  const raw = atob(body);
  return Uint8Array.from(raw, (char) => char.charCodeAt(0)).buffer;
}

async function appJwt(appId: string, privateKey: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemBody(privateKey),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = base64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: appId }));
  const unsigned = `${header}.${claims}`;
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned));
  return `${unsigned}.${base64url(new Uint8Array(signature))}`;
}

export interface Credentials {
  appId: string;
  installationId: string;
  privateKey: string;
}

// 50-minute cache: installation tokens live for one hour.
let cached: { token: string; expires: number } | null = null;

export function clearTokenCache(): void {
  cached = null;
}

export async function installationToken(creds: Credentials, force = false): Promise<string> {
  if (!force && cached && cached.expires > Date.now()) return cached.token;
  const jwt = await appJwt(creds.appId, creds.privateKey);
  const response = await fetch(`${API_ROOT}/app/installations/${creds.installationId}/access_tokens`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${jwt}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "skyrocket-beacon",
    },
  });
  if (!response.ok) throw new Error(`github token request failed: ${response.status}`);
  const body = (await response.json()) as { token: string };
  cached = { token: body.token, expires: Date.now() + 50 * 60_000 };
  return body.token;
}

export interface GitHubClient {
  get<T>(path: string): Promise<T>;
  post<T>(path: string, payload: unknown): Promise<T>;
}

export function client(creds: Credentials): GitHubClient {
  async function request<T>(method: string, path: string, payload?: unknown, retried = false): Promise<T> {
    const token = await installationToken(creds, retried);
    const response = await fetch(`${API_ROOT}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "skyrocket-beacon",
        ...(payload ? { "Content-Type": "application/json" } : {}),
      },
      body: payload ? JSON.stringify(payload) : undefined,
    });
    if (response.status === 401 && !retried) return request<T>(method, path, payload, true);
    const text = await response.text();
    if (!response.ok) throw new Error(`github ${method} ${path} failed: ${response.status} ${text.slice(0, 200)}`);
    return (text ? JSON.parse(text) : undefined) as T;
  }
  return {
    get: (path) => request("GET", path),
    post: (path, payload) => request("POST", path, payload),
  };
}

export interface FileContent {
  path: string;
  content: string;
}

const decoder = new TextDecoder();

export async function readFile(gh: GitHubClient, repo: string, path: string): Promise<FileContent | null> {
  try {
    const body = await gh.get<{ content?: string; encoding?: string }>(`/repos/${repo}/contents/${path}`);
    if (body.encoding !== "base64" || !body.content) return null;
    const binary = atob(body.content.replace(/\n/g, ""));
    return { path, content: decoder.decode(Uint8Array.from(binary, (char) => char.charCodeAt(0))) };
  } catch {
    return null;
  }
}

export interface OrgProfile {
  login: string;
  name: string | null;
  description: string | null;
  blog: string | null;
  location: string | null;
  public_repos?: number;
  html_url?: string;
  updated_at?: string | null;
}

export interface OrgRepo {
  name: string;
  description: string | null;
  archived: boolean;
  private: boolean;
  html_url?: string;
  language?: string | null;
  topics?: string[];
  default_branch?: string;
  pushed_at?: string | null;
}

export async function orgProfile(gh: GitHubClient, org: string): Promise<OrgProfile> {
  return gh.get<OrgProfile>(`/orgs/${org}`);
}

export async function orgRepos(gh: GitHubClient, org: string): Promise<OrgRepo[]> {
  const repos = await gh.get<OrgRepo[]>(`/orgs/${org}/repos?per_page=100&type=all&sort=full_name`);
  return repos.map(
    ({ name, description, archived, private: isPrivate, html_url, language, topics, default_branch, pushed_at }) => ({
      name,
      description,
      archived,
      private: isPrivate,
      html_url,
      language,
      topics,
      default_branch,
      pushed_at,
    }),
  );
}

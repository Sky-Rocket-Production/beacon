import test from "node:test";
import assert from "node:assert/strict";

import { createPkce, exchangeCode, githubAuthorizeUrl, githubRole, pkceChallenge, recheckRole } from "../src/auth.ts";

const ORG = "Sky-Rocket-Production";

function stubFetch(routes: Record<string, { status: number; body?: unknown }>): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    // GitHub's API rejects requests without a User-Agent header (403).
    if (url.startsWith("https://api.github.com") && !new Headers(init?.headers).has("User-Agent")) {
      return new Response("Request forbidden by administrative rules.", { status: 403 });
    }
    const fragment = Object.keys(routes).find((candidate) => url.includes(candidate));
    if (!fragment) throw new Error(`unexpected request: ${url}`);
    const route = routes[fragment];
    return new Response(route.body === undefined ? null : JSON.stringify(route.body), { status: route.status });
  }) as typeof fetch;
  return () => { globalThis.fetch = original; };
}

test("githubRole reports an org admin as owner", async () => {
  const restore = stubFetch({ "/members?role=admin": { status: 200, body: [{ login: "tpc-pascal" }] } });
  try {
    assert.equal(await githubRole("token", ORG, "TPC-Pascal"), "owner");
  } finally {
    restore();
  }
});

test("githubRole reports a member as member", async () => {
  const restore = stubFetch({
    "/members?role=admin": { status: 200, body: [{ login: "someone-else" }] },
    [`/members/tpc-pascal`]: { status: 204 },
  });
  try {
    assert.equal(await githubRole("token", ORG, "tpc-pascal"), "member");
  } finally {
    restore();
  }
});

test("githubRole reports an outsider as null", async () => {
  const restore = stubFetch({
    "/members?role=admin": { status: 200, body: [] },
    "/members/tpc-pascal": { status: 404 },
  });
  try {
    assert.equal(await githubRole("token", ORG, "tpc-pascal"), null);
  } finally {
    restore();
  }
});

test("recheckRole throws on an API failure instead of demoting the user", async () => {
  const restore = stubFetch({ "/members?role=admin": { status: 500 } });
  try {
    await assert.rejects(() => recheckRole("token", ORG, "tpc-pascal"));
  } finally {
    restore();
  }
});

test("PKCE creates a verifier and an S256 challenge", async () => {
  const { verifier, challenge } = await createPkce();
  assert.match(verifier, /^[A-Za-z0-9_-]{43,128}$/);
  assert.match(challenge, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(challenge, await pkceChallenge(verifier));
});

test("the authorize URL carries the web-flow parameters", () => {
  const url = new URL(githubAuthorizeUrl("Iv1client", "https://worker.test/login/callback", "state123", "challenge"));
  assert.equal(url.origin + url.pathname, "https://github.com/login/oauth/authorize");
  assert.equal(url.searchParams.get("client_id"), "Iv1client");
  assert.equal(url.searchParams.get("redirect_uri"), "https://worker.test/login/callback");
  assert.equal(url.searchParams.get("state"), "state123");
  assert.equal(url.searchParams.get("code_challenge"), "challenge");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
});

test("exchangeCode posts the code verifier and client secret to GitHub", async () => {
  const original = globalThis.fetch;
  let captured: { url: string; body: URLSearchParams } | null = null;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    captured = { url: String(input), body: new URLSearchParams(String(init?.body ?? "")) };
    return new Response(JSON.stringify({ access_token: "ghu_test" }), { status: 200 });
  }) as typeof fetch;
  try {
    const token = await exchangeCode({
      clientId: "Iv1client",
      clientSecret: "client-secret-value",
      code: "code123",
      redirectUri: "https://worker.test/login/callback",
      codeVerifier: "verifier123",
    });
    assert.equal(token, "ghu_test");
    assert.ok(captured);
    const request = captured as { url: string; body: URLSearchParams };
    assert.equal(request.url, "https://github.com/login/oauth/access_token");
    assert.equal(request.body.get("client_secret"), "client-secret-value");
    assert.equal(request.body.get("code"), "code123");
    assert.equal(request.body.get("code_verifier"), "verifier123");
    assert.equal(request.body.get("redirect_uri"), "https://worker.test/login/callback");
  } finally {
    globalThis.fetch = original;
  }
});

test("exchangeCode errors do not echo the response body", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ error: "bad_verification_code", error_description: "do not leak" }), { status: 200 })) as typeof fetch;
  try {
    await assert.rejects(
      () =>
        exchangeCode({
          clientId: "Iv1client",
          clientSecret: "client-secret-value",
          code: "bad",
          redirectUri: "https://worker.test/login/callback",
          codeVerifier: "verifier123",
        }),
      (error: unknown) => error instanceof Error && /bad_verification_code/.test(error.message) && !/do not leak|client-secret-value/.test(error.message),
    );
  } finally {
    globalThis.fetch = original;
  }
});

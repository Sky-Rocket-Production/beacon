import test from "node:test";
import assert from "node:assert/strict";

import { publicUrlError } from "../src/url.ts";

test("publicUrlError accepts public HTTPS URLs", () => {
  assert.equal(publicUrlError("https://api.openai.com/v1"), null);
  assert.equal(publicUrlError("https://example.com:8443/v1"), null);
});

test("publicUrlError rejects private, internal, credentialed and non-HTTPS URLs", () => {
  for (const url of [
    "http://api.example.com/v1",
    "https://localhost/v1",
    "https://127.0.0.1/v1",
    "https://10.0.0.5/v1",
    "https://192.168.1.10/v1",
    "https://169.254.169.254/latest",
    "https://[::1]/v1",
    "https://[fc00::1]/v1",
    "https://intranet/v1",
    "https://api.internal/v1",
    "https://user:pass@example.com/v1",
    "not a url",
  ]) {
    assert.notEqual(publicUrlError(url), null, url);
  }
});

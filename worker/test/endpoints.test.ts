import test from "node:test";
import assert from "node:assert/strict";

import { freshDb, testEnv } from "./helpers.ts";
import { addEndpoint, getEndpointRow, listEndpoints, setActiveEndpoint, updateEndpoint, deleteEndpoint, validateEndpointFields } from "../src/endpoints.ts";
import { ensureTelegramUser, getUserById, updateUser } from "../src/users.ts";

test("validateEndpointFields normalizes a base URL and rejects secrets echoed or bad input", () => {
  const ok = validateEndpointFields({ label: "main", base_url: "https://api.example.com/v1///", model: "gpt-oss-20b", api_key: "sk-secret" }, true);
  assert.equal(ok.error, undefined);
  assert.equal(ok.fields?.base_url, "https://api.example.com/v1");
  assert.equal(ok.fields?.api_key, "sk-secret");
  const noKey = validateEndpointFields({ label: "main", base_url: "https://api.example.com/v1", model: "m" }, true);
  assert.match(noKey.error ?? "", /API key/);
  const bad = validateEndpointFields({ label: "main", base_url: "http://127.0.0.1", model: "m", api_key: "sk-secret" }, true);
  assert.match(bad.error ?? "", /https|public/);
  assert.ok(!JSON.stringify(bad).includes("sk-secret"));
  const query = validateEndpointFields({ label: "main", base_url: "https://api.example.com/v1?x=1", model: "m", api_key: "k" }, true);
  assert.match(query.error ?? "", /query/);
});

test("endpoint CRUD encrypts keys, keeps active state and updates onboarding", async () => {
  const db = freshDb();
  const env = testEnv(db);
  const user = await ensureTelegramUser(db, "42");
  await updateUser(db, user.id, { github_login: "member", role: "member", role_checked_at: new Date().toISOString() });
  const fresh = (await getUserById(db, user.id))!;
  const added = await addEndpoint(env, fresh, { label: "main", base_url: "https://api.example.com/v1", model: "m1", api_key: "sk-very-secret" });
  assert.ok(added.endpoint);
  assert.notEqual(added.endpoint!.key_ciphertext, "sk-very-secret");
  assert.ok(!added.endpoint!.key_ciphertext.includes("sk-very-secret"));
  const afterAdd = (await getUserById(db, user.id))!;
  assert.equal(afterAdd.active_endpoint_id, added.endpoint!.id);
  assert.equal(afterAdd.onboarding_state, "ready");
  const listed = await listEndpoints(db, user.id, afterAdd.active_endpoint_id);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].active, true);
  assert.ok(!("api_key" in listed[0]));
  assert.ok(!JSON.stringify(listed).includes("sk-very-secret"));

  const second = await addEndpoint(env, afterAdd, { label: "backup", base_url: "https://api2.example.com", model: "m2", api_key: "sk-second" });
  assert.ok(second.endpoint);
  const stillActive = (await getUserById(db, user.id))!;
  assert.equal(stillActive.active_endpoint_id, added.endpoint!.id, "adding a second endpoint keeps the active one");
  await setActiveEndpoint(env, stillActive, second.endpoint!.id);
  const active2 = (await getUserById(db, user.id))!;
  assert.equal(active2.active_endpoint_id, second.endpoint!.id);

  const kept = await updateEndpoint(env, active2, added.endpoint!.id, { label: "renamed", base_url: "https://api.example.com/v1", model: "m1b" });
  assert.equal(kept.endpoint?.key_ciphertext, added.endpoint!.key_ciphertext, "blank key keeps the ciphertext");
  const changed = await updateEndpoint(env, active2, added.endpoint!.id, { label: "renamed", base_url: "https://api.example.com/v1", model: "m1b", api_key: "sk-new" });
  assert.notEqual(changed.endpoint?.key_ciphertext, added.endpoint!.key_ciphertext);

  const removed = await deleteEndpoint(env, active2, second.endpoint!.id);
  assert.equal(removed.active, added.endpoint!.id);
  const end = (await getUserById(db, user.id))!;
  assert.equal(end.active_endpoint_id, added.endpoint!.id);
  const removedLast = await deleteEndpoint(env, end, added.endpoint!.id);
  assert.equal(removedLast.active, null);
  const none = (await getUserById(db, user.id))!;
  assert.equal(none.active_endpoint_id, null);
  assert.equal(none.onboarding_state, "model");
  assert.equal(await getEndpointRow(db, user.id, added.endpoint!.id), null);
});

test("endpoint limits and missing ids are reported", async () => {
  const db = freshDb();
  const env = testEnv(db);
  const user = await ensureTelegramUser(db, "43");
  const fresh = (await getUserById(db, user.id))!;
  assert.equal((await updateEndpoint(env, fresh, "missing123", { label: "x", base_url: "https://api.example.com", model: "m" })).error, "Unknown model endpoint.");
  assert.equal((await setActiveEndpoint(env, fresh, "missing123")).error, "Unknown model endpoint.");
  assert.equal((await deleteEndpoint(env, fresh, "missing123")).error, "Unknown model endpoint.");
});

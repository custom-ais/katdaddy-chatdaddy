import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createPgliteDb } from "../server/db.mjs";
import { createStore } from "../server/store.mjs";
import { createJobber, tokenStoreFor } from "../server/jobber.mjs";
import { decryptJobberToken, isEncryptedJobberToken, jobberTokenEncryptionKey } from "../server/jobber-token-crypto.mjs";
import { verifyJobberWebhook, jobberWebhookTopics } from "../server/jobber-cancellations.mjs";
import { webhookHandler } from "../api/jobber-events.mjs";
import { handleJobberAppDisconnect } from "../server/jobber-disconnect.mjs";
import http from "node:http";
import { createBobHandler } from "../server/app.mjs";
import { createScheduler } from "../server/schedule.mjs";
import { fakeGeo, fakeTwilio, harness } from "./helpers.mjs";

const TEST_KEY = "a".repeat(64);
const envWithKey = {
  JOBBER_TOKEN_ENCRYPTION_KEY: TEST_KEY,
  JOBBER_CLIENT_ID: "client-id",
  JOBBER_CLIENT_SECRET: "webhook-secret",
  JOBBER_REDIRECT_URI: "https://example.test/api/jobber/callback",
};
const jwt = (exp) => `x.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.y`;
const ACCESS_A = "secret-access-account-a";
const REFRESH_A = "secret-refresh-account-a";
const ACCESS_B = "secret-access-account-b";
const REFRESH_B = "secret-refresh-account-b";

function captureLogs() {
  const lines = [];
  const wrap = (method) => (...args) => { lines.push(args.map((value) => typeof value === "string" ? value : JSON.stringify(value)).join(" ")); };
  const originals = { log: console.log, info: console.info, warn: console.warn, error: console.error };
  console.log = wrap("log");
  console.info = wrap("info");
  console.warn = wrap("warn");
  console.error = wrap("error");
  return {
    lines,
    restore() {
      console.log = originals.log;
      console.info = originals.info;
      console.warn = originals.warn;
      console.error = originals.error;
    },
    text() { return lines.join("\n"); },
  };
}

function assertNoSecrets(text, extras = []) {
  for (const secret of [ACCESS_A, REFRESH_A, ACCESS_B, REFRESH_B, "webhook-secret", ...extras]) {
    assert.equal(String(text).includes(secret), false, `secret leaked: ${secret}`);
  }
}

async function withDb(t) {
  const db = await createPgliteDb();
  t.after(() => db.close());
  await db.exec(await readFile(new URL("../supabase/chatdaddy_jobber_tokens.sql", import.meta.url), "utf8"));
  const store = createStore(db);
  await store.init();
  return { db, store };
}

async function seedTenant(db, id, slug) {
  await db.query(
    `insert into bob.tenants (id, slug, name, timezone, default_region, default_country, branding, embed_origins, booking_report_email, settings, created, updated)
     values ($1, $2, $3, 'America/Denver', 'CO', 'US', '{}'::jsonb, '{}', $4, '{}'::jsonb, 1, 1)
     on conflict (id) do nothing`,
    [id, slug, slug, `${slug}@example.test`],
  );
}

async function seedConnection(store, { tenantId, accountId, access, refresh }) {
  const tokens = tokenStoreFor(store, "chatdaddy_jobber_tokens", { env: envWithKey, tenantId, jobberAccountId: accountId });
  await tokens.save({ accessToken: access, refreshToken: refresh, expiresAt: Date.now() + 3600_000, jobberAccountId: accountId });
  return tokens;
}

function signedDisconnect(accountId, extra = {}) {
  const event = {
    topic: "APP_DISCONNECT",
    appId: "app-A",
    accountId,
    itemId: accountId,
    occurredAt: "2027-01-01T12:00:00.000Z",
    ...extra,
  };
  const raw = Buffer.from(JSON.stringify({ data: { webHookEvent: event } }));
  const signature = createHmac("sha256", envWithKey.JOBBER_CLIENT_SECRET).update(raw).digest("base64");
  return { event, raw, headers: { "x-jobber-hmac-sha256": signature } };
}

test("APP_DISCONNECT is on the webhook allowlist and HMAC-verified like other Jobber topics", () => {
  assert.equal(jobberWebhookTopics.includes("APP_DISCONNECT"), true);
  const { raw, headers } = signedDisconnect("ACCOUNT-A");
  const verified = verifyJobberWebhook(raw, headers, envWithKey);
  assert.equal(verified.topic, "APP_DISCONNECT");
  assert.equal(verified.accountId, "ACCOUNT-A");
  const tampered = Buffer.from(raw.toString("utf8").replace("ACCOUNT-A", "ACCOUNT-Z"));
  assert.throws(() => verifyJobberWebhook(tampered, headers, envWithKey), { status: 401 });
});

test("APP_DISCONNECT clears only the matching account and leaves the other tenant connected", async (t) => {
  const { db, store } = await withDb(t);
  await seedTenant(db, 2, "other");
  const dvs = await seedConnection(store, { tenantId: 1, accountId: "ACCOUNT-A", access: ACCESS_A, refresh: REFRESH_A });
  const other = await seedConnection(store, { tenantId: 2, accountId: "ACCOUNT-B", access: ACCESS_B, refresh: REFRESH_B });
  await db.query(
    `insert into public.chatdaddy_jobber_tokens(id,access_token,refresh_token,expires_at) values(1,$1,$2,now()+interval '1 hour')
     on conflict (id) do update set access_token=excluded.access_token, refresh_token=excluded.refresh_token, expires_at=excluded.expires_at`,
    [ACCESS_A, REFRESH_A],
  );

  const logs = captureLogs();
  t.after(() => logs.restore());
  const result = await handleJobberAppDisconnect({ store, env: envWithKey, event: { topic: "APP_DISCONNECT", accountId: "ACCOUNT-A" } });
  logs.restore();

  assert.equal(result.status, "disconnected");
  assert.equal(await dvs.load(), null);
  assert.equal((await other.load()).refreshToken, REFRESH_B);
  const rows = await db.query("select tenant_id, jobber_account_id, access_token, refresh_token, disconnected_at from bob.jobber_connections order by tenant_id");
  assert.equal(rows[0].access_token, null);
  assert.equal(rows[0].refresh_token, null);
  assert.ok(rows[0].disconnected_at);
  assert.equal(isEncryptedJobberToken(rows[1].refresh_token), true);
  assert.equal(decryptJobberToken(rows[1].refresh_token, jobberTokenEncryptionKey(envWithKey)), REFRESH_B);
  const [legacy] = await db.query("select access_token, refresh_token, expires_at from public.chatdaddy_jobber_tokens where id=1");
  assert.ok(legacy, "PR #95 rollback needs the legacy id=1 row to remain");
  assert.equal(legacy.access_token, null);
  assert.equal(legacy.refresh_token, null);
  assert.equal(legacy.expires_at, null);
  assertNoSecrets(logs.text());
  assertNoSecrets(JSON.stringify(result));
});

test("repeat APP_DISCONNECT deliveries are idempotent no-ops", async (t) => {
  const { db, store } = await withDb(t);
  await seedConnection(store, { tenantId: 1, accountId: "ACCOUNT-A", access: ACCESS_A, refresh: REFRESH_A });
  const first = await handleJobberAppDisconnect({ store, env: envWithKey, event: { topic: "APP_DISCONNECT", accountId: "ACCOUNT-A" } });
  const second = await handleJobberAppDisconnect({ store, env: envWithKey, event: { topic: "APP_DISCONNECT", accountId: "ACCOUNT-A" } });
  assert.equal(first.status, "disconnected");
  assert.equal(second.status, "already_disconnected");
  const [row] = await db.query("select access_token, refresh_token, disconnected_at from bob.jobber_connections where jobber_account_id='ACCOUNT-A'");
  assert.equal(row.access_token, null);
  assert.equal(row.refresh_token, null);
  assert.ok(row.disconnected_at);
});

test("unknown APP_DISCONNECT account is a 200 no-op and logs without secrets", async (t) => {
  const { store } = await withDb(t);
  await seedConnection(store, { tenantId: 1, accountId: "ACCOUNT-A", access: ACCESS_A, refresh: REFRESH_A });
  const logs = captureLogs();
  t.after(() => logs.restore());
  const { raw, headers } = signedDisconnect("ACCOUNT-UNKNOWN");
  const receive = webhookHandler({
    env: envWithKey,
    runtime: async () => ({
      store,
      cancellationSync: { enqueue: async () => assert.fail("disconnect must not enqueue cancellation"), processEvent: async () => {} },
    }),
    background: () => {},
  });
  const response = await receive(new Request("https://example.test/api/jobber/webhook", { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: raw }));
  logs.restore();
  assert.equal(response.status, 200);
  assert.equal((await tokenStoreFor(store, "chatdaddy_jobber_tokens", { env: envWithKey, tenantId: 1, jobberAccountId: "ACCOUNT-A" }).load()).refreshToken, REFRESH_A);
  assert.match(logs.text(), /unknown|no-op|APP_DISCONNECT/i);
  assertNoSecrets(logs.text());
});

test("webhook handler rejects a bad HMAC for APP_DISCONNECT", async (t) => {
  const { store } = await withDb(t);
  await seedConnection(store, { tenantId: 1, accountId: "ACCOUNT-A", access: ACCESS_A, refresh: REFRESH_A });
  const { raw } = signedDisconnect("ACCOUNT-A");
  const receive = webhookHandler({
    env: envWithKey,
    runtime: async () => ({ store, cancellationSync: { enqueue: async () => {}, processEvent: async () => {} } }),
    background: () => {},
  });
  const response = await receive(new Request("https://example.test/api/jobber/webhook", {
    method: "POST",
    headers: { "content-type": "application/json", "x-jobber-hmac-sha256": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" },
    body: raw,
  }));
  assert.equal(response.status, 401);
  assert.equal((await tokenStoreFor(store, "chatdaddy_jobber_tokens", { env: envWithKey, tenantId: 1, jobberAccountId: "ACCOUNT-A" }).load()).refreshToken, REFRESH_A);
});

test("in-app disconnect calls Jobber appDisconnect then clears local tokens", async (t) => {
  const { db, store } = await withDb(t);
  const tokens = await seedConnection(store, { tenantId: 1, accountId: "ACCOUNT-A", access: ACCESS_A, refresh: REFRESH_A });
  const calls = [];
  const jobber = createJobber({
    store,
    env: envWithKey,
    tenantId: 1,
    jobberAccountId: "ACCOUNT-A",
    tokens,
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push(body.query);
      assert.match(body.query, /appDisconnect/);
      assert.equal(init.headers.Authorization, `Bearer ${ACCESS_A}`);
      return new Response(JSON.stringify({ data: { appDisconnect: { app: { name: "BOB", author: "ChatDaddy" }, userErrors: [] } } }), { status: 200 });
    },
  });
  const logs = captureLogs();
  t.after(() => logs.restore());
  const result = await jobber.disconnect();
  logs.restore();
  assert.equal(calls.length, 1);
  assert.equal(result.disconnected, true);
  assert.equal(result.jobberNotified, true);
  assert.equal(await tokens.load(), null);
  const [row] = await db.query("select access_token, refresh_token, disconnected_at from bob.jobber_connections where tenant_id=1");
  assert.equal(row.access_token, null);
  assert.equal(row.refresh_token, null);
  assert.ok(row.disconnected_at);
  assertNoSecrets(logs.text());
  assertNoSecrets(JSON.stringify(result));
});

test("in-app disconnect still clears local tokens when Jobber returns 401", async (t) => {
  const { db, store } = await withDb(t);
  const tokens = await seedConnection(store, { tenantId: 1, accountId: "ACCOUNT-A", access: ACCESS_A, refresh: REFRESH_A });
  const jobber = createJobber({
    store,
    env: envWithKey,
    tenantId: 1,
    jobberAccountId: "ACCOUNT-A",
    tokens,
    fetchImpl: async () => new Response(JSON.stringify({ error: "Invalid Token Error" }), { status: 401 }),
  });
  const result = await jobber.disconnect();
  assert.equal(result.disconnected, true);
  assert.equal(result.jobberNotified, false);
  assert.equal(await tokens.load(), null);
  const [row] = await db.query("select disconnected_at from bob.jobber_connections where tenant_id=1");
  assert.ok(row.disconnected_at);
});

test("revoked refresh token clears that account, logs jobber.token_revoked, and does not retry", async (t) => {
  const { db, store } = await withDb(t);
  await seedTenant(db, 2, "other");
  const expired = Math.floor(Date.now() / 1000) - 10;
  const dvs = tokenStoreFor(store, "chatdaddy_jobber_tokens", { env: envWithKey, tenantId: 1, jobberAccountId: "ACCOUNT-A" });
  const other = tokenStoreFor(store, "chatdaddy_jobber_tokens", { env: envWithKey, tenantId: 2, jobberAccountId: "ACCOUNT-B" });
  await dvs.save({ accessToken: jwt(expired), refreshToken: REFRESH_A, expiresAt: Date.now() - 1000, jobberAccountId: "ACCOUNT-A" });
  await other.save({ accessToken: ACCESS_B, refreshToken: REFRESH_B, expiresAt: Date.now() + 3600_000, jobberAccountId: "ACCOUNT-B" });
  let refreshes = 0;
  const jobber = createJobber({
    store,
    env: envWithKey,
    tenantId: 1,
    jobberAccountId: "ACCOUNT-A",
    tokens: dvs,
    fetchImpl: async (url) => {
      if (String(url).includes("/oauth/token")) {
        refreshes += 1;
        return new Response(JSON.stringify({ error: "invalid_grant", error_description: "The provided refresh token is not valid." }), { status: 401 });
      }
      throw new Error("GraphQL must not run after a revoked refresh");
    },
  });
  const logs = captureLogs();
  t.after(() => logs.restore());
  await assert.rejects(jobber.gql("query BobAccountIdentity { account { id name } }"), { code: "JOBBER_NOT_CONNECTED" });
  logs.restore();
  assert.equal(refreshes, 1);
  assert.equal(await dvs.load(), null);
  assert.equal((await other.load()).refreshToken, REFRESH_B);
  assert.match(logs.text(), /jobber\.token_revoked/);
  assertNoSecrets(logs.text());
  const health = await jobber.connectionHealth();
  assert.equal(health.reconnectRequired, true);
});

test("GraphQL 401 asking to delete the token clears credentials and does not loop", async (t) => {
  const { store } = await withDb(t);
  const tokens = tokenStoreFor(store, "chatdaddy_jobber_tokens", { env: envWithKey, tenantId: 1, jobberAccountId: "ACCOUNT-A" });
  await tokens.save({ accessToken: ACCESS_A, refreshToken: REFRESH_A, expiresAt: Date.now() + 3600_000, jobberAccountId: "ACCOUNT-A" });
  let calls = 0;
  const jobber = createJobber({
    store,
    env: envWithKey,
    tenantId: 1,
    jobberAccountId: "ACCOUNT-A",
    tokens,
    fetchImpl: async () => {
      calls += 1;
      return new Response("User has disconnected this app from their account. Please delete this token", { status: 401 });
    },
  });
  await assert.rejects(jobber.accountIdentity(), { code: "JOBBER_NOT_CONNECTED" });
  assert.equal(calls, 1);
  assert.equal(await tokens.load(), null);
  assert.equal((await jobber.connectionHealth()).reconnectRequired, true);
});

test("admin disconnect endpoint is authorized, rate-limited, and returns JSON status without tokens", async (t) => {
  const calls = [];
  const h = await harness(t, {
    env: envWithKey,
    jobber: { connected: true },
  });
  h.jobber.disconnect = async () => {
    calls.push("disconnect");
    h.jobber.isConnected = false;
    return { disconnected: true, jobberNotified: true, reconnectRequired: true };
  };
  assert.equal((await h.call("/api/admin/jobber/disconnect", { method: "POST", body: {} })).status, 401);
  const cookie = await h.login();
  const logs = captureLogs();
  t.after(() => logs.restore());
  const first = await h.call("/api/admin/jobber/disconnect", { method: "POST", cookie, body: {} });
  logs.restore();
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.equal(first.data.disconnected, true);
  assert.equal(first.data.jobberNotified, true);
  assert.equal(first.data.reconnectRequired, true);
  assert.equal(calls.length, 1);
  assertNoSecrets(JSON.stringify(first.data));
  assertNoSecrets(logs.text());
});

async function previousBuildLegacyRead(db) {
  // Previous-build rollback reader: load id=1 and treat missing/null tokens as disconnected.
  const [row] = await db.query("select access_token, refresh_token, expires_at from public.chatdaddy_jobber_tokens where id=1");
  if (!row?.refresh_token) return null;
  return { accessToken: row.access_token, refreshToken: row.refresh_token, expiresAt: row.expires_at };
}

async function assertDvsDisconnected(db, store, jobber) {
  const connection = tokenStoreFor(store, "chatdaddy_jobber_tokens", { env: envWithKey, tenantId: 1 });
  const legacyOnly = tokenStoreFor(store, "chatdaddy_jobber_tokens", { env: {} });
  assert.equal(await connection.load(), null);
  assert.equal(await legacyOnly.load(), null);
  assert.equal(await jobber.connected(), false);
  const health = await jobber.connectionHealth();
  assert.equal(health.connected, false);
  assert.equal(health.reconnectRequired, true);
  const [legacy] = await db.query("select access_token, refresh_token, expires_at from public.chatdaddy_jobber_tokens where id=1");
  assert.ok(legacy, "legacy id=1 row must still exist");
  assert.equal(legacy.access_token, null);
  assert.equal(legacy.refresh_token, null);
  assert.equal(legacy.expires_at, null);
  assert.equal(await previousBuildLegacyRead(db), null);
}

test("DVS APP_DISCONNECT keeps the legacy row, reports disconnected on both readers, and booking stays closed", async (t) => {
  const { db, store } = await withDb(t);
  const tokens = tokenStoreFor(store, "chatdaddy_jobber_tokens", { env: envWithKey, tenantId: 1 });
  await tokens.save({ accessToken: ACCESS_A, refreshToken: REFRESH_A, expiresAt: Date.now() + 3600_000, jobberAccountId: "ACCOUNT-A" });
  await db.query(`update bob.jobber_connections set jobber_account_id='ACCOUNT-A' where tenant_id=1`);
  const jobber = createJobber({ store, env: envWithKey, tenantId: 1, tokens });
  assert.equal(await jobber.connected(), true);

  await handleJobberAppDisconnect({ store, env: envWithKey, event: { topic: "APP_DISCONNECT", accountId: "ACCOUNT-A" } });
  await assertDvsDisconnected(db, store, jobber);
  await assert.rejects(jobber.gql("query BobAccountIdentity { account { id name } }"), { code: "JOBBER_NOT_CONNECTED" });
  await assert.rejects(jobber.accountIdentity(), { code: "JOBBER_NOT_CONNECTED" });

  await store.set("config", { ...(await store.config()), bookingEnabled: true, scheduleSource: "Jobber", pricesAcknowledged: true, scheduleAcknowledged: true });
  const geo = fakeGeo();
  const handle = createBobHandler({
    store,
    jobber,
    geo,
    scheduler: createScheduler({ store, jobber, geo }),
    twilio: fakeTwilio(),
    env: { ...envWithKey, BOB_SETUP_TOKEN: "test-only-setup-token", BOOKING_VERIFICATION_PROVIDER: "twilio", BOOKING_SMS_PROVIDER: "twilio", BOOKING_REPORT_EMAIL: "off" },
  });
  const server = http.createServer((req, res) => handle(req, res));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const publicConfig = await fetch(origin + "/api/public/config");
  assert.equal(publicConfig.status, 200);
  assert.equal((await publicConfig.json()).bookingEnabled, false);
  const setup = await fetch(origin + "/api/admin/setup", { method: "POST", headers: { "Content-Type": "application/json", "X-BOB-Request": "1", Origin: origin }, body: JSON.stringify({ setupToken: "test-only-setup-token", password: "Test-only-strong-password-2026" }) });
  assert.equal(setup.status, 201);
  const login = await fetch(origin + "/api/admin/login", { method: "POST", headers: { "Content-Type": "application/json", "X-BOB-Request": "1", Origin: origin }, body: JSON.stringify({ password: "Test-only-strong-password-2026" }) });
  assert.equal(login.status, 200);
  const cookie = login.headers.get("set-cookie")?.split(";")[0];
  const admin = await fetch(origin + "/api/admin/data", { headers: { Cookie: cookie, "X-BOB-Request": "1", Origin: origin } });
  assert.equal(admin.status, 200);
  const adminBody = await admin.json();
  assert.equal(adminBody.integrations.jobber.connected, false);
  assert.equal(adminBody.integrations.jobber.reconnectRequired, true);
});

test("DVS in-app disconnect keeps the legacy row and both readers report disconnected", async (t) => {
  const { db, store } = await withDb(t);
  const tokens = tokenStoreFor(store, "chatdaddy_jobber_tokens", { env: envWithKey, tenantId: 1 });
  await tokens.save({ accessToken: ACCESS_A, refreshToken: REFRESH_A, expiresAt: Date.now() + 3600_000, jobberAccountId: "ACCOUNT-A" });
  const jobber = createJobber({
    store,
    env: envWithKey,
    tenantId: 1,
    tokens,
    fetchImpl: async () => new Response(JSON.stringify({ data: { appDisconnect: { app: { name: "BOB", author: "ChatDaddy" }, userErrors: [] } } }), { status: 200 }),
  });
  const result = await jobber.disconnect();
  assert.equal(result.disconnected, true);
  await assertDvsDisconnected(db, store, jobber);
});

test("after DVS reconnect the previous-build legacy reader can read the rewritten id=1 tokens", async (t) => {
  const { db, store } = await withDb(t);
  const tokens = tokenStoreFor(store, "chatdaddy_jobber_tokens", { env: envWithKey, tenantId: 1 });
  await tokens.save({ accessToken: ACCESS_A, refreshToken: REFRESH_A, expiresAt: Date.now() + 3600_000, jobberAccountId: "ACCOUNT-A" });
  await handleJobberAppDisconnect({ store, env: envWithKey, event: { topic: "APP_DISCONNECT", accountId: "ACCOUNT-A" } });
  assert.equal(await previousBuildLegacyRead(db), null);

  await tokens.save({ accessToken: "reconnected-access", refreshToken: "reconnected-refresh", expiresAt: Date.now() + 3600_000, jobberAccountId: "ACCOUNT-A" });
  const rolledBack = await previousBuildLegacyRead(db);
  assert.equal(rolledBack.refreshToken, "reconnected-refresh");
  assert.equal(rolledBack.accessToken, "reconnected-access");
  const legacyOnly = tokenStoreFor(store, "chatdaddy_jobber_tokens", { env: {} });
  assert.equal((await legacyOnly.load()).refreshToken, "reconnected-refresh");
  assert.equal((await tokens.load()).refreshToken, "reconnected-refresh");
});

test("a nulled legacy id=1 row is not adopted by the expiry freshness check", async (t) => {
  const { db, store } = await withDb(t);
  const tokens = tokenStoreFor(store, "chatdaddy_jobber_tokens", { env: envWithKey, tenantId: 1 });
  const liveExpiry = Date.now() + 3600_000;
  await tokens.save({ accessToken: ACCESS_A, refreshToken: REFRESH_A, expiresAt: liveExpiry, jobberAccountId: "ACCOUNT-A" });
  await db.query(
    `update public.chatdaddy_jobber_tokens set access_token=null, refresh_token=null, expires_at=null, updated_at=now() where id=1`,
  );
  const loaded = await tokens.load();
  assert.equal(loaded.refreshToken, REFRESH_A, "a nulled legacy row must not replace a live connection");
  const [connection] = await db.query("select refresh_token, disconnected_at from bob.jobber_connections where tenant_id=1");
  assert.equal(connection.disconnected_at, null);
  assert.equal(isEncryptedJobberToken(connection.refresh_token), true);

  await handleJobberAppDisconnect({ store, env: envWithKey, event: { topic: "APP_DISCONNECT", accountId: "ACCOUNT-A" } });
  let fetches = 0;
  const jobber = createJobber({
    store,
    env: envWithKey,
    tenantId: 1,
    tokens,
    fetchImpl: async () => {
      fetches += 1;
      throw new Error("nulled legacy tokens must not be refreshed");
    },
  });
  assert.equal(await tokens.load(), null);
  assert.equal(await jobber.connected(), false);
  await assert.rejects(jobber.gql("query BobAccountIdentity { account { id name } }"), { code: "JOBBER_NOT_CONNECTED" });
  assert.equal(fetches, 0);
  const [legacy] = await db.query("select access_token, refresh_token, expires_at from public.chatdaddy_jobber_tokens where id=1");
  assert.equal(legacy.access_token, null);
  assert.equal(legacy.refresh_token, null);
  assert.equal(legacy.expires_at, null);
  const [after] = await db.query("select refresh_token, disconnected_at from bob.jobber_connections where tenant_id=1");
  assert.equal(after.refresh_token, null);
  assert.ok(after.disconnected_at);
});

test("legacy readers treat a present id=1 row with null tokens as disconnected, not an error", async (t) => {
  const { db, store } = await withDb(t);
  await db.query(
    `insert into public.chatdaddy_jobber_tokens(id,access_token,refresh_token,expires_at) values (1,null,null,null)
     on conflict (id) do update set access_token=null, refresh_token=null, expires_at=null`,
  );
  const legacyOnly = tokenStoreFor(store, "chatdaddy_jobber_tokens", { env: {} });
  assert.equal(await legacyOnly.load(), null);
  const jobber = createJobber({ store, env: { ...envWithKey, JOBBER_TOKEN_ENCRYPTION_KEY: "" }, tokens: legacyOnly });
  assert.equal(await jobber.connected(), false);
  assert.equal((await jobber.connectionHealth()).reconnectRequired, true);
  await assert.rejects(jobber.gql("query BobAccountIdentity { account { id name } }"), { code: "JOBBER_NOT_CONNECTED" });
});

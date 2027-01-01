import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { createPgliteDb } from "../server/db.mjs";
import { createStore } from "../server/store.mjs";
import { createJobber, jobberRefreshLockKey, tokenStoreFor } from "../server/jobber.mjs";
import { decryptJobberToken, encryptJobberToken, isEncryptedJobberToken, jobberTokenEncryptionKey } from "../server/jobber-token-crypto.mjs";
import { backfillJobberConnection, backfillTenantIds, findConnectionByJobberAccountId, loadTenant, replaceSentinelJobberAccount, tenantSchemaReady } from "../server/tenants.mjs";
import {
  DVS_BOOKING_REPORT_EMAIL, DVS_COUNTRY, DVS_EMBED_ORIGINS, DVS_REGION, DVS_TENANT_ID,
  DVS_TENANT_NAME, DVS_TIMEZONE, TENANT_SCHEMA_SQL, jobberRefreshLockKey as lockKeyFromSchema,
} from "../server/tenant-schema.mjs";
import { DEFAULT_CONFIG } from "../shared/domain.mjs";
import { createMaintenanceDeadline, withMaintenanceDeadline } from "../server/maintenance.mjs";
import { harness } from "./helpers.mjs";

const TEST_KEY = "a".repeat(64);
const envWithKey = { JOBBER_TOKEN_ENCRYPTION_KEY: TEST_KEY };
const jwt = (exp) => `x.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.y`;

async function withDb(t) {
  const db = await createPgliteDb();
  t.after(() => db.close());
  await db.exec(await readFile(new URL("../supabase/chatdaddy_jobber_tokens.sql", import.meta.url), "utf8"));
  const store = createStore(db);
  await store.init();
  return { db, store };
}

test("AES-256-GCM round-trips Jobber tokens and never stores the plaintext", () => {
  const key = jobberTokenEncryptionKey(envWithKey);
  const access = encryptJobberToken("access-plain", key);
  const refresh = encryptJobberToken("refresh-plain", key);
  assert.equal(isEncryptedJobberToken(access), true);
  assert.equal(access.includes("access-plain"), false);
  assert.equal(refresh.includes("refresh-plain"), false);
  assert.equal(decryptJobberToken(access, key), "access-plain");
  assert.equal(decryptJobberToken(refresh, key), "refresh-plain");
  assert.notEqual(encryptJobberToken("access-plain", key), access, "each encryption uses a fresh IV");
});

test("Wave 1 migration SQL is additive, idempotent, and keeps the legacy token table", async (t) => {
  const sql = await readFile(new URL("../supabase/wave1_tenants_jobber_connections.sql", import.meta.url), "utf8");
  assert.match(sql, /create table if not exists bob\.tenants/);
  assert.match(sql, /create table if not exists bob\.jobber_connections/);
  assert.match(sql, /add column if not exists tenant_id/);
  assert.doesNotMatch(sql, /drop table/i);
  assert.match(sql, /Does not drop public\.chatdaddy_jobber_tokens/);
  assert.doesNotMatch(sql, /drop table(?: if exists)? public\.chatdaddy_jobber_tokens/i);
  const db = await createPgliteDb();
  t.after(() => db.close());
  await db.exec(sql);
  await db.exec(sql);
  assert.equal(await tenantSchemaReady(db), true);
  const [tenant] = await db.query("select id, slug, timezone from bob.tenants where id=1");
  assert.equal(tenant.slug, "dvs");
  assert.equal(tenant.timezone, DVS_TIMEZONE);
});

test("DVS tenant seed keeps Phoenix, Arizona, report email, embed origins, and the singleton config row", async (t) => {
  const { db, store } = await withDb(t);
  const tenant = await loadTenant(db, DVS_TENANT_ID);
  assert.equal(tenant.id, 1);
  assert.equal(tenant.slug, "dvs");
  assert.equal(tenant.name, DVS_TENANT_NAME);
  assert.equal(tenant.timezone, DVS_TIMEZONE);
  assert.equal(tenant.default_region, DVS_REGION);
  assert.equal(tenant.default_country, DVS_COUNTRY);
  assert.equal(tenant.booking_report_email, DVS_BOOKING_REPORT_EMAIL);
  assert.deepEqual(tenant.embed_origins, DVS_EMBED_ORIGINS);
  const config = await store.config();
  assert.equal(config.businessName, DEFAULT_CONFIG.businessName);
  const [settings] = await db.query("select value from bob.settings where key='config'");
  assert.equal(settings.value.businessName, DEFAULT_CONFIG.businessName);
  const missing = await db.query("select tenant_id from bob.appointments where tenant_id is null");
  assert.equal(missing.length, 0);
});

test("legacy schema without tenant tables still starts and uses the id=1 token row", async (t) => {
  const pg = new PGlite();
  t.after(() => pg.close());
  const legacy = await readFile(new URL("./fixtures/pre-named-admin-schema.sql", import.meta.url), "utf8");
  await pg.exec(legacy);
  await pg.exec(await readFile(new URL("../supabase/chatdaddy_jobber_tokens.sql", import.meta.url), "utf8"));
  const db = {
    query: async (text, params) => (await pg.query(text, params)).rows,
    exec: (text) => pg.exec(text),
  };
  assert.equal(await tenantSchemaReady(db), false);
  const store = createStore(db);
  await store.init();
  assert.equal((await store.config()).businessName, DEFAULT_CONFIG.businessName);
  await db.query("insert into public.chatdaddy_jobber_tokens(id,access_token,refresh_token,expires_at) values(1,'legacy-access','legacy-refresh',now()+interval '1 hour')");
  const tokens = tokenStoreFor(store, "chatdaddy_jobber_tokens", { env: envWithKey });
  const loaded = await tokens.load();
  assert.equal(loaded.refreshToken, "legacy-refresh");
  const connections = await pg.query("select to_regclass('bob.jobber_connections') as t");
  assert.equal(connections.rows[0].t, null);
});

test("unset JOBBER_TOKEN_ENCRYPTION_KEY keeps the legacy id=1 path and writes no connection row", async (t) => {
  const { db, store } = await withDb(t);
  await db.query("insert into public.chatdaddy_jobber_tokens(id,access_token,refresh_token,expires_at) values(1,'plain-access','plain-refresh',now()+interval '1 hour')");
  const result = await backfillJobberConnection(db, { env: {} });
  assert.equal(result.reason, "encryption_key");
  assert.equal((await db.query("select count(*)::int as n from bob.jobber_connections"))[0].n, 0);
  const tokens = tokenStoreFor(store, "chatdaddy_jobber_tokens", { env: {} });
  const loaded = await tokens.load();
  assert.equal(loaded.accessToken, "plain-access");
  await tokens.save({ accessToken: "plain-access-2", refreshToken: "plain-refresh-2", expiresAt: Date.now() + 3600_000 });
  const [legacy] = await db.query("select refresh_token from public.chatdaddy_jobber_tokens where id=1");
  assert.equal(legacy.refresh_token, "plain-refresh-2");
  assert.equal((await db.query("select count(*)::int as n from bob.jobber_connections"))[0].n, 0);
});

test("backfill encrypts the id=1 token row into DVS jobber_connections and is idempotent", async (t) => {
  const { db, store } = await withDb(t);
  await db.query("insert into public.chatdaddy_jobber_tokens(id,access_token,refresh_token,expires_at) values(1,'legacy-access','legacy-refresh',now()+interval '1 hour')");
  await store.kvSet("jobber:account", { id: "ACCOUNT-DVS", name: "Dryer Vent Squad West Valley" });
  const first = await backfillJobberConnection(db, { env: envWithKey });
  assert.equal(first.migrated, true);
  const second = await backfillJobberConnection(db, { env: envWithKey });
  assert.equal(second.reason, "already_present");
  const [row] = await db.query("select tenant_id, jobber_account_id, access_token, refresh_token from bob.jobber_connections");
  assert.equal(row.tenant_id, 1);
  assert.equal(row.jobber_account_id, "ACCOUNT-DVS");
  assert.equal(isEncryptedJobberToken(row.access_token), true);
  assert.equal(isEncryptedJobberToken(row.refresh_token), true);
  assert.equal(String(row.access_token).includes("legacy-access"), false);
  assert.equal(String(row.refresh_token).includes("legacy-refresh"), false);
  const key = jobberTokenEncryptionKey(envWithKey);
  assert.equal(decryptJobberToken(row.access_token, key), "legacy-access");
  assert.equal(decryptJobberToken(row.refresh_token, key), "legacy-refresh");
  const [legacy] = await db.query("select access_token, refresh_token from public.chatdaddy_jobber_tokens where id=1");
  assert.equal(legacy.access_token, "legacy-access");
  assert.equal(legacy.refresh_token, "legacy-refresh");
  const loaded = await tokenStoreFor(store, "chatdaddy_jobber_tokens", { env: envWithKey }).load();
  assert.equal(loaded.refreshToken, "legacy-refresh");
});

test("saving tokens with the encryption key stores ciphertext only in jobber_connections", async (t) => {
  const { db, store } = await withDb(t);
  const tokens = tokenStoreFor(store, "chatdaddy_jobber_tokens", { env: envWithKey });
  await tokens.save({ accessToken: "secret-access", refreshToken: "secret-refresh", expiresAt: Date.now() + 3600_000, jobberAccountId: "ACCOUNT-DVS" });
  const [row] = await db.query("select access_token, refresh_token from bob.jobber_connections where tenant_id=1");
  assert.equal(isEncryptedJobberToken(row.access_token), true);
  assert.equal(row.access_token.includes("secret-access"), false);
  assert.equal(row.refresh_token.includes("secret-refresh"), false);
  const dump = JSON.stringify(await db.query("select * from bob.jobber_connections"));
  assert.equal(dump.includes("secret-access"), false);
  assert.equal(dump.includes("secret-refresh"), false);
  const loaded = await tokens.load();
  assert.equal(loaded.accessToken, "secret-access");
  assert.equal(loaded.refreshToken, "secret-refresh");
});

test("two Jobber accounts keep isolated encrypted tokens", async (t) => {
  const { db, store } = await withDb(t);
  await db.query(
    `insert into bob.tenants (id, slug, name, timezone, default_region, default_country, branding, embed_origins, booking_report_email, settings, created, updated)
     values (2, 'other', 'Other Co', 'America/Denver', 'CO', 'US', '{}'::jsonb, '{}', 'other@example.test', '{}'::jsonb, 1, 1)`,
  );
  const dvs = tokenStoreFor(store, "chatdaddy_jobber_tokens", { env: envWithKey, tenantId: 1, jobberAccountId: "ACCOUNT-DVS" });
  const other = tokenStoreFor(store, "chatdaddy_jobber_tokens", { env: envWithKey, tenantId: 2, jobberAccountId: "ACCOUNT-OTHER" });
  await dvs.save({ accessToken: "dvs-access", refreshToken: "dvs-refresh", expiresAt: Date.now() + 3600_000, jobberAccountId: "ACCOUNT-DVS" });
  await other.save({ accessToken: "other-access", refreshToken: "other-refresh", expiresAt: Date.now() + 3600_000, jobberAccountId: "ACCOUNT-OTHER" });
  assert.equal((await dvs.load()).refreshToken, "dvs-refresh");
  assert.equal((await other.load()).refreshToken, "other-refresh");
  const rows = await db.query("select tenant_id, jobber_account_id, refresh_token from bob.jobber_connections order by tenant_id");
  assert.equal(rows.length, 2);
  assert.equal(rows[0].refresh_token.includes("dvs-refresh"), false);
  assert.equal(rows[1].refresh_token.includes("other-refresh"), false);
  await other.clear();
  assert.equal((await dvs.load()).refreshToken, "dvs-refresh");
  assert.equal(await other.load(), null);
});

test("refresh lock is per Jobber account so two accounts do not block each other", async (t) => {
  const { db, store } = await withDb(t);
  await db.query(
    `insert into bob.tenants (id, slug, name, timezone, default_region, default_country, branding, embed_origins, booking_report_email, settings, created, updated)
     values (2, 'other', 'Other Co', 'America/Denver', 'CO', 'US', '{}'::jsonb, '{}', 'other@example.test', '{}'::jsonb, 1, 1)`,
  );
  const expired = Math.floor(Date.now() / 1000) - 10;
  const fresh = Math.floor(Date.now() / 1000) + 3600;
  const dvsTokens = tokenStoreFor(store, "chatdaddy_jobber_tokens", { env: envWithKey, tenantId: 1, jobberAccountId: "ACCOUNT-DVS" });
  const otherTokens = tokenStoreFor(store, "chatdaddy_jobber_tokens", { env: envWithKey, tenantId: 2, jobberAccountId: "ACCOUNT-OTHER" });
  await dvsTokens.save({ accessToken: jwt(expired), refreshToken: "dvs-refresh", expiresAt: Date.now() - 1000, jobberAccountId: "ACCOUNT-DVS" });
  await otherTokens.save({ accessToken: jwt(expired), refreshToken: "other-refresh", expiresAt: Date.now() - 1000, jobberAccountId: "ACCOUNT-OTHER" });

  let dvsStarted = 0, otherStarted = 0, releaseDvs;
  const dvsGate = new Promise((resolve) => { releaseDvs = resolve; });
  const fetchImpl = async (url, init) => {
    const body = String(init.body);
    if (String(url).includes("/oauth/token")) {
      if (body.includes("dvs-refresh")) {
        dvsStarted += 1;
        await dvsGate;
        return new Response(JSON.stringify({ access_token: jwt(fresh), refresh_token: "dvs-refresh-2", expires_in: 3600 }), { status: 200 });
      }
      if (body.includes("other-refresh")) {
        otherStarted += 1;
        return new Response(JSON.stringify({ access_token: jwt(fresh), refresh_token: "other-refresh-2", expires_in: 3600 }), { status: 200 });
      }
      throw new Error(`unexpected token refresh: ${body}`);
    }
    return new Response(JSON.stringify({ data: { account: { id: "ACCOUNT", name: "Co" } } }), { status: 200 });
  };
  const jobberEnv = { ...envWithKey, JOBBER_CLIENT_ID: "a", JOBBER_CLIENT_SECRET: "b", JOBBER_REDIRECT_URI: "https://x/api/jobber/callback" };
  const dvs = createJobber({ store, env: jobberEnv, fetchImpl, tenantId: 1, jobberAccountId: "ACCOUNT-DVS", tokens: dvsTokens });
  const other = createJobber({ store, env: jobberEnv, fetchImpl, tenantId: 2, jobberAccountId: "ACCOUNT-OTHER", tokens: otherTokens });

  const dvsRefresh = dvs.gql("query BobAccountIdentity { account { id name } }").catch((error) => error);
  await new Promise((r) => setTimeout(r, 30));
  await other.gql("query BobAccountIdentity { account { id name } }");
  assert.equal(otherStarted, 1, "the other account refreshes while DVS holds its own lock");
  releaseDvs();
  await dvsRefresh;
  assert.equal(dvsStarted, 1);
  assert.equal((await dvsTokens.load()).refreshToken, "dvs-refresh-2");
  assert.equal((await otherTokens.load()).refreshToken, "other-refresh-2");
});

test("concurrent refreshes of the same account share one rotation", async (t) => {
  const { store } = await withDb(t);
  const expired = Math.floor(Date.now() / 1000) - 10;
  const fresh = Math.floor(Date.now() / 1000) + 3600;
  const tokens = tokenStoreFor(store, "chatdaddy_jobber_tokens", { env: envWithKey, tenantId: 1, jobberAccountId: "ACCOUNT-DVS" });
  await tokens.save({ accessToken: jwt(expired), refreshToken: "same-refresh", expiresAt: Date.now() - 1000, jobberAccountId: "ACCOUNT-DVS" });
  let refreshes = 0;
  const fetchImpl = async (url, init) => {
    if (String(url).includes("/oauth/token")) {
      refreshes += 1;
      await new Promise((r) => setTimeout(r, 40));
      return new Response(JSON.stringify({ access_token: jwt(fresh), refresh_token: "same-refresh-2", expires_in: 3600 }), { status: 200 });
    }
    return new Response(JSON.stringify({ data: { account: { id: "ACCOUNT-DVS", name: "DVS" } } }), { status: 200 });
  };
  const jobberEnv = { ...envWithKey, JOBBER_CLIENT_ID: "a", JOBBER_CLIENT_SECRET: "b", JOBBER_REDIRECT_URI: "https://x/api/jobber/callback" };
  const a = createJobber({ store, env: jobberEnv, fetchImpl, tenantId: 1, jobberAccountId: "ACCOUNT-DVS", tokens });
  const b = createJobber({ store, env: jobberEnv, fetchImpl, tenantId: 1, jobberAccountId: "ACCOUNT-DVS", tokens });
  await Promise.all([
    a.gql("query BobAccountIdentity { account { id name } }"),
    b.gql("query BobAccountIdentity { account { id name } }"),
  ]);
  assert.equal(refreshes, 1);
  assert.equal((await tokens.load()).refreshToken, "same-refresh-2");
});

test("tenant_id backfill is idempotent and stamps existing DVS rows", async (t) => {
  const { db, store } = await withDb(t);
  await db.query("insert into bob.kv(key,value,expires) values('wave1-probe','1'::jsonb,null)");
  await db.query("update bob.kv set tenant_id=null where key='wave1-probe'").catch(() => {});
  // tenant_id is already NOT NULL; simulate a leftover null by checking the backfill statement is safe to re-run.
  assert.equal(await backfillTenantIds(db), true);
  assert.equal(await backfillTenantIds(db), true);
  const [row] = await db.query("select tenant_id from bob.kv where key='wave1-probe'");
  assert.equal(Number(row.tenant_id), 1);
  await store.set("config", { ...DEFAULT_CONFIG, businessName: "Dryer Vent Squad West Valley" });
  const tenant = await loadTenant(db);
  assert.equal(tenant.settings.businessName, "Dryer Vent Squad West Valley");
});

test("DVS booking flow stays unchanged after the tenant schema is present", async (t) => {
  const h = await harness(t);
  const booked = await h.book("cleaning");
  assert.equal(booked.status, 201, JSON.stringify(booked.data));
  const [appt] = await h.store.appointments();
  assert.equal(appt.status, "confirmed");
  const tenant = await loadTenant(h.db);
  assert.equal(tenant.timezone, "America/Phoenix");
  assert.equal(tenant.default_region, "AZ");
  const [row] = await h.db.query("select tenant_id from bob.appointments where id=$1", [appt.id]);
  assert.equal(Number(row.tenant_id), 1);
});

test("DVS refresh lock stays the legacy global key; other accounts lock per Jobber account", () => {
  assert.equal(jobberRefreshLockKey({ tenantId: 1, jobberAccountId: "ACCOUNT-DVS" }), "jobber-refresh");
  assert.equal(jobberRefreshLockKey({ tenantId: 1, legacy: true }), "jobber-refresh");
  assert.equal(lockKeyFromSchema({ tenantId: 1, jobberAccountId: "legacy-tenant-1" }), "jobber-refresh");
  assert.equal(jobberRefreshLockKey({ tenantId: 2, jobberAccountId: "ACCOUNT-OTHER" }), "jobber-refresh:ACCOUNT-OTHER");
});

test("an old-path DVS refresh and a new-path DVS refresh serialize on the legacy lock", async (t) => {
  const { db, store } = await withDb(t);
  const expired = Math.floor(Date.now() / 1000) - 10;
  const fresh = Math.floor(Date.now() / 1000) + 3600;
  await db.query(
    "insert into public.chatdaddy_jobber_tokens(id,access_token,refresh_token,expires_at) values(1,$1,'dvs-refresh',now()-interval '1 minute')",
    [jwt(expired)],
  );
  await store.kvSet("jobber:account", { id: "ACCOUNT-DVS", name: "Dryer Vent Squad West Valley" });
  await backfillJobberConnection(db, { env: envWithKey });

  let refreshes = 0, releaseFirst;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  const fetchImpl = async (url, init) => {
    if (String(url).includes("/oauth/token")) {
      refreshes += 1;
      if (refreshes === 1) await firstGate;
      const refreshToken = new URLSearchParams(String(init.body)).get("refresh_token");
      if (refreshToken !== "dvs-refresh" && refreshToken !== "dvs-refresh-2") {
        throw new Error(`refresh used an unexpected token: ${refreshToken}`);
      }
      if (refreshes > 1 && refreshToken === "dvs-refresh") {
        throw new Error("second refresh reused the spent DVS refresh token");
      }
      return new Response(JSON.stringify({ access_token: jwt(fresh), refresh_token: "dvs-refresh-2", expires_in: 3600 }), { status: 200 });
    }
    return new Response(JSON.stringify({ data: { account: { id: "ACCOUNT-DVS", name: "Dryer Vent Squad West Valley" } } }), { status: 200 });
  };
  const oldEnv = { JOBBER_CLIENT_ID: "a", JOBBER_CLIENT_SECRET: "b", JOBBER_REDIRECT_URI: "https://x/api/jobber/callback" };
  const newEnv = { ...oldEnv, ...envWithKey };
  const oldPath = createJobber({ store, env: oldEnv, fetchImpl });
  const newPath = createJobber({ store, env: newEnv, fetchImpl, tenantId: 1 });

  const first = oldPath.gql("query BobAccountIdentity { account { id name } }");
  await new Promise((r) => setTimeout(r, 40));
  const second = newPath.gql("query BobAccountIdentity { account { id name } }");
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(refreshes, 1, "the new path waits on the same DVS lock the old path holds");
  releaseFirst();
  await Promise.all([first, second]);
  assert.equal(refreshes, 1);
  const [legacy] = await db.query("select refresh_token from public.chatdaddy_jobber_tokens where id=1");
  assert.equal(legacy.refresh_token, "dvs-refresh-2");
  const loaded = await tokenStoreFor(store, "chatdaddy_jobber_tokens", { env: envWithKey }).load();
  assert.equal(loaded.refreshToken, "dvs-refresh-2");
});

test("the first DVS token fetch replaces the sentinel account id so APP_DISCONNECT matches", async (t) => {
  const { db, store } = await withDb(t);
  const fresh = Math.floor(Date.now() / 1000) + 3600;
  await db.query(
    "insert into public.chatdaddy_jobber_tokens(id,access_token,refresh_token,expires_at) values(1,$1,'dvs-refresh',now()+interval '1 hour')",
    [jwt(fresh)],
  );
  await backfillJobberConnection(db, { env: envWithKey });
  const [before] = await db.query("select jobber_account_id from bob.jobber_connections where tenant_id=1");
  assert.equal(before.jobber_account_id, "legacy-tenant-1");
  assert.equal(await findConnectionByJobberAccountId(db, "ACCOUNT-DVS"), null);

  const fetchImpl = async (url) => {
    if (String(url).includes("/oauth/token")) throw new Error("token refresh should not run");
    return new Response(JSON.stringify({ data: { account: { id: "ACCOUNT-DVS", name: "Dryer Vent Squad West Valley" } } }), { status: 200 });
  };
  const jobber = createJobber({
    store,
    env: { ...envWithKey, JOBBER_CLIENT_ID: "a", JOBBER_CLIENT_SECRET: "b", JOBBER_REDIRECT_URI: "https://x/api/jobber/callback" },
    fetchImpl,
  });
  assert.deepEqual(await jobber.connectedAccount(), { id: "ACCOUNT-DVS", name: "Dryer Vent Squad West Valley" });
  const [after] = await db.query("select jobber_account_id, account_name from bob.jobber_connections where tenant_id=1");
  assert.equal(after.jobber_account_id, "ACCOUNT-DVS");
  assert.equal(after.account_name, "Dryer Vent Squad West Valley");
  assert.deepEqual(await jobber.connectedAccount(), { id: "ACCOUNT-DVS", name: "Dryer Vent Squad West Valley" });
  const matched = await findConnectionByJobberAccountId(db, "ACCOUNT-DVS");
  assert.equal(matched.tenant_id, 1);
  assert.equal(matched.jobber_account_id, "ACCOUNT-DVS");
  const disconnect = { topic: "APP_DISCONNECT", accountId: "ACCOUNT-DVS" };
  assert.equal((await findConnectionByJobberAccountId(db, disconnect.accountId)).tenant_id, 1);
});

test("kv jobber:account can replace the sentinel without waiting for a live Jobber call", async (t) => {
  const { db, store } = await withDb(t);
  await db.query("insert into public.chatdaddy_jobber_tokens(id,access_token,refresh_token,expires_at) values(1,'a','r',now()+interval '1 hour')");
  await backfillJobberConnection(db, { env: envWithKey });
  await store.kvSet("jobber:account", { id: "ACCOUNT-DVS", name: "Dryer Vent Squad West Valley" });
  const first = await replaceSentinelJobberAccount(db);
  assert.equal(first.updated, true);
  const second = await replaceSentinelJobberAccount(db);
  assert.equal(second.reason, "already_bound");
  assert.equal((await findConnectionByJobberAccountId(db, "ACCOUNT-DVS")).tenant_id, 1);
});

async function cutoverConnectedAccountRace(t) {
  const { db, store } = await withDb(t);
  const expired = Math.floor(Date.now() / 1000) - 10;
  const fresh = Math.floor(Date.now() / 1000) + 3600;
  await db.query(
    "insert into public.chatdaddy_jobber_tokens(id,access_token,refresh_token,expires_at) values(1,$1,'dvs-refresh',now()-interval '1 minute')",
    [jwt(expired)],
  );
  await backfillJobberConnection(db, { env: envWithKey });
  const [before] = await db.query("select jobber_account_id from bob.jobber_connections where tenant_id=1");
  assert.equal(before.jobber_account_id, "legacy-tenant-1");
  assert.equal(await store.kvGet("jobber:account"), null);

  let refreshes = 0, releaseFirst;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  const fetchImpl = async (url, init) => {
    if (String(url).includes("/oauth/token")) {
      refreshes += 1;
      if (refreshes === 1) await firstGate;
      const refreshToken = new URLSearchParams(String(init.body)).get("refresh_token");
      if (refreshes > 1 && refreshToken === "dvs-refresh") {
        throw new Error("second refresh reused the spent DVS refresh token");
      }
      return new Response(JSON.stringify({ access_token: jwt(fresh), refresh_token: "dvs-refresh-2", expires_in: 3600 }), { status: 200 });
    }
    return new Response(JSON.stringify({ data: { account: { id: "ACCOUNT-DVS", name: "Dryer Vent Squad West Valley" } } }), { status: 200 });
  };
  const oldEnv = { JOBBER_CLIENT_ID: "a", JOBBER_CLIENT_SECRET: "b", JOBBER_REDIRECT_URI: "https://x/api/jobber/callback" };
  const newTokens = tokenStoreFor(store, "chatdaddy_jobber_tokens", { env: envWithKey, tenantId: 1 });
  const oldPath = createJobber({ store, env: oldEnv, fetchImpl });
  const newPath = createJobber({ store, env: { ...oldEnv, ...envWithKey }, fetchImpl, tenantId: 1, tokens: newTokens });

  const first = oldPath.connectedAccount();
  await new Promise((r) => setTimeout(r, 40));
  const second = newPath.connectedAccount();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(refreshes, 1, "the new path waits on the same DVS lock the old path holds");
  releaseFirst();
  const [oldAccount, newAccount] = await Promise.all([first, second]);
  assert.equal(refreshes, 1);
  assert.deepEqual(oldAccount, { id: "ACCOUNT-DVS", name: "Dryer Vent Squad West Valley" });
  assert.deepEqual(newAccount, { id: "ACCOUNT-DVS", name: "Dryer Vent Squad West Valley" });
  const [legacy] = await db.query("select refresh_token from public.chatdaddy_jobber_tokens where id=1");
  assert.equal(legacy.refresh_token, "dvs-refresh-2");
  const loaded = await newTokens.load();
  assert.equal(loaded.refreshToken, "dvs-refresh-2");
  assert.equal(loaded.accessToken, jwt(fresh));
}

test("QA cutover: concurrent connectedAccount calls refresh DVS once while the sentinel is in place", async (t) => {
  await cutoverConnectedAccountRace(t);
});

test("QA cutover: bindAccount after a legacy refresh does not cause a second DVS refresh", async (t) => {
  const { db, store } = await withDb(t);
  const expired = Math.floor(Date.now() / 1000) - 10;
  const fresh = Math.floor(Date.now() / 1000) + 3600;
  await db.query(
    "insert into public.chatdaddy_jobber_tokens(id,access_token,refresh_token,expires_at) values(1,$1,'dvs-refresh',now()-interval '1 minute')",
    [jwt(expired)],
  );
  await backfillJobberConnection(db, { env: envWithKey });
  const [before] = await db.query("select updated_at from bob.jobber_connections where tenant_id=1");
  await db.query(
    "update public.chatdaddy_jobber_tokens set access_token=$1, refresh_token='dvs-refresh-2', expires_at=now()+interval '1 hour', updated_at=now() where id=1",
    [jwt(fresh)],
  );
  const tokens = tokenStoreFor(store, "chatdaddy_jobber_tokens", { env: envWithKey, tenantId: 1 });
  await tokens.bindAccount({ id: "ACCOUNT-DVS", name: "Dryer Vent Squad West Valley" });
  const [afterBind] = await db.query("select jobber_account_id, updated_at from bob.jobber_connections where tenant_id=1");
  assert.equal(afterBind.jobber_account_id, "ACCOUNT-DVS");
  assert.equal(new Date(afterBind.updated_at).getTime(), new Date(before.updated_at).getTime(), "account bind must not move token savedAt");
  let refreshes = 0;
  const jobber = createJobber({
    store,
    env: { ...envWithKey, JOBBER_CLIENT_ID: "a", JOBBER_CLIENT_SECRET: "b", JOBBER_REDIRECT_URI: "https://x/api/jobber/callback" },
    tokens,
    fetchImpl: async (url) => {
      if (String(url).includes("/oauth/token")) {
        refreshes += 1;
        throw new Error("bindAccount must not hide the rotated legacy token");
      }
      return new Response(JSON.stringify({ data: { account: { id: "ACCOUNT-DVS", name: "Dryer Vent Squad West Valley" } } }), { status: 200 });
    },
  });
  assert.deepEqual(await jobber.connectedAccount(), { id: "ACCOUNT-DVS", name: "Dryer Vent Squad West Valley" });
  assert.equal(refreshes, 0);
  const loaded = await tokens.load();
  assert.equal(loaded.refreshToken, "dvs-refresh-2");
  assert.equal(loaded.accessToken, jwt(fresh));
});

test("tenant-1 encrypted tokens load when the legacy id=1 row is absent", async (t) => {
  const { db, store } = await withDb(t);
  const fresh = Math.floor(Date.now() / 1000) + 3600;
  const tokens = tokenStoreFor(store, "chatdaddy_jobber_tokens", { env: envWithKey, tenantId: 1 });
  await tokens.save({ accessToken: jwt(fresh), refreshToken: "tenant-refresh", expiresAt: Date.now() + 3600_000, jobberAccountId: "ACCOUNT-DVS" });
  await db.query("delete from public.chatdaddy_jobber_tokens where id=1");
  const loaded = await tokens.load();
  assert.equal(loaded.refreshToken, "tenant-refresh");
  assert.equal(loaded.accessToken, jwt(fresh));
  let refreshes = 0;
  const jobber = createJobber({
    store,
    env: { ...envWithKey, JOBBER_CLIENT_ID: "a", JOBBER_CLIENT_SECRET: "b", JOBBER_REDIRECT_URI: "https://x/api/jobber/callback" },
    tokens,
    fetchImpl: async (url) => {
      if (String(url).includes("/oauth/token")) {
        refreshes += 1;
        throw new Error("unexpired tenant tokens must not refresh");
      }
      return new Response(JSON.stringify({ data: { account: { id: "ACCOUNT-DVS", name: "Dryer Vent Squad West Valley" } } }), { status: 200 });
    },
  });
  assert.equal(await jobber.connected(), true);
  assert.deepEqual(await jobber.connectedAccount(), { id: "ACCOUNT-DVS", name: "Dryer Vent Squad West Valley" });
  assert.equal(refreshes, 0);
});

test("maintenance token refresh on the encrypted store is not aborted once sent and persists rotated tokens", async (t) => {
  const { db, store } = await withDb(t);
  const expired = Math.floor(Date.now() / 1000) - 10;
  const tokens = tokenStoreFor(store, "chatdaddy_jobber_tokens", { env: envWithKey, tenantId: 1 });
  await tokens.save({ accessToken: jwt(expired), refreshToken: "old-refresh", expiresAt: Date.now() - 1000, jobberAccountId: "ACCOUNT-DVS" });
  let refreshAborted = false, refreshSignal = "unset", refreshStarted;
  const began = new Promise((resolve) => { refreshStarted = resolve; });
  const jobber = createJobber({
    store,
    env: { ...envWithKey, JOBBER_CLIENT_ID: "a", JOBBER_CLIENT_SECRET: "b", JOBBER_REDIRECT_URI: "https://x/api/jobber/callback" },
    tokens,
    fetchImpl: async (url, init) => {
      if (String(url).includes("/oauth/token")) {
        refreshSignal = init.signal;
        refreshStarted();
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 800);
          init.signal?.addEventListener("abort", () => {
            refreshAborted = true;
            clearTimeout(timer);
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          }, { once: true });
        });
        return new Response(JSON.stringify({ access_token: "new-access", refresh_token: "new-refresh", expires_in: 3600 }), { status: 200 });
      }
      return new Response(JSON.stringify({ data: { account: { id: "ACCOUNT-DVS", name: "Dryer Vent Squad West Valley" } } }), { status: 200 });
    },
  });
  const deadline = createMaintenanceDeadline({ budgetMs: 300 });
  const running = withMaintenanceDeadline(deadline, () => jobber.accountIdentity());
  await Promise.race([
    began,
    new Promise((_, reject) => setTimeout(() => reject(new Error("maintenance refresh never started")), 2000)),
  ]);
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(deadline.expired(), true);
  await running.catch(() => {});
  deadline.dispose();
  assert.equal(refreshSignal, undefined, "maintenance token refresh must not attach an abort signal");
  assert.equal(refreshAborted, false);
  const loaded = await tokens.load();
  assert.equal(loaded.accessToken, "new-access");
  assert.equal(loaded.refreshToken, "new-refresh");
  const [row] = await db.query("select access_token, refresh_token from bob.jobber_connections where tenant_id=1");
  assert.equal(isEncryptedJobberToken(row.access_token), true);
  assert.equal(isEncryptedJobberToken(row.refresh_token), true);
  assert.equal(String(row.refresh_token).includes("new-refresh"), false);
  const key = jobberTokenEncryptionKey(envWithKey);
  assert.equal(decryptJobberToken(row.refresh_token, key), "new-refresh");
});

test("non-maintenance refresh and code exchange on the encrypted store time out at 20s", async (t) => {
  const { store } = await withDb(t);
  const expired = Math.floor(Date.now() / 1000) - 10;
  const tokens = tokenStoreFor(store, "chatdaddy_jobber_tokens", { env: envWithKey, tenantId: 1 });
  await tokens.save({ accessToken: jwt(expired), refreshToken: "old-refresh", expiresAt: Date.now() - 1000, jobberAccountId: "ACCOUNT-DVS" });
  const timeouts = [];
  const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
  AbortSignal.timeout = (ms) => {
    timeouts.push(ms);
    return originalTimeout(ms);
  };
  t.after(() => { AbortSignal.timeout = originalTimeout; });
  const tokenSignals = [];
  const jobber = createJobber({
    store,
    env: { ...envWithKey, JOBBER_CLIENT_ID: "a", JOBBER_CLIENT_SECRET: "b", JOBBER_REDIRECT_URI: "https://x/api/jobber/callback" },
    tokens,
    fetchImpl: async (url, init) => {
      if (String(url).includes("/oauth/token")) {
        tokenSignals.push(init.signal);
        const body = String(init.body);
        const refresh = body.includes("grant_type=refresh_token");
        return new Response(JSON.stringify({
          access_token: refresh ? "refreshed-access" : "exchanged-access",
          refresh_token: refresh ? "refreshed-refresh" : "exchanged-refresh",
          expires_in: 3600,
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ data: { account: { id: "ACCOUNT-DVS", name: "Dryer Vent Squad West Valley" } } }), { status: 200 });
    },
  });
  await jobber.accountIdentity();
  await jobber.exchangeCode("code-1");
  assert.equal(tokenSignals.length, 2);
  assert.equal(tokenSignals.every((signal) => signal instanceof AbortSignal), true);
  assert.equal(timeouts.filter((ms) => ms === 20_000).length >= 2, true);
  const loaded = await tokens.load();
  assert.equal(loaded.refreshToken, "exchanged-refresh");
});

test("TENANT_SCHEMA_SQL can be applied twice on a database that already has the Wave 1 tables", async (t) => {
  const db = await createPgliteDb();
  t.after(() => db.close());
  await db.exec(TENANT_SCHEMA_SQL);
  await db.exec(TENANT_SCHEMA_SQL);
  assert.equal((await db.query("select count(*)::int as n from bob.tenants"))[0].n, 1);
});

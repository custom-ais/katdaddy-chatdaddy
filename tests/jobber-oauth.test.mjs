import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHash } from "node:crypto";
import { createPgliteDb } from "../server/db.mjs";
import { createStore } from "../server/store.mjs";
import { createBobHandler } from "../server/app.mjs";
import { createJobber } from "../server/jobber.mjs";
import { createScheduler } from "../server/schedule.mjs";
import { generateCodeVerifier, codeChallengeS256, isCodeVerifier } from "../server/jobber-pkce.mjs";
import { fakeGeo, fakeTwilio, harness, approved } from "./helpers.mjs";

const RFC_VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const RFC_CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";

function cookiePair(response, name) {
  return (response.headers.getSetCookie?.() || []).map((value) => value.split(";")[0]).find((value) => value.startsWith(`${name}=`)) || "";
}

function joinCookies(...parts) {
  return parts.filter(Boolean).join("; ");
}

test("PKCE S256 matches the RFC 7636 appendix B test vector", () => {
  assert.equal(codeChallengeS256(RFC_VERIFIER), RFC_CHALLENGE);
  assert.equal(createHash("sha256").update(RFC_VERIFIER, "ascii").digest("base64url"), RFC_CHALLENGE);
  const generated = generateCodeVerifier();
  assert.equal(isCodeVerifier(generated), true);
  assert.ok(generated.length >= 43 && generated.length <= 128);
  assert.equal(codeChallengeS256(generated), createHash("sha256").update(generated, "ascii").digest("base64url"));
});

test("OAuth start stores a verifier, sets a signed cookie, and sends an S256 challenge", async (t) => {
  const h = await harness(t, { jobber: { connected: false } });
  const cookie = await h.login();
  const start = await h.call("/api/jobber/oauth/start", { cookie });
  assert.equal(start.status, 302);
  const location = new URL(start.headers.get("location"));
  assert.equal(location.origin + location.pathname, "https://api.getjobber.com/api/oauth/authorize");
  assert.equal(location.searchParams.get("code_challenge_method"), "S256");
  const state = location.searchParams.get("state");
  const challenge = location.searchParams.get("code_challenge");
  const saved = await h.store.kvGet(`jobber:state:${state}`);
  assert.equal(isCodeVerifier(saved.codeVerifier), true);
  assert.equal(challenge, codeChallengeS256(saved.codeVerifier));
  const setCookie = (start.headers.getSetCookie?.() || []).find((value) => value.startsWith("jobber_oauth="));
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Lax/);
  assert.match(setCookie, /Path=\/api\/jobber/);
  assert.doesNotMatch(setCookie, new RegExp(saved.codeVerifier));
  assert.equal(location.searchParams.has("code_verifier"), false);
});

test("unauthenticated OAuth start still returns the admin to settings", async (t) => {
  const h = await harness(t);
  const start = await h.call("/api/jobber/oauth/start");
  assert.equal(start.status, 302);
  assert.equal(start.headers.get("location"), "/admin?tab=settings");
});

async function oauthServer(t, { env: envOpts = {}, accountId = "ACCOUNT-TEST", accountName = "Test Company" } = {}) {
  const tokenCalls = [];
  const db = await createPgliteDb();
  const store = createStore(db);
  await store.init();
  await store.set("config", structuredClone(approved));
  const env = {
    ADMIN_PASSWORD: "chatdaddy-office-password",
    JOBBER_CLIENT_ID: "fake-jobber-client",
    JOBBER_CLIENT_SECRET: "fake-jobber-client-secret",
    JOBBER_REDIRECT_URI: "https://example.test/api/jobber/callback",
    BOOKING_REPORT_EMAIL: "off",
    ...envOpts,
  };
  const fetchImpl = async (url, init) => {
    tokenCalls.push({ url: String(url), body: String(init?.body || ""), signal: init?.signal });
    if (String(url).endsWith("/api/oauth/token")) {
      return new Response(JSON.stringify({ access_token: "header.payload.sig", refresh_token: "refresh-one", expires_in: 3600 }), { status: 200 });
    }
    if (String(url).includes("/api/graphql")) {
      return new Response(JSON.stringify({ data: { account: { id: accountId, name: accountName } } }), { status: 200 });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  const jobber = createJobber({ store, env, fetchImpl });
  const geo = fakeGeo();
  const twilio = fakeTwilio();
  const scheduler = createScheduler({ store, jobber, geo });
  const handle = createBobHandler({ store, jobber, geo, scheduler, twilio, env });
  const server = http.createServer((req, res) => handle(req, res));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await db.close().catch(() => {});
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, { method = "GET", body, cookie } = {}) => {
    const response = await fetch(origin + path, {
      method,
      redirect: "manual",
      headers: {
        "Content-Type": "application/json",
        "X-BOB-Request": "1",
        Origin: origin,
        ...(cookie ? { Cookie: cookie } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, headers: response.headers, data: await response.text() };
  };
  const login = await call("/api/admin/login", { method: "POST", body: { password: env.ADMIN_PASSWORD } });
  assert.equal(login.status, 200);
  const adminCookie = cookiePair(login, "bob_admin");
  return { call, store, db, tokenCalls, adminCookie, jobber };
}

test("missing or mismatched state bounces to start without calling the token endpoint", async (t) => {
  const h = await oauthServer(t);
  const missing = await h.call("/api/jobber/callback?code=marketplace-code");
  assert.equal(missing.status, 302);
  assert.equal(missing.headers.get("location"), "/api/jobber/oauth/start");
  const mismatch = await h.call("/api/jobber/callback?code=marketplace-code&state=not-ours");
  assert.equal(mismatch.status, 302);
  assert.equal(mismatch.headers.get("location"), "/api/jobber/oauth/start");
  assert.equal(h.tokenCalls.length, 0);
  assert.equal(h.tokenCalls.some((call) => call.url.includes("/oauth/token")), false);
});

test("replayed state is rejected and the happy path sends the PKCE verifier", async (t) => {
  const h = await oauthServer(t);
  const start = await h.call("/api/admin/jobber/connect", { cookie: h.adminCookie });
  assert.equal(start.status, 302);
  const location = new URL(start.headers.get("location"));
  const state = location.searchParams.get("state");
  const oauthCookie = cookiePair(start, "jobber_oauth");
  const saved = await h.store.kvGet(`jobber:state:${state}`);
  assert.equal(location.searchParams.get("code_challenge"), codeChallengeS256(saved.codeVerifier));

  const connected = await h.call(`/api/jobber/callback?code=auth-code-1&state=${encodeURIComponent(state)}`, {
    cookie: joinCookies(h.adminCookie, oauthCookie),
  });
  assert.equal(connected.status, 302);
  assert.match(connected.headers.get("location"), /jobber=connected/);
  const tokenEndpointCalls = h.tokenCalls.filter((call) => call.url.includes("/oauth/token"));
  assert.equal(tokenEndpointCalls.length, 1);
  const body = new URLSearchParams(tokenEndpointCalls[0].body);
  assert.equal(tokenEndpointCalls[0].url, "https://api.getjobber.com/api/oauth/token");
  assert.equal(body.get("grant_type"), "authorization_code");
  assert.equal(body.get("code"), "auth-code-1");
  assert.equal(body.get("code_verifier"), saved.codeVerifier);
  assert.equal(body.get("redirect_uri"), "https://example.test/api/jobber/callback");
  assert.equal(await h.store.kvGet(`jobber:state:${state}`), null);

  const replay = await h.call(`/api/jobber/callback?code=auth-code-1&state=${encodeURIComponent(state)}`, {
    cookie: joinCookies(h.adminCookie, oauthCookie),
  });
  assert.equal(replay.status, 302);
  assert.match(replay.headers.get("location"), /jobber=failed/);
  assert.equal(h.tokenCalls.filter((call) => call.url.includes("/oauth/token")).length, 1, "replayed state must not call the token endpoint again");
});

test("PKCE connect for DVS binds the real account id and stores encrypted tenant tokens", async (t) => {
  const h = await oauthServer(t, {
    env: { JOBBER_TOKEN_ENCRYPTION_KEY: "a".repeat(64) },
    accountId: "ACCOUNT-DVS",
    accountName: "Dryer Vent Squad West Valley",
  });
  await h.db.exec(`create table if not exists public.chatdaddy_jobber_tokens (id smallint primary key default 1 check (id = 1), access_token text not null, refresh_token text not null, expires_at timestamptz, updated_at timestamptz not null default now())`);
  const start = await h.call("/api/admin/jobber/connect", { cookie: h.adminCookie });
  assert.equal(start.status, 302);
  const location = new URL(start.headers.get("location"));
  const state = location.searchParams.get("state");
  const oauthCookie = cookiePair(start, "jobber_oauth");
  const saved = await h.store.kvGet(`jobber:state:${state}`);
  assert.equal(location.searchParams.get("code_challenge"), codeChallengeS256(saved.codeVerifier));

  const connected = await h.call(`/api/jobber/callback?code=auth-code-dvs&state=${encodeURIComponent(state)}`, {
    cookie: joinCookies(h.adminCookie, oauthCookie),
  });
  assert.equal(connected.status, 302);
  assert.match(connected.headers.get("location"), /jobber=connected/);
  const tokenEndpointCalls = h.tokenCalls.filter((call) => call.url.includes("/oauth/token"));
  assert.equal(tokenEndpointCalls.length, 1);
  assert.equal(new URLSearchParams(tokenEndpointCalls[0].body).get("code_verifier"), saved.codeVerifier);

  const [connection] = await h.db.query("select tenant_id, jobber_account_id, account_name, access_token, refresh_token from bob.jobber_connections where tenant_id=1");
  assert.equal(Number(connection.tenant_id), 1);
  assert.equal(connection.jobber_account_id, "ACCOUNT-DVS");
  assert.equal(connection.account_name, "Dryer Vent Squad West Valley");
  assert.match(connection.access_token, /^enc:v1:/);
  assert.match(connection.refresh_token, /^enc:v1:/);
  assert.equal(connection.access_token.includes("header.payload.sig"), false);
  assert.equal(connection.refresh_token.includes("refresh-one"), false);
  assert.equal(await h.store.kvGet("jobber:tokens"), null);
});

test("PKCE code exchange uses the 20s abort", async (t) => {
  const timeouts = [];
  const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
  AbortSignal.timeout = (ms) => {
    timeouts.push(ms);
    return originalTimeout(ms);
  };
  t.after(() => { AbortSignal.timeout = originalTimeout; });
  const h = await oauthServer(t);
  const start = await h.call("/api/admin/jobber/connect", { cookie: h.adminCookie });
  assert.equal(start.status, 302);
  const location = new URL(start.headers.get("location"));
  const state = location.searchParams.get("state");
  const oauthCookie = cookiePair(start, "jobber_oauth");
  const saved = await h.store.kvGet(`jobber:state:${state}`);

  const connected = await h.call(`/api/jobber/callback?code=auth-code-pkce&state=${encodeURIComponent(state)}`, {
    cookie: joinCookies(h.adminCookie, oauthCookie),
  });
  assert.equal(connected.status, 302);
  assert.match(connected.headers.get("location"), /jobber=connected/);
  const tokenEndpointCalls = h.tokenCalls.filter((call) => call.url.includes("/oauth/token"));
  assert.equal(tokenEndpointCalls.length, 1);
  assert.equal(new URLSearchParams(tokenEndpointCalls[0].body).get("code_verifier"), saved.codeVerifier);
  assert.equal(tokenEndpointCalls[0].signal instanceof AbortSignal, true);
  assert.equal(timeouts.includes(20_000), true);
});

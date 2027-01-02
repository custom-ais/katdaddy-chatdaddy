import test from "node:test";
import assert from "node:assert/strict";
import { ensureJobberCancellationSubscriptions as ensure } from "../server/jobber-subscriptions.mjs";

const origin = "https://katdaddy-bookingbot.vercel.app";
const url = origin + "/api/jobber/webhook";
const sub = (topic, endpoint = url) => ({ id: "id-" + topic, topic, url: endpoint, attachedTo: { __typename: "Account", id: "A" }, createdBy: { __typename: "Application" } });
function fixture(initial = []) {
  const subscriptions = [...initial], kv = new Map(), calls = [];
  let leased = false;
  const options = {
    env: { VERCEL: "1", VERCEL_ENV: "production" }, expectedOrigin: origin, clock: () => Date.parse("2026-12-02T20:00:00Z"),
    connectedAccount: async () => ({ id: "A" }),
    store: {
      acquireLease: async () => { if (leased) return false; leased = true; return true; },
      releaseLease: async () => { leased = false; },
      kvGet: key => kv.get(key), kvSet: (key, value) => kv.set(key, value),
    },
    gql: async (query, vars) => {
      if (query.startsWith("query ")) {
        calls.push("list");
        return { account: { id: "A" }, webhookSubscriptions: { nodes: subscriptions, pageInfo: { hasNextPage: false } } };
      }
      assert.match(query, /^mutation BobCreateCancellationSubscription/);
      assert.equal(vars.input.url, url);
      const entry = sub(vars.input.topic);
      calls.push(entry.topic);
      subscriptions.push(entry);
      return { webhookSubscriptionCreate: { webhookSubscription: entry, userErrors: [] } };
    },
  };
  return { options, calls, subscriptions };
}

test("production reuses exact matches, leaves other subscriptions intact and updates once per Arizona day", async () => {
  const other = sub("JOB_DESTROY", "https://different.example/hook");
  const { options, calls, subscriptions } = fixture([other, sub("VISIT_DESTROY"), sub("UNRELATED")]);
  assert.deepEqual(await ensure(options), { status: "ready", created: ["JOB_DESTROY", "JOB_CLOSED", "VISIT_UPDATE", "VISIT_COMPLETE", "JOB_UPDATE", "INVOICE_CREATE", "INVOICE_UPDATE", "INVOICE_DESTROY", "APP_DISCONNECT"], reused: ["VISIT_DESTROY"] });
  assert.deepEqual(calls, ["list", "JOB_DESTROY", "JOB_CLOSED", "VISIT_UPDATE", "VISIT_COMPLETE", "JOB_UPDATE", "INVOICE_CREATE", "INVOICE_UPDATE", "INVOICE_DESTROY", "APP_DISCONNECT"]);
  assert.ok(subscriptions.includes(other));
  assert.equal((await ensure(options)).cached, true);
  assert.equal(calls.length, 10);
  const nextDay = { ...options, clock: () => Date.parse("2026-12-03T18:00:00Z") };
  assert.deepEqual((await ensure(nextDay)).created, []);
  assert.equal(calls.length, 11);
});

test("untrusted destinations and non-production environments cannot create Jobber subscriptions", async () => {
  for (const env of [{}, { VERCEL: "1", VERCEL_ENV: "preview" }, { VERCEL_ENV: "production" }]) {
    const { options, calls } = fixture();
    assert.equal((await ensure({ ...options, env })).status, "skipped");
    assert.deepEqual(calls, []);
  }
  for (const expectedOrigin of ["https://other.example", "http://katdaddy-bookingbot.vercel.app", origin + "/unexpected?token=anything"]) {
    const { options, calls } = fixture();
    await assert.rejects(ensure({ ...options, expectedOrigin }));
    assert.deepEqual(calls, []);
  }
});

test("Developer Center mode requires production, a connected account and the exact webhook URL", async () => {
  const { options, calls } = fixture();
  const env = { ...options.env, JOBBER_MANAGED_WEBHOOK_URL: url };
  const managed = { ...options, env, store: { acquireLease: () => assert.fail("unexpected account-level registration") } };
  assert.deepEqual(await ensure(managed), { status: "developer_center" });
  assert.equal((await ensure({ ...managed, env: { ...env, VERCEL_ENV: "preview" } })).status, "skipped");
  assert.equal((await ensure({ ...managed, connectedAccount: async () => null })).status, "skipped");
  await assert.rejects(ensure({ ...managed, expectedOrigin: "https://other.example" }), /does not match/);
  assert.deepEqual(calls, []);
  for (const other of [origin + "/other", url + "/", url + "?test=true", "https://other.example/api/jobber/webhook"]) {
    const fresh = fixture();
    assert.equal((await ensure({ ...fresh.options, env: { ...env, JOBBER_MANAGED_WEBHOOK_URL: other } })).status, "ready");
    assert.equal(fresh.calls[0], "list");
  }
});

test("missing permissions or an incomplete list prevents creation, and retries re-list after uncertain writes", async () => {
  const { options, calls } = fixture();
  const real = options.gql;
  await assert.rejects(ensure({ ...options, gql: async () => { throw new Error("Field hidden due to permissions"); } }), /permissions/);
  await assert.rejects(ensure({ ...options, gql: async () => ({ account: { id: "A" }, webhookSubscriptions: { nodes: [] } }) }), /confirm/);
  let once = true;
  await assert.rejects(ensure({ ...options, gql: async (q, v) => {
    const response = await real(q, v);
    if (q.startsWith("mutation ") && once) { once = false; throw new Error("Response lost"); }
    return response;
  } }), /Response lost/);
  assert.deepEqual((await ensure(options)).reused, ["JOB_DESTROY"]);
  assert.deepEqual(calls, ["list", "JOB_DESTROY", "list", "VISIT_DESTROY", "JOB_CLOSED", "VISIT_UPDATE", "VISIT_COMPLETE", "JOB_UPDATE", "INVOICE_CREATE", "INVOICE_UPDATE", "INVOICE_DESTROY", "APP_DISCONNECT"]);
});

test("existing subscriptions on later pages are reused, excluding user or other-account subscriptions", async () => {
  const { options } = fixture();
  const writes = [];
  const gql = async (query, vars) => {
    if (query.startsWith("mutation ")) {
      writes.push(vars.input.topic);
      return { webhookSubscriptionCreate: { webhookSubscription: sub(vars.input.topic), userErrors: [] } };
    }
    const first = vars.cursor === null;
    const nodes = first ? [
      { ...sub("JOB_DESTROY"), attachedTo: { __typename: "Account", id: "B" } },
      { ...sub("VISIT_DESTROY"), createdBy: { __typename: "User" } },
    ] : [sub("JOB_CLOSED")];
    return { account: { id: "A" }, webhookSubscriptions: { nodes, pageInfo: { hasNextPage: first, endCursor: first ? "next" : null } } };
  };
  assert.deepEqual((await ensure({ ...options, gql })).reused, ["JOB_CLOSED"]);
  assert.deepEqual(writes, ["JOB_DESTROY", "VISIT_DESTROY", "VISIT_UPDATE", "VISIT_COMPLETE", "JOB_UPDATE", "INVOICE_CREATE", "INVOICE_UPDATE", "INVOICE_DESTROY", "APP_DISCONNECT"]);
});

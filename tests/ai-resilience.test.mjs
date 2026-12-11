import test from "node:test";
import assert from "node:assert/strict";
import { createAssistant } from "../server/assistant.mjs";
import { createConnectionHealth } from "../server/connection-health.mjs";
import { ownerErrorSms } from "../server/messages.mjs";
import { describeActivity } from "../shared/activity-text.mjs";
import { initialSession } from "../shared/conversation.mjs";
import { DEFAULT_CONFIG } from "../shared/domain.mjs";
import { harness } from "./helpers.mjs";

// A slow, busy or broken AI service shouldn't reach the customer: a busy one is asked again, then the
// other service; the owner is texted only when it keeps failing, with the reason in plain words.

const args = () => ({ text: "please clean my vent", session: initialSession(), config: DEFAULT_CONFIG, faqs: [] });
const out = { command: "START_CLEANING", facts: {}, question: false, answer: null, lead: null };
const gemini = (body = out) => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(body) }] }, finishReason: "STOP" }] }), { status: 200 });
const openai = (body = out) => new Response(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify(body) } }] }), { status: 200 });
const status = (code, message = "fake-secret detail") => new Response(JSON.stringify({ error: { message } }), { status: code });
// Never answers; gives up when BOB's time limit aborts it. (The abort timer doesn't keep Node
// running by itself, so a plain timer does while it waits.)
const slow = (init) => new Promise((_, reject) => {
  const keepAlive = setTimeout(() => {}, 30_000);
  init.signal.addEventListener("abort", () => { clearTimeout(keepAlive); reject(init.signal.reason); }, { once: true });
});
const keys = { GEMINI_API_KEY: "fake-gemini", OPENAI_API_KEY: "fake-openai" };

function assistantWith(script, env = keys, extra = {}) {
  const calls = [];
  const a = createAssistant({ env, wait: async () => {}, ...extra, fetchImpl: async (url, init) => {
    const provider = String(url).includes("openai.com") ? "openai" : "gemini";
    calls.push(provider);
    const next = script[provider].shift();
    if (!next) throw new Error(`unexpected ${provider} call`);
    return next(init);
  } });
  return { a, calls };
}

test("a busy Gemini is asked once more and answers", async () => {
  for (const [failure, reason] of [[() => status(503), "overloaded"], [() => status(429), "rate_limited"], [() => status(500), "server_error"], [() => { throw new Error("socket hang up"); }, "network"]]) {
    const { a, calls } = assistantWith({ gemini: [failure, () => gemini()], openai: [] });
    const r = await a.interpret(args());
    assert.equal(r.command, "START_CLEANING", reason);
    assert.deepEqual(calls, ["gemini", "gemini"], reason);
    assert.deepEqual(r.recovered, { tried: [{ provider: "gemini", reason }], answeredBy: "gemini" });
  }
});

test("a slow Gemini isn't asked again (the customer has waited): OpenAI answers within the time limit", async () => {
  const { a, calls } = assistantWith({ gemini: [slow], openai: [() => openai()] }, keys, { timeoutMs: 2100, retryTimeoutMs: 2100, budgetMs: 4500 });
  const started = Date.now();
  const r = await a.interpret(args());
  assert.equal(r.command, "START_CLEANING");
  assert.deepEqual(calls, ["gemini", "openai"]);
  assert.deepEqual(r.recovered, { tried: [{ provider: "gemini", reason: "timeout" }], answeredBy: "openai" });
  assert.ok(Date.now() - started < 4500, "within the overall limit");
});

test("a misconfigured Gemini (bad key, retired model) goes straight to OpenAI", async () => {
  for (const [failure, reason] of [[() => status(400, "API key not valid. Please pass a valid API key."), "bad_key"], [() => status(403), "bad_key"], [() => status(404), "model_not_found"]]) {
    const { a, calls } = assistantWith({ gemini: [failure], openai: [() => openai()] });
    const r = await a.interpret(args());
    assert.deepEqual(calls, ["gemini", "openai"], reason);
    assert.equal(r.recovered.tried[0].reason, reason);
  }
});

test("when every service fails, the error says why in one word each and leaks nothing", async () => {
  const { a, calls } = assistantWith({ gemini: [() => status(503), () => status(503)], openai: [() => status(401, "fake-secret key")] });
  await assert.rejects(a.interpret(args()), (error) => {
    assert.equal(error.code, "AI_PROVIDER_FAILED");
    assert.equal(error.reason, "bad_key");
    assert.deepEqual(error.tried, [{ provider: "gemini", reason: "overloaded" }, { provider: "gemini", reason: "overloaded" }, { provider: "openai", reason: "bad_key" }]);
    assert.doesNotMatch(JSON.stringify({ message: error.message, tried: error.tried }), /fake-secret|fake-gemini|fake-openai/);
    return true;
  });
  assert.deepEqual(calls, ["gemini", "gemini", "openai"]);
  // Without an OpenAI key there's no second service to ask.
  const alone = assistantWith({ gemini: [() => status(503), () => status(503)], openai: [] }, { GEMINI_API_KEY: "fake-gemini" });
  await assert.rejects(alone.a.interpret(args()), { reason: "overloaded" });
  assert.deepEqual(alone.calls, ["gemini", "gemini"]);
});

test("the owner is texted only when the AI keeps failing: 3 in a row, or still failing after 10 minutes", async () => {
  let now = 1_000_000;
  const saved = new Map(), alerts = [];
  const store = { config: async () => ({ integrations: {}, aiProvider: "gemini" }), kvGet: async (k) => saved.get(k), kvSet: async (k, v) => saved.set(k, v) };
  const health = createConnectionHealth({ store, env: {}, clock: () => now, onError: (e) => alerts.push(e) });
  const fail = (reason) => health.observe("assistant", "interpret", async () => { throw Object.assign(new Error("x"), { reason }); }, { provider: "gemini" })().catch(() => {});
  const ok = health.observe("assistant", "interpret", async () => ({ command: null }), { provider: "gemini", valid: () => true });
  await fail("timeout"); await fail("timeout");
  assert.equal(alerts.length, 0, "two slips: no text");
  await ok(); await fail("overloaded"); await fail("overloaded");
  assert.equal(alerts.length, 0, "a success in between starts over");
  await fail("overloaded");
  assert.equal(alerts.length, 1, "the third in a row is texted");
  assert.deepEqual({ reason: alerts[0].reason, failures: alerts[0].failures, since: alerts[0].since }, { reason: "overloaded", failures: 3, since: 1_000_000 });
  await fail("overloaded");
  assert.equal(alerts.length, 1, "once per outage");
  await ok(); await fail("timeout");
  now += 11 * 60_000; await fail("timeout");
  assert.equal(alerts.length, 2, "still failing 10 minutes later is texted too");
  // Other connections still alert on their first failure.
  await health.observe("email", "send", async () => { throw new Error("x"); })().catch(() => {});
  assert.equal(alerts.at(-1).name, "email");
});

test("the text says it keeps failing, since when, and why", () => {
  const at = Date.parse("2026-12-08T23:42:00Z");
  const text = ownerErrorSms("assistant", { at, reason: "timeout", failures: 3 });
  assert.equal(text, "Custom-AIs ChatDaddy alert: the AI assistant keeps failing (3 times in a row) since 4:42 PM Arizona time; it was too slow to answer. The chat is answering from its built-in rules meanwhile. Check Settings > Connections in your ChatDaddy dashboard. Reply STOP to opt out.");
  assert.ok(text.length <= 320, "fits in two text segments");
});

test("BOB activity shows when the AI didn't read a message, and (at most hourly) when it recovered", async (t) => {
  let mode = "down";
  const fetchImpl = async (url) => {
    const provider = String(url).includes("openai.com") ? "openai" : "gemini";
    if (mode === "down") return status(provider === "gemini" ? 503 : 500);
    if (provider === "gemini") return status(401);
    return openai();
  };
  const assistant = createAssistant({ env: keys, fetchImpl, wait: async () => {} });
  const h = await harness(t, { assistant });
  const cookie = await h.login();
  const token = await h.fresh();
  const r = await h.chat(token, "my dryer takes forever to dry clothes");
  assert.equal(r.via, "rules", "BOB still answered, from its rules");
  mode = "gemini key broken";
  await h.chat(await h.fresh(), "my dryer takes forever to dry clothes");
  await h.chat(await h.fresh(), "my dryer takes forever to dry clothes");
  const items = (await h.call("/api/admin/activity", { cookie })).data.items;
  const failed = items.find((e) => e.kind === "assistant.failed");
  assert.deepEqual(failed.details.tried.map((x) => `${x.provider}:${x.reason}`), ["gemini:overloaded", "gemini:overloaded", "openai:server_error"]);
  assert.equal(describeActivity(failed).title, "BOB's AI couldn't read a customer's message, so BOB answered from its built-in rules");
  assert.match(describeActivity(failed).detail, /Gemini \(overloaded\), Gemini \(overloaded\), OpenAI \(internal error\)/);
  const recovered = items.filter((e) => e.kind === "assistant.recovered");
  assert.equal(recovered.length, 1, "at most once an hour");
  assert.equal(describeActivity(recovered[0]).title, "BOB's AI had a problem, so OpenAI answered instead");
  assert.match(describeActivity(recovered[0]).detail, /rejected the API key.*Check the AI service's API key in Vercel/);
  assert.equal(recovered[0].level, "warning", "a broken key is worth a look");
});

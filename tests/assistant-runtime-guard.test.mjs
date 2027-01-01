import test from "node:test";
import assert from "node:assert/strict";
import { createAssistant } from "../server/assistant.mjs";
import { createAssistantRuntimeFetch } from "../server/runtime.mjs";
import { initialSession } from "../shared/conversation.mjs";
import { DEFAULT_CONFIG } from "../shared/domain.mjs";

const args = () => ({ text: "please clean my vent", session: initialSession(), config: DEFAULT_CONFIG, faqs: [] });
const out = { command: "START_CLEANING", facts: {}, question: false, answer: null, lead: null };
const geminiOk = () => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(out) }] }, finishReason: "STOP" }] }), { status: 200 });
const openaiOk = () => new Response(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify(out) } }] }), { status: 200 });
const busy = () => new Response(JSON.stringify({ error: { message: "overloaded" } }), { status: 503 });
const keys = { GEMINI_API_KEY: "fake-gemini", OPENAI_API_KEY: "fake-openai" };

function guardedAssistant({ env = keys, config, transport }) {
  const calls = [];
  const store = { config: async () => config };
  const fetchImpl = createAssistantRuntimeFetch({
    env,
    store,
    fetchImpl: async (url, init) => {
      calls.push(String(url));
      return transport(url, init);
    },
  });
  const assistant = createAssistant({ env, fetchImpl, wait: async () => {} });
  return { assistant, calls, fetchImpl };
}

test("OpenAI selected: a failed OpenAI call falls back through the runtime guard to Gemini", async () => {
  const { assistant, calls } = guardedAssistant({
    config: { aiProvider: "openai", aiAssistant: true },
    transport: async (url) => String(url).startsWith("https://api.openai.com/") ? busy() : geminiOk(),
  });
  const result = await assistant.forProvider("openai").interpret(args());
  assert.equal(result.command, "START_CLEANING");
  assert.equal(result.recovered.answeredBy, "gemini");
  assert.ok(calls.some((url) => url.startsWith("https://api.openai.com/")));
  assert.ok(calls.some((url) => url.startsWith("https://generativelanguage.googleapis.com/")));
});

test("Gemini selected: a failed Gemini call falls back through the runtime guard to OpenAI", async () => {
  const { assistant, calls } = guardedAssistant({
    config: { aiProvider: "gemini", aiAssistant: true },
    transport: async (url) => String(url).startsWith("https://generativelanguage.googleapis.com/") ? busy() : openaiOk(),
  });
  const result = await assistant.forProvider("gemini").interpret(args());
  assert.equal(result.command, "START_CLEANING");
  assert.equal(result.recovered.answeredBy, "openai");
  assert.ok(calls.some((url) => url.startsWith("https://generativelanguage.googleapis.com/")));
  assert.ok(calls.some((url) => url.startsWith("https://api.openai.com/")));
});

test("the runtime guard still rejects an unrelated host", async () => {
  const { fetchImpl, calls } = guardedAssistant({
    config: { aiProvider: "gemini", aiAssistant: true },
    transport: async () => openaiOk(),
  });
  await assert.rejects(fetchImpl("https://example.com/v1/chat/completions"), /selected provider changed/);
  await assert.rejects(fetchImpl("https://api.openai.com.evil.test/v1/chat/completions"), /selected provider changed/);
  await assert.rejects(fetchImpl("http://api.openai.com/v1/chat/completions"), /selected provider changed/);
  assert.deepEqual(calls, []);
});

test("the runtime guard rejects the fallback host when the fallback key is missing", async () => {
  const openaiOnly = guardedAssistant({
    env: { OPENAI_API_KEY: "fake-openai" },
    config: { aiProvider: "openai", aiAssistant: true },
    transport: async () => geminiOk(),
  });
  await assert.rejects(openaiOnly.fetchImpl("https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent"), /selected provider changed/);
  assert.deepEqual(openaiOnly.calls, []);

  const geminiOnly = guardedAssistant({
    env: { GEMINI_API_KEY: "fake-gemini" },
    config: { aiProvider: "gemini", aiAssistant: true },
    transport: async () => openaiOk(),
  });
  await assert.rejects(geminiOnly.fetchImpl("https://api.openai.com/v1/chat/completions"), /selected provider changed/);
  assert.deepEqual(geminiOnly.calls, []);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { createAssistant } from '../server/assistant.mjs';
import { assistantUsage } from '../server/assistant-usage.mjs';
import { initialSession } from '../shared/conversation.mjs';
import { DEFAULT_CONFIG } from '../shared/domain.mjs';

const args = () => ({ text: 'please clean my vent', session: initialSession(), config: DEFAULT_CONFIG, faqs: [] });
const output = { command: 'START_CLEANING', facts: {}, question: false, answer: null, lead: null };
const completion = (out = output, extra = {}) => new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(out) }, ...extra }] }));
test('provider metadata defaults to Gemini and selecting a missing key never calls or falls back', async () => {
  let calls = 0;
  const a = createAssistant({ env: { GEMINI_API_KEY: 'fake-gemini' }, fetchImpl: async () => { calls++; } });
  assert.equal(a.provider, 'gemini');
  assert.equal(a.configured, true);
  assert.equal(a.forProvider(), a.forProvider('gemini'));
  assert.equal(a.providers.openai.configured, false);
  assert.equal(a.providers.openai.model, 'gpt-4.1-mini');
  await assert.rejects(a.forProvider('openai').interpret(args()), { code: 'AI_PROVIDER_UNAVAILABLE' });
  assert.throws(() => a.forProvider('constructor'), { code: 'AI_PROVIDER_UNAVAILABLE' });
  assert.equal(calls, 0);
  assert.ok(!JSON.stringify(a.providers).includes('fake-gemini'));
});
test('OpenAI uses fixed endpoint, secret header, no redirects and strict equivalent schema', async () => {
  const calls = [];
  const a = createAssistant({ env: { OPENAI_API_KEY: 'fake-openai', OPENAI_MODEL: 'gpt-4.1-mini' }, fetchImpl: async (url, init) => { calls.push({ url, init }); return completion(); } });
  assert.equal(a.configured, false);
  const result = await a.forProvider('openai').interpret(args());
  assert.equal(result.command, 'START_CLEANING');
  assert.equal(calls[0].url, 'https://api.openai.com/v1/chat/completions');
  const { init } = calls[0];
  assert.equal(init.headers.Authorization, 'Bearer fake-openai');
  assert.equal(init.redirect, 'error');
  assert.ok(init.signal instanceof AbortSignal);
  const body = JSON.parse(init.body);
  assert.equal(body.store, false);
  assert.equal(body.model, 'gpt-4.1-mini');
  assert.equal(body.response_format.json_schema.strict, true);
  const schema = body.response_format.json_schema.schema;
  assert.equal(schema.additionalProperties, false);
  assert.equal(schema.properties.facts.additionalProperties, false);
  assert.deepEqual(schema.properties.facts.required, Object.keys(schema.properties.facts.properties));
  assert.match(body.messages[0].content, /cannot book, hold, price/);
  assert.ok(!init.body.includes('fake-openai'));
});
test('OpenAI outputs pass identical command, price and confirmation guardrails', async () => {
  const a = createAssistant({ env: { OPENAI_API_KEY: 'fake' }, fetchImpl: async () => completion({ ...output, command: 'INVENTED', facts: { zip: '85326', power: 'invented' }, answer: "You're confirmed for $1.", lead: 'Send your verification code.' }) });
  const result = await a.forProvider('openai').interpret(args());
  assert.equal(result.command, null);
  assert.deepEqual(result.facts, { zip: '85326' });
  assert.equal(result.answer, null);
  assert.equal(result.lead, null);
});
test('OpenAI refusals, truncation, invalid JSON and provider/network errors fail safely; only a busy moment is retried, once', async () => {
  for (const [response, reason, expectedCalls] of [
    [() => completion(output, { finish_reason: 'length' }), 'incomplete', 2],
    [() => completion(output, { message: { refusal: 'fake-secret refusal' } }), 'blocked', 1],
    [() => new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: 'fake-secret invalid' } }] })), 'incomplete', 2],
    [() => new Response('fake-secret provider error', { status: 401 }), 'bad_key', 1],
    [() => { throw new Error('fake-secret network'); }, 'network', 2],
  ]) {
    let calls = 0;
    const a = createAssistant({ env: { OPENAI_API_KEY: 'fake-secret' }, wait: async () => {}, fetchImpl: async () => { calls++; return response(); } });
    await assert.rejects(a.forProvider('openai').interpret(args()), error => error.code === 'AI_PROVIDER_FAILED' && !error.message.includes('fake-secret') && error.reason === reason && !JSON.stringify(error.tried).includes('fake-secret'));
    assert.equal(calls, expectedCalls, reason);
  }
});
test('concurrent provider selection never changes another request or leaks keys across providers', async () => {
  const seen = [];
  const a = createAssistant({ env: { GEMINI_API_KEY: 'fake-g', OPENAI_API_KEY: 'fake-o' }, fetchImpl: async (url, init) => {
    seen.push({ url, init });
    return url.includes('openai.com') ? completion() : new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(output) }] } }] }));
  } });
  await Promise.all(['openai', 'gemini', 'openai'].map(p => a.forProvider(p).interpret(args())));
  assert.equal(a.provider, 'gemini');
  for (const { url, init } of seen) {
    if (url.includes('openai.com')) assert.equal(init.headers['x-goog-api-key'], undefined);
    else assert.equal(init.headers.Authorization, undefined);
  }
  assert.equal(seen.filter(x => x.url.includes('openai.com')).length, 2);
});

test('OpenAI meters billed refusals before parsing, discounts cached tokens and counts reasoning once', async () => {
  const events = [];
  const a = createAssistant({
    env: { OPENAI_API_KEY: 'fake' }, recordUsage: (event) => events.push(event),
    fetchImpl: async () => Response.json({
      model: 'gpt-4.1-mini-2025-04-14', choices: [{ message: { refusal: 'private text' } }],
      usage: { prompt_tokens: 1000, prompt_tokens_details: { cached_tokens: 200 },
        completion_tokens: 100, completion_tokens_details: { reasoning_tokens: 10 }, total_tokens: 1100 },
    }),
  });
  await assert.rejects(a.forProvider('openai').speak({ ...args(), next: 'What is your name?' }), { code: 'AI_PROVIDER_FAILED' });
  assert.deepEqual(events, [{ provider: 'openai', operation: 'speak', model: 'gpt-4.1-mini-2025-04-14',
    units: { inputTokens: 1000, cachedInputTokens: 200, outputTokens: 100, reasoningTokens: 10, totalTokens: 1100 },
    estimatedUsd: 0.0005 }]);
});

test('Gemini option retries meter only successful requests, including thinking and cached tokens', async () => {
  const events = [];
  let attempts = 0;
  const a = createAssistant({
    env: { GEMINI_API_KEY: 'fake' }, recordUsage: (event) => events.push(event),
    fetchImpl: async () => ++attempts === 1 ? Response.json({ error: { message: 'unsupported schema' } }, { status: 400 })
      : Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(output) }] } }],
        usageMetadata: { promptTokenCount: 1000, cachedContentTokenCount: 200, candidatesTokenCount: 90, thoughtsTokenCount: 10, totalTokenCount: 1100 } }),
  });
  const r = await a.interpret(args());
  assert.equal(r.command, 'START_CLEANING');
  assert.equal(attempts, 2);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].units, { inputTokens: 1000, cachedInputTokens: 200, outputTokens: 100, reasoningTokens: 10, totalTokens: 1100 });
  assert.deepEqual([events[0].provider, events[0].operation, events[0].model], ['gemini', 'interpret', 'gemini-3.8-flash']);
  const metadata = { usageMetadata: { promptTokenCount: 1000, cachedContentTokenCount: 200, candidatesTokenCount: 90, thoughtsTokenCount: 10 } };
  const costAt = (at) => assistantUsage('gemini', 'interpret', 'gemini-3.8-flash', metadata, at).estimatedUsd;
  assert.equal(costAt(Date.UTC(2026, 11, 31, 23, 59, 59)), 0.00099);
  assert.equal(costAt(Date.UTC(2027, 0, 1)), 0.00198);
  assert.equal(events[0].estimatedUsd, costAt(Date.now()));
});

test('successful requests with missing usage or unknown prices remain visible as unpriced', async () => {
  const events = [];
  const responses = [
    new Response('incomplete JSON'),
    Response.json({ usage: { total_tokens: 25 } }),
    Response.json({ model: 'gpt-custom', usage: { prompt_tokens: 8, completion_tokens: 4 } }),
    Response.json({ usage: { prompt_tokens: 8, completion_tokens: 4 }, service_tier: 'priority' }),
    new Response('rejected', { status: 429 }),
  ];
  const a = createAssistant({ env: { OPENAI_API_KEY: 'fake' }, recordUsage: (event) => events.push(event), fetchImpl: async () => responses.shift() });
  while (responses.length) await assert.rejects(a.forProvider('openai').interpret(args()), { code: 'AI_PROVIDER_FAILED' });
  assert.deepEqual(events.map((e) => e.estimatedUsd), [null, null, null, null]);
  assert.deepEqual(events.map((e) => e.units), [{}, { totalTokens: 25 }, { inputTokens: 8, outputTokens: 4 }, { inputTokens: 8, outputTokens: 4 }]);
  assert.equal(events[2].model, 'gpt-custom');
});

test('usage recording cannot interrupt a completed call, and local generators do not incur usage', async () => {
  let calls = 0;
  const recordUsage = async () => { calls++; throw Error('database unavailable'); };
  const a = createAssistant({ env: { OPENAI_API_KEY: 'fake' }, recordUsage, fetchImpl: async () => completion(), generate: async () => output });
  assert.equal((await a.forProvider('openai').interpret(args())).command, 'START_CLEANING');
  assert.equal((await a.forProvider('gemini').interpret(args())).command, 'START_CLEANING');
  assert.equal(calls, 1);
});

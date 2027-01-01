// Standard paid-tier USD per million text tokens, checked 2027-01-01.
// https://developers.openai.com/api/docs/models/gpt-6-luna
// https://developers.openai.com/api/docs/models/gpt-4.1-mini
// https://ai.google.dev/gemini-api/docs/pricing#gemini-3.8-flash
// https://ai.google.dev/gemini-api/docs/pricing#gemini-3.6-flash
const gptLuna = { input: 0.10, cached: 0.01, output: 0.50 };
const gptMini = { input: 0.40, cached: 0.10, output: 1.60 };
const flashPromo = { input: 0.75, cached: 0.075, output: 3.75 };
const flash = { input: 1.50, cached: 0.15, output: 7.50 };
function ratesFor(provider, model, now) {
  if (provider === "openai" && model === "gpt-6-luna") return gptLuna;
  if (provider === "openai" && ["gpt-4.1-mini", "gpt-4.1-mini-2025-04-14"].includes(model)) return gptMini;
  if (provider === "gemini" && ["gemini-3.6-flash", "gemini-3.8-flash"].includes(model)) {
    return now < Date.UTC(2027, 0, 1) ? flashPromo : flash;
  }
  return null;
}

const count = (n) => Number.isSafeInteger(n) && n >= 0;
const optionalCount = (n) => n === undefined || count(n);

/** Only usage counters and public-format model IDs leave the provider adapter. */
export function assistantUsage(provider, operation, requestedModel, data, now = Date.now()) {
  const isGemini = provider === "gemini";
  const modelId = (isGemini ? data?.modelVersion : data?.model) ?? requestedModel;
  const model = typeof modelId === "string" && /^(?:gemini-|gpt-|o[1-9](?:-|$))[a-z0-9.-]{0,90}$/.test(modelId) ? modelId : undefined;
  const usage = (isGemini ? data?.usageMetadata : data?.usage) || {};
  const input = isGemini ? usage.promptTokenCount : usage.prompt_tokens;
  const cached = isGemini ? usage.cachedContentTokenCount : usage.prompt_tokens_details?.cached_tokens;
  const reasoning = isGemini ? usage.thoughtsTokenCount : usage.completion_tokens_details?.reasoning_tokens;
  const total = isGemini ? usage.totalTokenCount : usage.total_tokens;
  const generated = isGemini ? usage.candidatesTokenCount : usage.completion_tokens;
  // Gemini reports thoughts separately. OpenAI's completion count already includes them.
  let output = generated;
  if (isGemini && count(generated) && optionalCount(reasoning)) output = generated + (reasoning ?? 0);
  const fields = { inputTokens: input, cachedInputTokens: cached, outputTokens: output, reasoningTokens: reasoning, totalTokens: total };
  const units = Object.fromEntries(Object.entries(fields).filter(([, n]) => count(n)));
  const tier = isGemini ? usage.serviceTier : data?.service_tier;
  const standard = tier == null || ["default", "standard", "unspecified", "service_tier_unspecified"].includes(String(tier).toLowerCase());
  const rates = standard && ratesFor(provider, model, now);
  const complete = count(input) && count(output) && [cached, reasoning, total].every(optionalCount)
    && (cached ?? 0) <= input && (reasoning ?? 0) <= output && (total === undefined || total === input + output);
  const estimatedUsd = rates && complete
    ? ((input - (cached ?? 0)) * rates.input + (cached ?? 0) * rates.cached + output * rates.output) / 1_000_000
    : null;
  return { provider, operation, ...(model ? { model } : {}), units, estimatedUsd };
}

import { createConnectionHealth, observeMessaging } from "./connection-health.mjs";
import { createOwnerConsent } from "./owner-consent.mjs";
import { notifyOwnerError } from "./owner-error-notification.mjs";
import { createIntegrationAccounts } from "./integration-accounts.mjs";
import { createEmailProvider } from "./email-provider.mjs";
import { createTwilio } from "./twilio.mjs";
// Wires the real dependencies together. One instance per serverless container.

import { createDb } from "./db.mjs";
import { createStore } from "./store.mjs";
import { measure } from "./timing.mjs";

/** The database with every query (and transaction query) timed per request. */
export function timedDb(db) {
  const query = (text, params) => measure("db", () => queryWithMaintenanceTimeout(db, text, params));
  const tx = db.tx ? (fn) => db.tx((inner) => fn({ ...inner, query: (text, params) => measure("db", () => queryWithMaintenanceTimeout(inner, text, params)) })) : undefined;
  return { ...db, query, ...(tx ? { tx } : {}) };
}
import { createJobber } from "./jobber.mjs";
import { createIntegrationControls, controlProviders } from "./integration-controls.mjs";
import { createGeo } from "./geo.mjs";
import { createScheduler } from "./schedule.mjs";
import { createBobHandler } from "./app.mjs";
import { createAssistant } from "./assistant.mjs";
import { createCancellationSync } from './cancellation-sync.mjs';
import { queryWithMaintenanceTimeout } from './maintenance.mjs';

let instance = null;

const ASSISTANT_HOSTS = Object.freeze({
  openai: "api.openai.com",
  gemini: "generativelanguage.googleapis.com",
});

function assistantRequestUrl(input) {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  if (input && typeof input.url === "string") return input.url;
  return "";
}

/** Exact HTTPS hosts only: OpenAI Chat Completions and Gemini generateContent. */
export function assistantProviderForUrl(input) {
  try {
    const url = new URL(assistantRequestUrl(input));
    if (url.protocol !== "https:") return null;
    if (url.hostname === ASSISTANT_HOSTS.openai) return "openai";
    if (url.hostname === ASSISTANT_HOSTS.gemini) return "gemini";
    return null;
  } catch {
    return null;
  }
}

function fallbackConfigured(env, provider) {
  return provider === "openai" ? Boolean(env.OPENAI_API_KEY) : Boolean(env.GEMINI_API_KEY);
}

/**
 * Runtime fetch guard for the language layer. Allows the tenant's selected
 * provider host, plus the other provider's host only when that fallback key is set.
 */
export function createAssistantRuntimeFetch({ env = process.env, store, fetchImpl = globalThis.fetch } = {}) {
  return async (input, init) => {
    const config = await store.config();
    const selected = config.aiProvider === "openai" ? "openai" : "gemini";
    const fallback = selected === "openai" ? "gemini" : "openai";
    const provider = assistantProviderForUrl(input);
    const allowed = provider === selected || (provider === fallback && fallbackConfigured(env, fallback));
    if (config.aiAssistant === false || !allowed) throw new Error("Smart chat is disabled or its selected provider changed.");
    return fetchImpl(input, init);
  };
}

export async function bobRuntime(env = process.env) {
  instance ??= (async () => {
    const db = timedDb(await createDb(env));
    const store = createStore(db);
    const recordUsage = store.recordApiUsage;
    const controls = createIntegrationControls({ store });
    // Every provider call is timed per request (see timing.mjs).
    const timedFetch = (kind, fetchImpl) => (input, init) => measure(kind, () => fetchImpl(input, init));
    const { jobber, geo, twilio: gatedTwilio, sendgrid: gatedSendgrid } = controlProviders({
      controls,
      sendgrid: createEmailProvider({ env, recordUsage, fetchImpl: timedFetch('email', controls.fetchFor('email')) }),
      jobber: createJobber({ store, env, fetchImpl: timedFetch('jobber', controls.fetchFor('jobber')) }),
      geo: createGeo({ cache: store, recordUsage, googleKey: env.GOOGLE_MAPS_API_KEY || '', fetchImpl: timedFetch('google', controls.fetchFor('maps')) }),
      twilio: createTwilio({ env, recordUsage, fetchImpl: timedFetch('twilio', controls.fetchFor(input => String(input).startsWith('https://verify.twilio.com/') ? 'verification' : 'sms')) }),
    });
    const scheduler = createScheduler({ store, jobber, geo });
    const rawAssistant = createAssistant({ env, recordUsage, fetchImpl: createAssistantRuntimeFetch({ env, store }) });
    const ownerConsent = createOwnerConsent({ store });
    const connectionHealth = createConnectionHealth({ store, env, jobber, onError: ({ name, at, reason, failures, since }) => {
      if (!['jobber', 'verification', 'assistant', 'email'].includes(name)) return;
      return notifyOwnerError({ store, kind: name, details: { at: Number.isFinite(since) ? since : at, reason, failures }, ownerConsent, env,
        smsReady: c => c.integrations?.sms !== false && env.BOOKING_SMS_PROVIDER === 'twilio' && Boolean(twilio?.messagingConfigured),
        sendSms: (phone, text, options) => twilio.sendSms(phone, text, options), provider: 'Twilio' });
    } });
    const { twilio, sendgrid, assistant } = observeMessaging({ health: connectionHealth, twilio: gatedTwilio, sendgrid: gatedSendgrid, assistant: rawAssistant });
    const integrationAccounts = createIntegrationAccounts({ env, store, jobber });
    const cancellationSync = createCancellationSync({store,jobber,sendgrid,env});
    const handle = createBobHandler({ connectionHealth: { ...connectionHealth, refresh: () => connectionHealth.refresh({ integrationAccounts }) }, integrationAccounts, store, jobber, geo, scheduler, assistant, twilio, sendgrid, cancellationSync, env });
    return { db, store, jobber, geo, scheduler, assistant, handle, cancellationSync };
  })().catch((error) => {
    instance = null;
    throw error;
  });
  return instance;
}

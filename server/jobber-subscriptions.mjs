import { randomUUID } from "node:crypto";
import { jobberWebhookTopics } from "./jobber-cancellations.mjs";
import { phoenixDate } from "../shared/domain.mjs";

const productionOrigin = "https://katdaddy-bookingbot.vercel.app";
const subscriptionFields = "id topic url attachedTo { __typename ... on Account { id } } createdBy { __typename }";
const list = `query BobCancellationSubscriptions($cursor: String) {
  account { id } webhookSubscriptions(first: 100, after: $cursor) {
    nodes { ${subscriptionFields} } pageInfo { hasNextPage endCursor }
  }
}`;
const create = `mutation BobCreateCancellationSubscription($input: WebhookSubscriptionCreateInput!) {
  webhookSubscriptionCreate(input: $input) {
    webhookSubscription { ${subscriptionFields} } userErrors { message }
  }
}`;

function parseOrigin(origin) {
  const url = new URL(origin);
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("A production HTTPS origin is required for Jobber webhook registration.");
  }
  return url.origin;
}

function belongsToAppAccount(subscription, accountId, url) {
  // webhookSubscriptions is scoped by Jobber to the authenticated app/account.
  return Boolean(subscription?.id) && subscription.url === url && subscription.attachedTo?.__typename === "Account" &&
    subscription.attachedTo.id === accountId && subscription.createdBy?.__typename === "Application";
}

/** Reconcile only this app's cancellation subscriptions. An uncertain write is re-listed next run. */
export async function ensureJobberCancellationSubscriptions({ env, store, gql, connectedAccount, expectedOrigin, clock = Date.now }) {
  if (env.VERCEL_ENV !== "production" || env.VERCEL !== "1") return { status: "skipped" };
  const origin = parseOrigin(env.PUBLIC_ORIGIN || productionOrigin);
  if (expectedOrigin && parseOrigin(expectedOrigin) !== origin) throw new Error("Jobber webhook destination does not match the production origin.");
  const url = origin + "/api/jobber/webhook";
  const account = await connectedAccount();
  if (!account?.id) return { status: "skipped" };
  // App-level subscriptions apply to every connected account. Their configuration is
  // managed in the Developer Center and may be invisible to account-level OAuth.
  if (env.JOBBER_MANAGED_WEBHOOK_URL === url) return { status: "developer_center" };
  const key = "jobber:cancellation-subscriptions:" + account.id;
  const owner = randomUUID();
  if (!await store.acquireLease(key, owner, 300)) return { status: "busy" };
  try {
    const today = phoenixDate(new Date(clock())), checked = await store.kvGet(key);
    if (checked?.url === url && checked.day === today && jobberWebhookTopics.every(topic => checked.topics?.includes(topic))) {
      return { status: "ready", created: [], reused: [...jobberWebhookTopics], cached: true };
    }
    const found = new Set(), cursors = new Set();
    let cursor = null;
    do {
      const result = await gql(list, { cursor });
      const page = result?.webhookSubscriptions;
      if (result?.account?.id !== account.id || !Array.isArray(page?.nodes) || typeof page.pageInfo?.hasNextPage !== "boolean") {
        throw new Error("Jobber did not confirm the current account's webhook subscriptions.");
      }
      for (const sub of page.nodes) if (belongsToAppAccount(sub, account.id, url)) found.add(sub.topic);
      if (!page.pageInfo.hasNextPage) break;
      cursor = page.pageInfo.endCursor;
      if (!cursor || cursors.has(cursor) || cursors.size >= 20) throw new Error("Jobber did not return a complete subscription list.");
      cursors.add(cursor);
    } while (cursor);
    const reused = jobberWebhookTopics.filter(topic => found.has(topic));
    const created = [];
    for (const topic of jobberWebhookTopics.filter(topic => !found.has(topic))) {
      if ((await connectedAccount())?.id !== account.id) throw new Error("The connected Jobber account changed during webhook registration.");
      const result = await gql(create, { input: { topic, url } });
      const payload = result?.webhookSubscriptionCreate;
      if (!Array.isArray(payload?.userErrors) || payload.userErrors.length ||
          payload.webhookSubscription?.topic !== topic || !belongsToAppAccount(payload.webhookSubscription, account.id, url)) {
        throw new Error("Jobber did not confirm webhook creation. Check app permissions and subscriptions in the Developer Center.");
      }
      created.push(topic);
    }
    await store.kvSet(key, { day: today, url, topics: jobberWebhookTopics });
    return { status: "ready", created, reused };
  } finally {
    await store.releaseLease(key, owner);
  }
}

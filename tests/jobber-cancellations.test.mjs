import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { verifyJobberWebhook, cancellationDecision, recoverJobberCancellation, reviewableJobberCancellation } from "../server/jobber-cancellations.mjs";

const env = { JOBBER_CLIENT_SECRET: "local-webhook-test" };
const event = { appId: "app-A", accountId: "account-A", topic: "VISIT_DESTROY", itemId: "visit-1", occurredAt: "2026-12-01T12:00:00.000Z" };
const appointment = { id: "booking-1", source: "ai_bot", status: "confirmed", createdAt: Date.parse("2026-11-24T12:00:00Z"), scheduledAt: "2026-12-03T12:00:00Z",
  jobber: { accountId: "account-A", jobId: "job-1", visitId: "visit-1" } };
const body = (e = event) => Buffer.from(JSON.stringify({ data: { webHookEvent: e } }, null, 2));
const headers = raw => ({ "x-jobber-hmac-sha256": createHmac("sha256", env.JOBBER_CLIENT_SECRET).update(raw).digest("base64") });
const emptyJob = { id: "job-1", visitGenerationInProgress: false, visitReschedulingInProgress: false, visits: { nodes: [], pageInfo: { hasNextPage: false } } };
const deletion = { eventType: "DELETE", targetType: "ToDo", targetId: "visit-1", performedAt: event.occurredAt };
function api({ accountId = "account-A", job = emptyJob, audit = [] } = {}) {
  return {
    accountIdentity: async () => ({ id: accountId }),
    readCancellationJob: async () => ({ accountId, job }),
    readDeletionAudit: async () => ({ accountId, audit: { nodes: audit, pageInfo: { hasNextPage: false } } }),
  };
}

test("Jobber HMAC covers the original bytes; rejects tampering before parsing and ignores other signed topics", () => {
  const raw = body();
  assert.deepEqual(verifyJobberWebhook(raw, headers(raw), env), event);
  const altered = Buffer.from(JSON.stringify(JSON.parse(raw)));
  assert.throws(() => verifyJobberWebhook(altered, headers(raw), env), { status: 401 });
  assert.throws(() => verifyJobberWebhook(raw, {}, env), { status: 401 });
  assert.throws(() => verifyJobberWebhook(raw, headers(raw), {}), { status: 503 });
  const broken = Buffer.from("{");
  assert.throws(() => verifyJobberWebhook(broken, headers(broken), env), { status: 400 });
  const incomplete = body({ ...event, accountId: "" });
  assert.throws(() => verifyJobberWebhook(incomplete, headers(incomplete), env), { status: 400 });
  const update = body({ ...event, topic: "VISIT_UPDATE" });
  assert.equal(verifyJobberWebhook(update, headers(update), env).topic, "VISIT_UPDATE");
  for (const topic of ["VISIT_COMPLETE", "JOB_UPDATE", "INVOICE_CREATE", "INVOICE_UPDATE", "INVOICE_DESTROY"]) {
    const signed = body({ ...event, topic, itemId: topic.startsWith("INVOICE_") ? "invoice-1" : event.itemId });
    assert.equal(verifyJobberWebhook(signed, headers(signed), env).topic, topic);
  }
  const unrelated = body({ ...event, topic: "CLIENT_UPDATE" });
  assert.equal(verifyJobberWebhook(unrelated, headers(unrelated), env), null);
});

test("a signed deletion applies only to the confirmed, exact visit or job in the currently connected account", async () => {
  assert.deepEqual(await cancellationDecision(api(), event, appointment), { reason: "Jobber deleted the booked visit", occurredAt: event.occurredAt });
  assert.equal(await cancellationDecision(api(), { ...event, itemId: "other-visit" }, appointment), null);
  assert.equal(await cancellationDecision(api(), { ...event, accountId: "other-account" }, appointment), null);
  assert.equal(await cancellationDecision(api({ accountId: "other-account" }), event, appointment), null);
  assert.equal(await cancellationDecision(api(), event, { ...appointment, jobber: { ...appointment.jobber, accountId: "" } }), null);
  assert.equal(await cancellationDecision(api(), event, { ...appointment, status: "completed" }), null);
  const jobEvent = { ...event, topic: "JOB_DESTROY", itemId: "job-1" };
  assert.equal((await cancellationDecision(api(), jobEvent, appointment)).occurredAt, event.occurredAt);
  assert.equal(await cancellationDecision(api({ accountId: "other-account" }), jobEvent, appointment), null);
  assert.equal(await cancellationDecision(api(), { ...jobEvent, occurredAt: "2026-12-04T12:00:00Z" }, appointment), null);
});

test("positive audit evidence recovers missed removals using their original time, including close-job workflows", async () => {
  assert.deepEqual(await recoverJobberCancellation(api({ audit: [deletion] }), appointment), { reason: "Jobber deleted the booked visit", occurredAt: event.occurredAt });
  const closed = { ...event, topic: "JOB_CLOSED", itemId: "job-1", occurredAt: "2026-12-05T12:00:00Z" };
  assert.equal((await cancellationDecision(api({ audit: [deletion] }), closed, appointment)).occurredAt, event.occurredAt);
  assert.equal(await cancellationDecision(api(), closed, appointment), null);
  assert.equal(await recoverJobberCancellation(api({ job: null }), appointment), null);
  assert.equal(await recoverJobberCancellation(api({ audit: [{ ...deletion, targetId: "other-visit" }] }), appointment), null);
});

test("replacement, unscheduled and completed visits preserve the booking; an in-progress rewrite retries", async () => {
  for (const visit of [{ id: "replacement" }, { id: "visit-1", visitStatus: "UNSCHEDULED" }, { id: "visit-1", visitStatus: "COMPLETED" }]) {
    const job = { ...emptyJob, visits: { nodes: [visit], pageInfo: { hasNextPage: false } } };
    assert.equal(await cancellationDecision(api({ job, audit: [deletion] }), event, appointment), null);
  }
  const rewriting = api({ job: { ...emptyJob, visitReschedulingInProgress: true } });
  await assert.rejects(cancellationDecision(rewriting, event, appointment), /Retry the cancellation check/);
  const outage = { ...api(), readCancellationJob: async () => { throw new Error("Jobber unavailable"); } };
  await assert.rejects(recoverJobberCancellation(outage, appointment), /unavailable/);
});

test("post-start visit deletion requires explicit evidence that the deleted visit was incomplete", async () => {
  const after = "2026-12-04T12:00:00.000Z";
  for (const targetChanges of [undefined, { isComplete: [true, null] }, { isComplete: false }]) {
    const audit = [{ ...deletion, performedAt: after, targetChanges }];
    assert.equal(await cancellationDecision(api({ audit }), { ...event, occurredAt: after }, appointment), null);
  }
  const audit = [{ ...deletion, performedAt: after, targetChanges: { isComplete: [false, null] } }];
  assert.equal((await recoverJobberCancellation(api({ audit }), appointment)).occurredAt, after);
});

test("office review requires exactly the incomplete unscheduled original visit in the matching Jobber account", async () => {
  const unscheduled = { id: "visit-1", isComplete: false, visitStatus: "UNSCHEDULED", startAt: null, endAt: null };
  const jobWith = (nodes, hasNextPage = false) => ({ ...emptyJob, visits: { nodes, pageInfo: { hasNextPage } } });
  assert.equal(await reviewableJobberCancellation(api({ job: jobWith([unscheduled]) }), appointment), true);
  assert.equal(await reviewableJobberCancellation(api({ accountId: "other", job: jobWith([unscheduled]) }), appointment), false);
  assert.equal(await reviewableJobberCancellation(api({ job: jobWith([unscheduled], true) }), appointment), false);
  for (const change of [{ isComplete: true }, { visitStatus: "COMPLETED" }, { startAt: event.occurredAt }, { id: "replacement" }]) {
    assert.equal(await reviewableJobberCancellation(api({ job: jobWith([{ ...unscheduled, ...change }]) }), appointment), false);
  }
  assert.equal(await reviewableJobberCancellation(api({ job: null }), appointment), false);
});

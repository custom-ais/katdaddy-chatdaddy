import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { verifyJobberWebhook, cancellationTopics, lifecycleTopics, jobberWebhookTopics } from "../server/jobber-cancellations.mjs";
import { createCancellationSync } from "../server/cancellation-sync.mjs";
import { applyLifecycleEvent, matchLifecycleAppointments } from "../server/jobber-lifecycle.mjs";
import { verifyReportAppointments } from "../server/report-verification.mjs";
import { deliverEmailOnce } from "../server/email-notification.mjs";
import { createPgliteDb } from "../server/db.mjs";
import { createStore } from "../server/store.mjs";

const env = { JOBBER_CLIENT_SECRET: "lifecycle-webhook-secret", BOOKING_EMAIL_PROVIDER: "sendgrid" };
const page = (...nodes) => ({ nodes, pageInfo: { hasNextPage: false } });
const start = "2026-12-03T18:00:00.000Z";
const end = "2026-12-03T19:00:00.000Z";
const laterStart = "2026-12-04T18:00:00.000Z";
const laterEnd = "2026-12-04T19:00:00.000Z";
const completedAt = "2026-12-03T19:05:00.000Z";
const now = Date.parse("2026-12-14T21:00:00Z");

const appointment = {
  id: "DVS-LIFE-1", source: "ai_bot", status: "confirmed", customerName: "Lifecycle Customer",
  createdAt: "2026-11-24T12:00:00.000Z", scheduledAt: start, durationMins: 60, revision: 1,
  technicianId: "tech-ryan", package: "Premium",
  jobber: { accountId: "account-A", jobId: "job-1", visitId: "visit-1", jobNumber: 7802, webUri: "https://secure.getjobber.com/jobs/7802" },
};

const upcomingVisit = { id: "visit-1", isComplete: false, completedAt: null, visitStatus: "UPCOMING", startAt: start, endAt: end };
const completedVisit = { id: "visit-1", isComplete: true, completedAt, visitStatus: "COMPLETED", startAt: start, endAt: end };
const invoice = {
  id: "inv-1", invoiceNumber: "4521", invoiceStatus: "paid", issuedDate: "2026-12-04T01:00:00Z",
  amounts: { total: 216.51 }, jobs: page({ id: "job-1" }),
};

function jobRecord(overrides = {}) {
  return {
    accountId: "account-A",
    job: {
      id: "job-1", jobNumber: 7802, jobStatus: "upcoming", completedAt: null,
      visits: page(upcomingVisit), invoices: page(), visitGenerationInProgress: false, visitReschedulingInProgress: false,
      ...overrides,
    },
  };
}

async function fixture(t, { job = jobRecord(), visitJob = null, invoiceJobs = null } = {}) {
  const db = await createPgliteDb();
  t.after(() => db.close());
  let clockNow = now;
  const clock = () => clockNow;
  const store = createStore(db, { clock });
  await store.init();
  await db.query(`insert into bob.auth_users(id,email,name,role,status,password_salt,password_hash,created,updated)
    values('owner','owner@example.test','Test Owner','master','active','test','test',0,0)`);
  await store.insertAppointment(appointment);
  const messages = [];
  const sendgrid = { configured: true, async sendEmail(to, message) {
    messages.push({ to, ...message });
    return { status: "accepted", messageId: "mail-" + messages.length };
  } };
  const jobber = {
    readReportJobs: async ids => new Map(ids.map(id => [id, id === "job-1" ? job : null]).filter(([, record]) => record)),
    readVisitJob: async id => visitJob ? visitJob(id) : { accountId: "account-A", visit: { id, job: { id: "job-1" } }, jobId: "job-1" },
    readInvoiceJobs: async id => invoiceJobs ? invoiceJobs(id) : { accountId: "account-A", invoice: { id, jobs: page({ id: "job-1" }) }, jobIds: ["job-1"] },
    readCancellationJob: async id => ({ accountId: "account-A", job: { id, visitGenerationInProgress: false, visitReschedulingInProgress: false, visits: page(upcomingVisit) } }),
    accountIdentity: async () => ({ id: "account-A" }),
  };
  const sync = createCancellationSync({ store, jobber, sendgrid, env, clock });
  return {
    db, store, jobber, sendgrid, sync, messages, clock,
    setJob(next) { job = next; },
    advance(ms) { clockNow += ms; },
    appointment: async () => store.appointment(appointment.id),
    row: async () => (await db.query("select start_ms, end_ms, jobber_visit_id, data from bob.appointments where id=$1", [appointment.id]))[0],
  };
}

function signed(topic, itemId, occurredAt = "2026-12-03T17:00:00.000Z") {
  const event = { appId: "app-A", accountId: "account-A", topic, itemId, occurredAt };
  const raw = Buffer.from(JSON.stringify({ data: { webHookEvent: event } }));
  const signature = createHmac("sha256", env.JOBBER_CLIENT_SECRET).update(raw).digest("base64");
  return verifyJobberWebhook(raw, { "x-jobber-hmac-sha256": signature }, env);
}

test("webhook allowlist accepts cancellation and lifecycle topics and ignores unknown topics", () => {
  assert.deepEqual([...cancellationTopics], ["JOB_DESTROY", "VISIT_DESTROY", "JOB_CLOSED", "VISIT_UPDATE"]);
  assert.deepEqual([...lifecycleTopics], ["VISIT_COMPLETE", "JOB_UPDATE", "INVOICE_CREATE", "INVOICE_UPDATE", "INVOICE_DESTROY"]);
  assert.equal(jobberWebhookTopics.includes("APP_DISCONNECT"), true);
  for (const topic of jobberWebhookTopics) {
    const itemId = topic.startsWith("INVOICE_") ? "inv-1" : topic.startsWith("VISIT_") ? "visit-1" : "job-1";
    assert.equal(signed(topic, itemId).topic, topic);
  }
  const raw = Buffer.from(JSON.stringify({ data: { webHookEvent: { appId: "app-A", accountId: "account-A", topic: "CLIENT_UPDATE", itemId: "client-1", occurredAt: "2026-12-03T17:00:00.000Z" } } }));
  const signature = createHmac("sha256", env.JOBBER_CLIENT_SECRET).update(raw).digest("base64");
  assert.equal(verifyJobberWebhook(raw, { "x-jobber-hmac-sha256": signature }, env), null);
});

test("visit events fall back from a regenerated visit ID to the parent job", async t => {
  const h = await fixture(t, {
    visitJob: async id => id === "visit-2"
      ? { accountId: "account-A", visit: { id, job: { id: "job-1" } }, jobId: "job-1" }
      : { accountId: "account-A", visit: null, jobId: null },
  });
  const matched = await matchLifecycleAppointments({
    store: h.store, jobber: h.jobber,
    event: { topic: "VISIT_COMPLETE", itemId: "visit-2", accountId: "account-A" },
  });
  assert.deepEqual(matched.map(row => row.id), [appointment.id]);
  const missed = await matchLifecycleAppointments({
    store: h.store, jobber: h.jobber,
    event: { topic: "VISIT_COMPLETE", itemId: "visit-missing", accountId: "account-A" },
  });
  assert.deepEqual(missed, []);
});

test("invoice create, update and destroy match ChatDaddy jobs, including a destroyed invoice snapshot", async t => {
  const h = await fixture(t);
  for (const topic of ["INVOICE_CREATE", "INVOICE_UPDATE"]) {
    const matched = await matchLifecycleAppointments({
      store: h.store, jobber: h.jobber, event: { topic, itemId: "inv-1", accountId: "account-A" },
    });
    assert.deepEqual(matched.map(row => row.id), [appointment.id]);
  }
  h.jobber.readInvoiceJobs = async () => ({ accountId: "account-A", invoice: null, jobIds: [] });
  assert.deepEqual(await matchLifecycleAppointments({
    store: h.store, jobber: h.jobber, event: { topic: "INVOICE_DESTROY", itemId: "inv-1", accountId: "account-A" },
  }), []);
  const current = await h.appointment();
  await h.store.updateAppointment({ ...current, jobberStatus: { invoiceId: "inv-1", invoiceIds: ["inv-1"] } }, current.revision ?? 1);
  const destroyed = await matchLifecycleAppointments({
    store: h.store, jobber: h.jobber, event: { topic: "INVOICE_DESTROY", itemId: "inv-1", accountId: "account-A" },
  });
  assert.deepEqual(destroyed.map(row => row.id), [appointment.id]);
});

test("a verified reschedule updates times and regenerated visit IDs, then dedupes the same window", async t => {
  const moved = { id: "visit-2", isComplete: false, completedAt: null, visitStatus: "UPCOMING", startAt: laterStart, endAt: laterEnd };
  const h = await fixture(t, { job: jobRecord({ visits: page(moved) }) });
  const event = signed("JOB_UPDATE", "job-1");
  await h.sync.processEvent(await h.sync.enqueue(event));
  const saved = await h.appointment();
  const row = await h.row();
  assert.equal(saved.scheduledAt, laterStart);
  assert.equal(saved.jobber.visitId, "visit-2");
  assert.equal(Number(row.start_ms), Date.parse(laterStart));
  assert.equal(Number(row.end_ms), Date.parse(laterEnd));
  assert.equal(row.jobber_visit_id, "visit-2");
  assert.equal(saved.jobberStatus.rescheduledFrom, start);
  assert.equal(saved.jobberStatus.rescheduledTo, laterStart);
  assert.equal(h.messages.filter(message => /rescheduled/.test(message.subject)).length, 1);
  assert.match(h.messages[0].text, /Arizona time/);
  assert.match(h.messages[0].text, /7802/);
  assert.match(h.messages[0].text, /secure.getjobber.com/);
  assert.match(h.messages[0].text, /Previous appointment:.*11:00 AM.*12:00 PM/);
  assert.match(h.messages[0].text, /New appointment:.*11:00 AM.*12:00 PM/);

  await h.sync.processEvent(await h.sync.enqueue({ ...event, occurredAt: "2026-12-03T17:01:00.000Z" }));
  assert.equal(h.messages.filter(message => /rescheduled/.test(message.subject)).length, 1);

  const secondStart = "2026-12-05T18:00:00.000Z", secondEnd = "2026-12-05T19:00:00.000Z";
  h.setJob(jobRecord({ visits: page({ ...moved, startAt: secondStart, endAt: secondEnd }) }));
  await h.sync.processEvent(await h.sync.enqueue({ ...event, occurredAt: "2026-12-03T17:02:00.000Z" }));
  assert.equal((await h.appointment()).scheduledAt, secondStart);
  assert.equal(h.messages.filter(message => /rescheduled/.test(message.subject)).length, 2);
});

test("a duration-only Jobber edit saves the new end time and sends no reschedule email", async t => {
  const longerEnd = "2026-12-03T19:30:00.000Z";
  const h = await fixture(t);
  h.setJob(jobRecord({ visits: page({ ...upcomingVisit, endAt: longerEnd }) }));
  await h.sync.processEvent(await h.sync.enqueue(signed("JOB_UPDATE", "job-1")));
  const saved = await h.appointment();
  const row = await h.row();
  assert.equal(saved.scheduledAt, start);
  assert.equal(saved.durationMins, 90);
  assert.equal(Number(row.start_ms), Date.parse(start));
  assert.equal(Number(row.end_ms), Date.parse(longerEnd));
  assert.equal(saved.jobberStatus.rescheduledFrom, null);
  assert.equal(h.messages.filter(message => /rescheduled/.test(message.subject)).length, 0);
});

test("a real start-time change emails the previous and new start and end", async t => {
  const moved = { id: "visit-1", isComplete: false, completedAt: null, visitStatus: "UPCOMING", startAt: laterStart, endAt: laterEnd };
  const h = await fixture(t, { job: jobRecord({ visits: page(moved) }) });
  await h.sync.processEvent(await h.sync.enqueue(signed("VISIT_UPDATE", "visit-1")));
  const mail = h.messages.find(message => /rescheduled/.test(message.subject));
  assert.ok(mail, "a start-time change sends a reschedule email");
  assert.match(mail.text, /Previous appointment: Dec 3, 2026, 11:00 AM – Dec 3, 2026, 12:00 PM \(Arizona time\)/);
  assert.match(mail.text, /New appointment: Dec 4, 2026, 11:00 AM – Dec 4, 2026, 12:00 PM \(Arizona time\)/);
  assert.equal((await h.appointment()).scheduledAt, laterStart);
  assert.equal((await h.appointment()).durationMins, 60);
});

test("completion and invoice notices stay in parity with verifyReportAppointments and persist jobberStatus", async t => {
  const completedJob = jobRecord({
    jobStatus: "archived", completedAt, visits: page(completedVisit), invoices: page(invoice),
  });
  const h = await fixture(t, { job: completedJob });
  const expected = (await verifyReportAppointments({
    appointments: [appointment], now,
    jobber: { readReportJobs: async () => new Map([["job-1", completedJob]]) },
  })).get(appointment.id);
  assert.equal(expected.status, "completed");
  assert.equal(expected.invoiceNumber, "4521");
  assert.equal(expected.revenueCents, 21651);

  await h.sync.processEvent(await h.sync.enqueue(signed("VISIT_COMPLETE", "visit-1")));
  const saved = await h.appointment();
  assert.equal(saved.jobberStatus.state, expected.status);
  assert.equal(saved.jobberStatus.completedAt, expected.completedAt);
  assert.equal(saved.jobberStatus.invoicedOn, expected.invoicedOn);
  assert.equal(saved.jobberStatus.invoiceNumber, expected.invoiceNumber);
  assert.equal(saved.jobberStatus.invoiceTotalCents, expected.revenueCents);
  assert.equal(saved.jobberStatus.invoiceStatus, "paid");
  assert.ok(saved.jobberStatus.checkedAt);
  assert.equal(h.messages.filter(message => /completed/.test(message.subject)).length, 1);
  assert.equal(h.messages.filter(message => /invoiced/.test(message.subject)).length, 1);
  assert.match(h.messages.find(message => /invoiced/.test(message.subject)).text, /\$216\.51/);

  await h.sync.processEvent(await h.sync.enqueue(signed("INVOICE_UPDATE", "inv-1", "2026-12-04T18:00:00.000Z")));
  assert.equal(h.messages.filter(message => /completed/.test(message.subject)).length, 1);
  assert.equal(h.messages.filter(message => /invoiced/.test(message.subject)).length, 1);

  const openJob = jobRecord({ jobStatus: "active", completedAt: null, visits: page({ ...completedVisit }), invoices: page() });
  const open = await fixture(t, { job: openJob });
  const openCheck = (await verifyReportAppointments({
    appointments: [appointment], now,
    jobber: { readReportJobs: async () => new Map([["job-1", openJob]]) },
  })).get(appointment.id);
  assert.notEqual(openCheck.status, "completed");
  await applyLifecycleEvent({
    store: open.store, jobber: open.jobber, sendgrid: open.sendgrid, env, clock: open.clock,
    appointment: await open.appointment(), event: signed("VISIT_COMPLETE", "visit-1"),
  });
  assert.equal((await open.appointment()).jobberStatus.state, openCheck.status);
  assert.equal(open.messages.length, 0);
});

test("lifecycle email kinds are accepted once by deliverEmailOnce", async () => {
  const records = new Map();
  let calls = 0;
  const store = {
    db: { query: async (_sql, [key, record]) => { if (records.has(key)) return []; records.set(key, JSON.parse(record)); return [{ key }]; } },
    kvGet: async key => records.get(key), kvSet: async (key, value) => records.set(key, value), log: async () => {},
  };
  const args = {
    store, to: "owner@example.test", enabled: true, configured: true,
    message: { subject: "Test", text: "Body" },
    sendEmail: async () => { calls++; return { status: "accepted", messageId: "msg" }; },
    clock: () => 100,
  };
  for (const [kind, id] of [
    ["booking_rescheduled", "DVS-LIFE-1:1796407200000"],
    ["booking_completed", "DVS-LIFE-1"],
    ["booking_invoiced", "DVS-LIFE-1:4521"],
  ]) {
    assert.equal((await deliverEmailOnce({ ...args, kind, id })).status, "accepted");
    assert.equal((await deliverEmailOnce({ ...args, kind, id })).status, "already_attempted");
  }
  assert.equal(calls, 3);
  assert.equal((await deliverEmailOnce({ ...args, kind: "booking_rescheduled", id: "DVS-LIFE-1:1796493600000" })).status, "accepted");
  assert.equal(calls, 4);
});

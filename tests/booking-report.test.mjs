// The Custom-AIs booking report: one email per confirmed ChatDaddy booking with running counts,
// revenue and commission for the week, billing cycle and year (Arizona time).

import test from "node:test";
import assert from "node:assert/strict";
import { bookingTotals, bookingReportEmail, billingCycleLabel, BOOKING_REPORT_TO, COMMISSION_CENTS } from "../server/booking-report.mjs";
import { createSendGrid } from "../server/sendgrid.mjs";
import { createAdminAuth } from "../server/admin-auth.mjs";
import { describeActivity } from "../shared/activity-text.mjs";
import { harness, contact } from "./helpers.mjs";

const appt = (id, createdAt, price, extra = {}) => ({ id, createdAt, price, source: "ai_bot", status: "confirmed", ...extra });

test("counts, revenue and commission follow Arizona weeks (Monday start), billing cycles and years", () => {
  assert.equal(BOOKING_REPORT_TO, "bookings@custom-ais.com");
  assert.equal(COMMISSION_CENTS, 1200);
  const list = [
    appt("A", "2026-10-30T18:00:00Z", 179), // Fri Oct 30: same billing cycle (Oct 15 – Nov 14), same year
    appt("B", "2026-11-02T06:30:00Z", 299), // Sun Nov 1, 11:30 PM Arizona: previous week, this cycle
    appt("C", "2026-11-03T17:00:00Z", 224), // Tue Nov 3
    appt("X1", "2026-11-03T18:00:00Z", 500, { status: "failed" }),
    appt("X2", "2026-11-03T18:00:00Z", 500, { status: "cancelled" }),
    appt("X3", "2026-11-03T18:00:00Z", 500, { status: "action_needed" }),
    appt("X4", "2026-11-03T18:00:00Z", 500, { source: "office" }),
    appt("D", "2026-11-04T16:00:00Z", 349, { status: "completed" }),
    appt("L", "2026-11-05T16:00:00Z", 179), // booked after the one being reported
    appt("Y", "2025-12-31T20:00:00Z", 179), // last year
  ];
  const t = bookingTotals(list, list.find((a) => a.id === "D"));
  assert.equal(t.weekStart, "2026-11-02");
  assert.deepEqual(t.week, { number: 2, revenueCents: 22400 + 34900, commissionCents: 2400 }, "C and D; B was Sunday night in Arizona");
  assert.equal(t.cycleStart, "2026-10-15");
  assert.equal(t.cycleEndExclusive, "2026-11-15");
  assert.equal(t.cycleLabel, "Oct 15 – Nov 14");
  assert.deepEqual(t.month, { number: 4, revenueCents: 17900 + 29900 + 22400 + 34900, commissionCents: 4800 });
  assert.deepEqual(t.year, { number: 4, revenueCents: 17900 + 29900 + 22400 + 34900, commissionCents: 4800 });
  assert.equal(t.jobCents, 34900);
  assert.equal(t.yearLabel, "2026");
  assert.equal(bookingTotals(list, list.find((a) => a.id === "D"), { commissionCents: 1500 }).month.commissionCents, 6000);
});

test("billing-cycle totals count the 14th in the closing cycle and restart at #1 on the 15th", () => {
  const list = [
    appt("prev", "2026-11-20T18:00:00Z", 179),
    appt("close", "2026-12-14T18:00:00Z", 224), // Dec 14 Arizona: last day of Nov 15 – Dec 14
    appt("open", "2026-12-15T18:00:00Z", 349), // Dec 15 Arizona: first day of Dec 15 – Jan 14
  ];
  const closing = bookingTotals(list, list.find((a) => a.id === "close"));
  assert.equal(closing.cycleStart, "2026-11-15");
  assert.equal(closing.cycleLabel, "Nov 15 – Dec 14");
  assert.deepEqual(closing.month, { number: 2, revenueCents: 17900 + 22400, commissionCents: 2400 });
  const opening = bookingTotals(list, list.find((a) => a.id === "open"));
  assert.equal(opening.cycleStart, "2026-12-15");
  assert.equal(opening.cycleLabel, "Dec 15 – Jan 14");
  assert.deepEqual(opening.month, { number: 1, revenueCents: 34900, commissionCents: 1200 });
  assert.equal(opening.week.number, closing.week.number + 1, "week totals stay Monday-start and keep counting across the cycle boundary");
  assert.equal(opening.year.number, 3);
});

test("the billing cycle crosses the year boundary from Dec 15 through Jan 14", () => {
  const list = [
    appt("dec", "2026-12-20T18:00:00Z", 179),
    appt("jan", "2027-01-10T18:00:00Z", 224),
    appt("next", "2027-01-15T18:00:00Z", 349),
  ];
  const t = bookingTotals(list, list.find((a) => a.id === "jan"));
  assert.equal(t.cycleStart, "2026-12-15");
  assert.equal(t.cycleEndExclusive, "2027-01-15");
  assert.equal(t.cycleLabel, "Dec 15 – Jan 14");
  assert.equal(billingCycleLabel("2027-01-14T18:00:00Z"), "Dec 15 – Jan 14");
  assert.deepEqual(t.month, { number: 2, revenueCents: 17900 + 22400, commissionCents: 2400 });
  assert.equal(t.year.number, 1, "January bookings start a new calendar year");
  const next = bookingTotals(list, list.find((a) => a.id === "next"));
  assert.equal(next.cycleLabel, "Jan 15 – Feb 14");
  assert.equal(next.month.number, 1);
});

test("Arizona midnight, not UTC midnight, opens the next billing cycle", () => {
  const list = [
    appt("late", "2026-12-15T06:30:00Z", 179), // Dec 14, 11:30 PM Arizona; already Dec 15 in UTC
    appt("eve", "2026-12-15T06:59:59Z", 224), // last Arizona millisecond of Dec 14
    appt("midnight", "2026-12-15T07:00:00Z", 349), // Dec 15, 12:00 AM Arizona
  ];
  const late = bookingTotals(list, list.find((a) => a.id === "late"));
  assert.equal(late.cycleStart, "2026-11-15");
  assert.equal(late.cycleLabel, "Nov 15 – Dec 14");
  assert.equal(late.month.number, 1);
  const eve = bookingTotals(list, list.find((a) => a.id === "eve"));
  assert.equal(eve.cycleStart, "2026-11-15");
  assert.deepEqual(eve.month, { number: 2, revenueCents: 17900 + 22400, commissionCents: 2400 });
  const midnight = bookingTotals(list, list.find((a) => a.id === "midnight"));
  assert.equal(midnight.cycleStart, "2026-12-15");
  assert.equal(midnight.cycleLabel, "Dec 15 – Jan 14");
  assert.deepEqual(midnight.month, { number: 1, revenueCents: 34900, commissionCents: 1200 });
  assert.equal(midnight.year.number, 3);
});

test("a stored cycle start day other than 15 is used for booking-cycle totals", () => {
  const list = [
    appt("before", "2026-09-19T18:00:00Z", 179),
    appt("start", "2026-09-20T18:00:00Z", 224),
    appt("later", "2026-09-21T18:00:00Z", 349),
  ];
  const t = bookingTotals(list, list.find((a) => a.id === "later"), { cycleStartDay: 20 });
  assert.equal(t.cycleStartDay, 20);
  assert.equal(t.cycleStart, "2026-09-20");
  assert.equal(t.cycleLabel, "Sep 20 – Oct 19");
  assert.deepEqual(t.month, { number: 2, revenueCents: 22400 + 34900, commissionCents: 2400 });
});

test("the report email has the counts, commission, revenue, job and customer", () => {
  const a = {
    id: "DVS-TEST1", createdAt: "2026-11-04T16:00:00Z", price: 224, source: "ai_bot", status: "confirmed",
    customerName: "Jane <Doe>", phone: "+16235550100", phoneVerified: true, email: "jane@example.test", address: "19245 W Jackson St", city: "Buckeye", zip: "85326",
    package: "Premium 1-2-3 See-It-Clean", lineItems: [{ name: "Premium 1-2-3 See-It-Clean", cents: 17900 }, { name: "Stacked Washer/Dryer Setup", cents: 4500 }],
    scheduledAt: "2026-11-10T17:00:00Z", durationMins: 75, technicianName: "Ryan", jobber: { jobNumber: 101 },
    property: { stories: "1-story", power: "Electric", mount: "Stacked", symptoms: ["two"] }, concerns: ["Takes forever to dry"], smsConsent: true,
  };
  const totals = { commissionCents: 1200, jobCents: 22400, weekStart: "2026-11-02", yearLabel: "2026", week: { number: 2, revenueCents: 57300, commissionCents: 2400 }, month: { number: 3, revenueCents: 87200, commissionCents: 3600 }, year: { number: 40, revenueCents: 812300, commissionCents: 48000 } };
  const { subject, html, text } = bookingReportEmail(a, totals, { businessName: "Dryer Vent Squad West Valley" });
  assert.equal(subject, "ChatDaddy booking #3 in Oct 15 – Nov 14: Jane <Doe> · Premium 1-2-3 See-It-Clean ($224)");
  for (const body of [text, html]) {
    assert.match(body, /\$872/, "the billing cycle's running revenue");
    assert.match(body, /DVS-TEST1/);
    assert.match(body, /Tuesday, Nov 10, 2026 · 10:00 AM \(arrival window 9:30–10:30 AM\) · Arizona time/);
    assert.match(body, /#101/);
    assert.match(body, /\(623\) 555-0100 \(verified\)/);
    assert.match(body, /Takes about 2 cycles/);
    assert.match(body, /jane@example\.test/);
    assert.match(body, /19245 W Jackson St, Buckeye, AZ 85326/);
    assert.match(body, /Stacked Washer\/Dryer Setup/);
  }
  assert.match(text, /This week \(from Nov 2\): booking #2 · booked value \$573 · estimated commission \$24/);
  assert.match(text, /Oct 15 – Nov 14: booking #3 · booked value \$872 · estimated commission \$36 \(3 × \$12\)/);
  assert.match(text, /2026: booking #40 · booked value \$8,123 · estimated commission \$480/);
  assert.match(text, /Job value: \$224/);
  assert.match(html, /Oct 15 – Nov 14/);
  assert.match(html, /Oct 15 – Nov 14 so far:/);
  assert.match(html, /3 × \$12 = \$36/);
  assert.match(html, /Jane &lt;Doe&gt;/, "customer text is escaped in HTML");
  assert.doesNotMatch(html, /Jane <Doe>/);
  assert.doesNotMatch(subject, /November/);
  assert.doesNotMatch(html, /November/);
  assert.doesNotMatch(text, /November/);
});

test("the report email labels a year-boundary cycle as Dec 15 – Jan 14 and keeps week and year totals", () => {
  const a = {
    id: "DVS-YEAR", createdAt: "2027-01-10T18:00:00Z", price: 179, source: "ai_bot", status: "confirmed",
    customerName: "Year Boundary", phone: "6235550100", email: "year@example.test", address: "100 W Test St", city: "Buckeye", zip: "85326",
    package: "Premium 1-2-3 See-It-Clean", scheduledAt: "2027-01-20T17:00:00Z",
  };
  const totals = bookingTotals([a], a);
  const { subject, html, text } = bookingReportEmail(a, totals);
  assert.equal(subject, "ChatDaddy booking #1 in Dec 15 – Jan 14: Year Boundary · Premium 1-2-3 See-It-Clean ($179)");
  assert.match(html, /Week of Jan 4/);
  assert.match(html, />Dec 15 – Jan 14</);
  assert.match(html, /Dec 15 – Jan 14 so far:/);
  assert.match(html, />2027</);
  assert.match(text, /This week \(from Jan 4\): booking #1 · booked value \$179 · estimated commission \$12/);
  assert.match(text, /Dec 15 – Jan 14: booking #1 · booked value \$179 · estimated commission \$12 \(1 × \$12\)/);
  assert.match(text, /2027: booking #1 · booked value \$179 · estimated commission \$12/);
  assert.doesNotMatch(subject + html + text, /January|December/);
});

function mailer() {
  const api = { configured: true, calls: [], async sendEmail(to, message) { api.calls.push({ to, ...message }); return { status: "accepted", messageId: `m-${api.calls.length}` }; } };
  return api;
}
const reports = (sendgrid) => sendgrid.calls.filter((c) => c.to === "bookings@custom-ais.com");

test("a marked tester can still book but is omitted from new booking emails and running fees", async t => {
  const sendgrid = mailer();
  const h = await harness(t, { sendgrid, env: { BOOKING_EMAIL_PROVIDER: "sendgrid", BOOKING_REPORT_EMAIL: undefined } });
  const first = await h.book("cleaning", contact);
  const seed = await h.store.appointment(first.data.receipt.id);
  await h.store.kvSet("billing:tester:" + seed.id, { accountId: seed.jobber.accountId, jobId: seed.jobber.jobId });
  assert.equal(reports(sendgrid).length, 1);
  const repeat = await h.book("cleaning", { ...contact, email: "another@example.test" });
  assert.equal(repeat.status, 201);
  assert.equal((await h.store.appointment(repeat.data.receipt.id)).status, "confirmed");
  assert.equal(reports(sendgrid).length, 1, "a repeated test does not trigger another operator report");
  const other = await h.book("cleaning", { ...contact, name: "Another Person", email: "real@example.test" });
  assert.equal(other.status, 201);
  assert.equal(reports(sendgrid).length, 2);
  assert.match(reports(sendgrid)[1].subject, /booking #3 in .*Another Person/);
  assert.match(reports(sendgrid)[1].text, /commission \$12 \(1 × \$12\)/);
});

test("persisted booking numbers stay put after an earlier booking is cancelled or excluded", async (t) => {
  const sendgrid = mailer();
  const h = await harness(t, { sendgrid, env: { BOOKING_EMAIL_PROVIDER: "sendgrid", BOOKING_REPORT_EMAIL: undefined } });
  const first = await h.book("cleaning", { ...contact, email: "one@example.test" });
  const second = await h.book("cleaning", { ...contact, name: "Second Customer", email: "two@example.test" });
  assert.equal(first.status, 201, JSON.stringify(first.data));
  assert.equal(second.status, 201, JSON.stringify(second.data));
  const cancelled = await h.store.appointment(first.data.receipt.id);
  cancelled.status = "cancelled";
  cancelled.revision = (cancelled.revision ?? 0) + 1;
  await h.store.updateAppointment(cancelled, cancelled.revision - 1);
  const third = await h.book("cleaning", { ...contact, name: "Third Customer", email: "three@example.test" });
  assert.equal(third.status, 201, JSON.stringify(third.data));
  const sent = reports(sendgrid);
  assert.equal(sent.length, 3);
  assert.match(sent[2].subject, /^ChatDaddy booking #3 in Sep 15 – Oct 14:.*Third Customer/);
  assert.match(sent[2].text, /Sep 15 – Oct 14: booking #3/);
  assert.equal((await h.store.appointment(first.data.receipt.id)).bookingNumber, 1);
  assert.equal((await h.store.appointment(second.data.receipt.id)).bookingNumber, 2);
  assert.equal((await h.store.appointment(third.data.receipt.id)).bookingNumber, 3);
});

test("every confirmed ChatDaddy booking emails bookings@custom-ais.com once, numbered in order", async (t) => {
  const sendgrid = mailer();
  const h = await harness(t, { sendgrid, env: { BOOKING_EMAIL_PROVIDER: "sendgrid", BOOKING_REPORT_EMAIL: undefined } });
  const first = await h.book("cleaning", { ...contact, email: "one@example.test" });
  assert.equal(first.status, 201, JSON.stringify(first.data));
  const second = await h.book("cleaning", { ...contact, name: "Second Customer", email: "two@example.test" });
  assert.equal(second.status, 201, JSON.stringify(second.data));
  const sent = reports(sendgrid);
  assert.equal(sent.length, 2, "the default recipient is bookings@custom-ais.com");
  assert.match(sent[0].subject, /^ChatDaddy booking #1 in Sep 15 – Oct 14:/);
  assert.match(sent[1].subject, /^ChatDaddy booking #2 in Sep 15 – Oct 14:.*Second Customer/);
  assert.match(sent[1].html, /Sep 15 – Oct 14 so far:/);
  assert.match(sent[1].text, /Sep 15 – Oct 14: booking #2/);
  assert.match(sent[1].text, /commission \$24 \(2 × \$12\)/);
  assert.match(sent[1].text, /Only jobs verified complete in Jobber count toward billing/);
  assert.doesNotMatch(sent[1].text, /billable bookings|net commission/);
  assert.equal(await h.store.kvGet("billing:cycle"), null, "a new booking never closes or evaluates the billing ledger");
  assert.match(sent[1].text, /booked value \$358/, "running revenue: two $179 cleanings");
  const kv = await h.store.kvGet(`email-notification:booking_report:${second.data.receipt.id}`);
  assert.equal(kv.status, "accepted");
});

test("booking reports use billing:cycle.cycleStartDay and default to the 15th", async (t) => {
  const sendgrid = mailer();
  const h = await harness(t, { sendgrid, env: { BOOKING_EMAIL_PROVIDER: "sendgrid", BOOKING_REPORT_EMAIL: undefined } });
  await h.store.kvSet("billing:cycle", { version: 1, cycleStartDay: 20, start: "2026-09-20", end: "2026-10-20" });
  assert.equal((await h.book("cleaning", { ...contact, email: "cycle@example.test" })).status, 201);
  const [mail] = reports(sendgrid);
  assert.match(mail.subject, /^ChatDaddy booking #1 in Sep 20 – Oct 19:/);
  assert.match(mail.html, /Sep 20 – Oct 19 so far:/);
  assert.match(mail.text, /Sep 20 – Oct 19: booking #1/);
  assert.equal((await h.store.kvGet("billing:cycle")).cycleStartDay, 20, "sending the report does not rewrite the billing cycle");
});

test("office-entered appointments don't send the report, and BOOKING_REPORT_EMAIL can change or stop it", async (t) => {
  const sendgrid = mailer();
  const h = await harness(t, { sendgrid, env: { BOOKING_EMAIL_PROVIDER: "sendgrid", BOOKING_REPORT_EMAIL: "reports@example.test" } });
  const cookie = await h.login();
  const office = await h.call("/api/admin/appointments", { method: "POST", cookie, body: { ...contact, route: "cleaning", scheduledAt: "2026-09-23T16:00:00Z" } });
  assert.equal(office.status, 201, JSON.stringify(office.data));
  assert.equal(sendgrid.calls.filter((c) => c.to === "reports@example.test").length, 0, "only ChatDaddy bookings are reported");
  assert.equal((await h.book("cleaning")).status, 201);
  assert.equal(sendgrid.calls.filter((c) => c.to === "reports@example.test").length, 1);

  const quiet = mailer();
  const off = await harness(t, { sendgrid: quiet, env: { BOOKING_EMAIL_PROVIDER: "sendgrid", BOOKING_REPORT_EMAIL: "off" } });
  assert.equal((await off.book("cleaning")).status, 201);
  assert.equal(quiet.calls.filter((c) => /ChatDaddy booking/.test(c.subject)).length, 0);
});

test("the report doesn't depend on customer email confirmations, and a booking still succeeds if it fails", async (t) => {
  const sendgrid = mailer();
  const h = await harness(t, { sendgrid, env: { BOOKING_EMAIL_PROVIDER: "sendgrid", BOOKING_REPORT_EMAIL: undefined }, config: { emailConfirmations: false } });
  assert.equal((await h.book("cleaning", { ...contact, email: "customer@example.test" })).status, 201);
  assert.equal(sendgrid.calls.filter((c) => c.to === "customer@example.test").length, 0, "customer emails stay off");
  assert.equal(reports(sendgrid).length, 1);

  const broken = { configured: true, async sendEmail() { throw Object.assign(new Error("down"), { uncertain: true }); } };
  const h2 = await harness(t, { sendgrid: broken, env: { BOOKING_EMAIL_PROVIDER: "sendgrid", BOOKING_REPORT_EMAIL: undefined } });
  const r = await h2.book("cleaning");
  assert.equal(r.status, 201, "a failed report never undoes a booking");
});

const reportLogs = async (store, appointmentId) =>
  (await store.activity({ limit: 100 })).items.filter((item) => item.kind === "booking_report.result" && (!appointmentId || item.details?.appointmentId === appointmentId));

async function masterSession(h) {
  const password = "Synthetic-local-account-password-2026";
  await h.login();
  const auth = createAdminAuth({ store: h.store, clock: h.store.clock });
  const claim = await auth.prepareOwnerBootstrap({ email: "owner@example.test", name: "Synthetic Owner" });
  assert.equal((await h.call("/api/admin/owner-bootstrap/accept", { method: "POST", body: { token: claim.token, password } })).status, 200);
  const login = await h.call("/api/admin/login", { method: "POST", body: { email: "owner@example.test", password } });
  await auth.activateNamedMode({ ownerId: claim.user.id });
  return { password, master: login.cookie, auth, ownerId: claim.user.id };
}

test("a SendGrid rejection still confirms the booking and stores the provider HTTP status", async (t) => {
  const sgEnv = {
    SENDGRID_API_KEY: "fake-private-key",
    SENDGRID_FROM_EMAIL: "office@example.com",
    SENDGRID_FROM_NAME: "Test Office",
    SENDGRID_SENDER_VERIFIED: "true",
  };
  const sendgrid = createSendGrid({
    env: sgEnv,
    fetchImpl: async () => new Response(JSON.stringify({ errors: [{ message: "from address does not match a verified Sender Identity" }] }), { status: 403 }),
  });
  const h = await harness(t, { sendgrid, env: { ...sgEnv, BOOKING_EMAIL_PROVIDER: "sendgrid", BOOKING_REPORT_EMAIL: undefined } });
  const booked = await h.book("cleaning");
  assert.equal(booked.status, 201, JSON.stringify(booked.data));
  const kv = await h.store.kvGet(`email-notification:booking_report:${booked.data.receipt.id}`);
  assert.equal(kv.status, "rejected");
  assert.equal(kv.providerStatus, 403);
  assert.match(String(kv.providerError || ""), /verified Sender Identity/);
  assert.equal(JSON.stringify(kv).includes(sgEnv.SENDGRID_API_KEY), false);
  const [log] = await reportLogs(h.store, booked.data.receipt.id);
  assert.equal(log.details.status, "rejected");
  assert.equal(log.details.providerStatus, 403);
  assert.equal(log.details.reason, "provider_rejected");
});

test("SendGrid sender-identity URLs are scrubbed from stored results, logs, warnings, activity text, and resend", async (t) => {
  const docsUrl = "https://sendgrid.com/docs/for-developers/sending-email/sender-identity/";
  const sgEnv = {
    SENDGRID_API_KEY: "fake-private-key",
    SENDGRID_FROM_EMAIL: "office@example.com",
    SENDGRID_FROM_NAME: "Test Office",
    SENDGRID_SENDER_VERIFIED: "true",
  };
  const sendgrid = createSendGrid({
    env: sgEnv,
    fetchImpl: async () => new Response(JSON.stringify({
      errors: [{
        message: `The from address does not match a verified Sender Identity. Mail cannot be sent until this error is resolved. Visit ${docsUrl}`,
        field: "from",
        help: docsUrl,
      }],
    }), { status: 403 }),
  });
  const warns = [];
  const originalWarn = console.warn;
  console.warn = (...args) => { warns.push(args); originalWarn(...args); };
  t.after(() => { console.warn = originalWarn; });

  const h = await harness(t, { sendgrid, env: { ...sgEnv, BOOKING_EMAIL_PROVIDER: "sendgrid", BOOKING_REPORT_EMAIL: undefined } });
  const booked = await h.book("cleaning");
  assert.equal(booked.status, 201, JSON.stringify(booked.data));
  const id = booked.data.receipt.id;
  const kvRows = await h.db.query("select key, value from bob.kv where key like 'email-notification:%'");
  assert.ok(kvRows.some((row) => row.key === `email-notification:booking_report:${id}`));
  for (const row of kvRows) assert.equal(JSON.stringify(row.value).includes("://"), false, row.key);

  const eventRows = await h.db.query("select kind, data from bob.events where kind like 'activity.email_notification.%' or kind = 'activity.booking_report.result'");
  assert.ok(eventRows.some((row) => row.kind === "activity.booking_report.result"));
  assert.ok(eventRows.some((row) => row.kind.startsWith("activity.email_notification.")));
  for (const row of eventRows) {
    assert.equal(JSON.stringify(row.data).includes("://"), false, row.kind);
    const text = describeActivity({ kind: row.kind.slice(9), details: row.data?.details || {} });
    assert.equal(JSON.stringify(text).includes("://"), false, `${row.kind} activity text`);
  }
  assert.equal(JSON.stringify(warns).includes("://"), false, "console.warn");

  const { master } = await masterSession(h);
  const resent = await h.call("/api/admin/booking-report/resend", { method: "POST", cookie: master, body: { appointmentId: id } });
  assert.equal(resent.status, 200, JSON.stringify(resent.data));
  assert.equal(JSON.stringify(resent.data).includes("://"), false, "resend response");
  const after = await h.store.kvGet(`email-notification:booking_report:${id}`);
  assert.equal(JSON.stringify(after).includes("://"), false);
});

test("each booking-report skip reason is returned and logged", async (t) => {
  const sendgrid = mailer();
  const off = await harness(t, { sendgrid, env: { BOOKING_EMAIL_PROVIDER: "sendgrid", BOOKING_REPORT_EMAIL: "off" } });
  const skipped = await off.book("cleaning");
  assert.equal(skipped.status, 201);
  assert.equal((await reportLogs(off.store, skipped.data.receipt.id))[0].details.reason, "recipient_off");

  const unconfigured = await harness(t, { sendgrid: { configured: false, async sendEmail() { throw new Error("unused"); } }, env: { BOOKING_EMAIL_PROVIDER: "sendgrid", BOOKING_REPORT_EMAIL: undefined } });
  const noSender = await unconfigured.book("cleaning");
  assert.equal(noSender.status, 201);
  assert.equal((await reportLogs(unconfigured.store, noSender.data.receipt.id))[0].details.reason, "sender_unconfigured");

  const h = await harness(t, { sendgrid: mailer(), env: { BOOKING_EMAIL_PROVIDER: "sendgrid", BOOKING_REPORT_EMAIL: undefined } });
  const { master } = await masterSession(h);
  await h.store.insertAppointment({
    id: "DVS-OFFICE", source: "phone_dispatch", status: "confirmed", customerName: "Office Customer",
    phone: "6235550100", email: "office@example.test", address: "100 W Test St", city: "Buckeye", zip: "85326",
    package: "Cleaning", price: 179, technicianId: "tech-ryan", scheduledAt: "2026-09-23T16:00:00Z",
    durationMins: 60, createdAt: "2026-09-21T20:00:00Z", revision: 1,
  });
  const office = await h.call("/api/admin/booking-report/resend", { method: "POST", cookie: master, body: { appointmentId: "DVS-OFFICE" } });
  assert.equal(office.status, 200, JSON.stringify(office.data));
  assert.equal(office.data.result.reason, "not_ai_bot");
  assert.equal((await reportLogs(h.store, "DVS-OFFICE"))[0].details.reason, "not_ai_bot");

  await h.store.insertAppointment({
    id: "DVS-PENDING", source: "ai_bot", status: "confirming", customerName: "Pending Customer",
    phone: "6235550101", email: "pending@example.test", address: "100 W Test St", city: "Buckeye", zip: "85326",
    package: "Cleaning", price: 179, technicianId: "tech-ryan", scheduledAt: "2026-09-23T17:00:00Z",
    durationMins: 60, createdAt: "2026-09-21T20:00:00Z", revision: 1,
  }, { status: "confirming" });
  const pending = await h.call("/api/admin/booking-report/resend", { method: "POST", cookie: master, body: { appointmentId: "DVS-PENDING" } });
  assert.equal(pending.data.result.reason, "not_confirmed");
  assert.equal((await reportLogs(h.store, "DVS-PENDING"))[0].details.reason, "not_confirmed");

  const booked = await h.book("cleaning", { ...contact, email: "tester@example.test" });
  assert.equal(booked.status, 201);
  const seed = await h.store.appointment(booked.data.receipt.id);
  await h.store.kvDel(`email-notification:booking_report:${seed.id}`);
  await h.store.kvSet("billing:tester:" + seed.id, { accountId: seed.jobber.accountId, jobId: seed.jobber.jobId });
  const tester = await h.call("/api/admin/booking-report/resend", { method: "POST", cookie: master, body: { appointmentId: seed.id } });
  assert.equal(tester.data.result.reason, "excluded_tester");
  assert.equal((await reportLogs(h.store, seed.id)).some((item) => item.details.reason === "excluded_tester"), true);
});

test("booking still returns 201 when booking_number assignment throws", async (t) => {
  const sendgrid = mailer();
  const h = await harness(t, { sendgrid, env: { BOOKING_EMAIL_PROVIDER: "sendgrid", BOOKING_REPORT_EMAIL: undefined } });
  const first = await h.book("cleaning", { ...contact, email: "first@example.test" });
  assert.equal(first.status, 201, JSON.stringify(first.data));
  await h.db.query("drop table bob.booking_counters");
  const booked = await h.book("cleaning", { ...contact, name: "Second Customer", email: "second@example.test" });
  assert.equal(booked.status, 201, JSON.stringify(booked.data));
  const saved = await h.store.appointment(booked.data.receipt.id);
  assert.equal(saved.status, "confirmed");
  assert.equal(saved.bookingNumber, undefined);
  const failures = (await h.store.activity({ limit: 100 })).items.filter((item) => item.kind === "booking_number.assign_failed");
  assert.equal(failures.some((item) => item.details?.appointmentId === booked.data.receipt.id), true);
});

test("resend refuses without admin auth, retries an unaccepted report, and no-ops after acceptance", async (t) => {
  let reject = true;
  const sendgrid = {
    configured: true,
    calls: [],
    async sendEmail(to, message) {
      sendgrid.calls.push({ to, ...message });
      if (reject && to === "bookings@custom-ais.com") {
        throw Object.assign(new Error("The email provider rejected this request."), { code: "SENDGRID_REJECTED", uncertain: false, httpStatus: 403, bodySummary: "forbidden sender" });
      }
      return { status: "accepted", messageId: `m-${sendgrid.calls.length}`, httpStatus: 202 };
    },
  };
  const h = await harness(t, { sendgrid, env: { BOOKING_EMAIL_PROVIDER: "sendgrid", BOOKING_REPORT_EMAIL: undefined } });
  const booked = await h.book("cleaning");
  assert.equal(booked.status, 201, JSON.stringify(booked.data));
  const id = booked.data.receipt.id;
  assert.equal((await h.store.kvGet(`email-notification:booking_report:${id}`)).status, "rejected");

  assert.equal((await h.call("/api/admin/booking-report/resend", { method: "POST", body: { appointmentId: id } })).status, 401);

  const { master, password, auth } = await masterSession(h);
  const issued = await h.call("/api/admin/users/invite", { method: "POST", cookie: master, body: { email: "office@example.test", name: "Office", permissions: ["appointments.view", "settings.connections.view"] } });
  await h.call("/api/admin/invite/accept", { method: "POST", body: { token: issued.data.token, password } });
  const member = (await h.call("/api/admin/login", { method: "POST", body: { email: "office@example.test", password } })).cookie;
  assert.equal((await h.call("/api/admin/booking-report/resend", { method: "POST", cookie: member, body: { appointmentId: id } })).status, 403);

  reject = false;
  const resent = await h.call("/api/admin/booking-report/resend", { method: "POST", cookie: master, body: { appointmentId: id } });
  assert.equal(resent.status, 200, JSON.stringify(resent.data));
  assert.equal(resent.data.result.status, "accepted");
  assert.equal(resent.data.resent, true);
  const reportCalls = () => sendgrid.calls.filter((c) => c.to === "bookings@custom-ais.com").length;
  assert.equal(reportCalls(), 2);

  const again = await h.call("/api/admin/booking-report/resend", { method: "POST", cookie: master, body: { appointmentId: id } });
  assert.equal(again.status, 200, JSON.stringify(again.data));
  assert.equal(again.data.resent, false);
  assert.equal(again.data.result.status, "accepted");
  assert.equal(reportCalls(), 2);
  void auth;
});

test("resend refuses a fresh attempting claim and recovers a stale or untimestamped one", async (t) => {
  const sendgrid = mailer();
  const h = await harness(t, { sendgrid, env: { BOOKING_EMAIL_PROVIDER: "sendgrid", BOOKING_REPORT_EMAIL: undefined } });
  const booked = await h.book("cleaning");
  assert.equal(booked.status, 201, JSON.stringify(booked.data));
  const id = booked.data.receipt.id;
  const key = `email-notification:booking_report:${id}`;
  const { master } = await masterSession(h);
  const reportCalls = () => reports(sendgrid).length;
  assert.equal(reportCalls(), 1);

  await h.store.kvSet(key, { status: "attempting", kind: "booking_report", recordId: id, at: h.now(), delivery: "not_confirmed" });
  const fresh = await h.call("/api/admin/booking-report/resend", { method: "POST", cookie: master, body: { appointmentId: id } });
  assert.equal(fresh.status, 200, JSON.stringify(fresh.data));
  assert.equal(fresh.data.resent, false);
  assert.equal(fresh.data.result.status, "attempting");
  assert.equal(reportCalls(), 1, "a fresh in-flight claim is not retried");

  await h.store.kvSet(key, { status: "attempting", kind: "booking_report", recordId: id, at: h.now() - 10 * 60_000 - 1, delivery: "not_confirmed" });
  const stale = await h.call("/api/admin/booking-report/resend", { method: "POST", cookie: master, body: { appointmentId: id } });
  assert.equal(stale.status, 200, JSON.stringify(stale.data));
  assert.equal(stale.data.resent, true);
  assert.equal(stale.data.result.status, "accepted");
  assert.equal(reportCalls(), 2, "an attempting claim older than 10 minutes is cleared and resent");

  await h.store.kvSet(key, { status: "attempting", kind: "booking_report", recordId: id, delivery: "not_confirmed" });
  const untimestamped = await h.call("/api/admin/booking-report/resend", { method: "POST", cookie: master, body: { appointmentId: id } });
  assert.equal(untimestamped.status, 200, JSON.stringify(untimestamped.data));
  assert.equal(untimestamped.data.resent, true);
  assert.equal(untimestamped.data.result.status, "accepted");
  assert.equal(reportCalls(), 3, "an attempting claim with no timestamp is treated as stale");
});

test("resent is true when a resend reaches SendGrid even if the provider rejects it", async (t) => {
  const sendgrid = {
    configured: true,
    calls: [],
    async sendEmail(to, message) {
      sendgrid.calls.push({ to, ...message });
      if (to === "bookings@custom-ais.com") {
        throw Object.assign(new Error("The email provider rejected this request."), { code: "SENDGRID_REJECTED", uncertain: false, httpStatus: 403, bodySummary: "forbidden sender" });
      }
      return { status: "accepted", messageId: `m-${sendgrid.calls.length}`, httpStatus: 202 };
    },
  };
  const h = await harness(t, { sendgrid, env: { BOOKING_EMAIL_PROVIDER: "sendgrid", BOOKING_REPORT_EMAIL: undefined } });
  const booked = await h.book("cleaning");
  assert.equal(booked.status, 201, JSON.stringify(booked.data));
  const id = booked.data.receipt.id;
  const { master } = await masterSession(h);
  const resent = await h.call("/api/admin/booking-report/resend", { method: "POST", cookie: master, body: { appointmentId: id } });
  assert.equal(resent.status, 200, JSON.stringify(resent.data));
  assert.equal(resent.data.resent, true);
  assert.equal(resent.data.result.status, "rejected");
  assert.equal(resent.data.result.providerStatus, 403);
  assert.equal(sendgrid.calls.filter((c) => c.to === "bookings@custom-ais.com").length, 2);
});

test("only the Master Admin can send a test report, and it says whether SendGrid accepted it", async (t) => {
  const password = "Synthetic-local-account-password-2026";
  const sendgrid = mailer();
  const h = await harness(t, { sendgrid, env: { BOOKING_EMAIL_PROVIDER: "sendgrid", BOOKING_REPORT_EMAIL: undefined } });
  const legacy = await h.login();
  const auth = createAdminAuth({ store: h.store, clock: h.store.clock });
  const claim = await auth.prepareOwnerBootstrap({ email: "owner@example.test", name: "Synthetic Owner" });
  assert.equal((await h.call("/api/admin/owner-bootstrap/accept", { method: "POST", body: { token: claim.token, password } })).status, 200);
  const login = await h.call("/api/admin/login", { method: "POST", body: { email: "owner@example.test", password } });
  await auth.activateNamedMode({ ownerId: claim.user.id });
  const master = login.cookie;
  const issued = await h.call("/api/admin/users/invite", { method: "POST", cookie: master, body: { email: "office@example.test", name: "Office", permissions: ["appointments.view", "settings.connections.view"] } });
  await h.call("/api/admin/invite/accept", { method: "POST", body: { token: issued.data.token, password } });
  const member = (await h.call("/api/admin/login", { method: "POST", body: { email: "office@example.test", password } })).cookie;

  assert.equal((await h.call("/api/admin/booking-report/test", { method: "POST", cookie: member, body: {} })).status, 403, "office users can't send it");
  assert.equal((await h.call("/api/admin/booking-report/test", { method: "POST", cookie: legacy, body: {} })).status, 401, "the old shared password no longer works once named accounts are on");
  const r = await h.call("/api/admin/booking-report/test", { method: "POST", cookie: master, body: {} });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.data, { status: "accepted", to: "bookings@custom-ais.com" });
  const [mail] = reports(sendgrid);
  assert.match(mail.subject, /^\[TEST\] ChatDaddy booking #1 in Sep 15 – Oct 14:/);
  assert.match(mail.text, /No appointment was booked/);
  assert.equal((await h.store.appointments()).length, 0, "a test books nothing");

  const bare = await harness(t, { env: { BOOKING_REPORT_EMAIL: undefined } });
  const auth2 = createAdminAuth({ store: bare.store, clock: bare.store.clock });
  await bare.login();
  const claim2 = await auth2.prepareOwnerBootstrap({ email: "owner@example.test", name: "Synthetic Owner" });
  await bare.call("/api/admin/owner-bootstrap/accept", { method: "POST", body: { token: claim2.token, password } });
  const login2 = await bare.call("/api/admin/login", { method: "POST", body: { email: "owner@example.test", password } });
  await auth2.activateNamedMode({ ownerId: claim2.user.id });
  const none = await bare.call("/api/admin/booking-report/test", { method: "POST", cookie: login2.cookie, body: {} });
  assert.deepEqual(none.data, { status: "not_configured", to: "bookings@custom-ais.com" }, "no SendGrid: says so instead of pretending");
});

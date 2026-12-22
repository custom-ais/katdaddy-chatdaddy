import test from "node:test";
import assert from "node:assert/strict";
import { billingPeriod, nextBillingBoundary, buildBillingStatement, billingStatementCsv, setBookingStatus } from "../server/billing-statement.mjs";
import { createBillingLedger } from "../server/billing-ledger.mjs";
import { bookingTotals } from "../server/booking-report.mjs";
import { harness } from "./helpers.mjs";

const first = "2026-11-15";
const second = "2026-12-15";
const third = "2027-01-15";
const appointment = (id, createdAt, extra = {}) => ({
  id, createdAt, scheduledAt: "2027-02-01T15:30:00Z", status: "confirmed", source: "ai_bot",
  customerName: "Jane Doe", package: "Cleaning", jobber: { accountId: "AC", jobId: "J" + id, visitId: "V" + id, jobNumber: 99 },
  price: 999, ...extra,
});
const completed = a => ({ status: "completed", completedAt: a.createdAt, revenueCents: 24999 });
const statement = (period, appointments, options = {}) => buildBillingStatement({
  period, appointments, asOf: "2027-04-01T12:00:00Z",
  verification: new Map(appointments.map(a => [a.id, completed(a)])), ...options,
});

test("cycles start at Arizona midnight on the 15th and can transition to another monthly day", () => {
  assert.equal(billingPeriod("2027-01-15T06:59:59Z"), second);
  assert.equal(billingPeriod("2027-01-15T07:00:00Z"), third);
  assert.equal(billingPeriod("2027-01-15"), third);
  assert.equal(billingPeriod("2026-12-01", 1), "2026-12-01");
  assert.equal(nextBillingBoundary(second), third);
  assert.equal(nextBillingBoundary(third, 20), "2027-01-20");
  assert.equal(nextBillingBoundary("2027-01-20", 20), "2027-02-20");
  assert.throws(() => nextBillingBoundary("2027-02-30"), RangeError);
  assert.throws(() => billingPeriod(first, 29), RangeError);
});

test("source, final status, creation time, per-booking fee and AZ cutoff determine the invoice", () => {
  const a = appointment("A", "2026-11-15T07:00:00Z", { bookedCommissionCents: 0 });
  const b = appointment("B", "2026-12-15T06:59:59Z", { status: "completed", bookedCommissionCents: 900 });
  const c = appointment("C", "2026-11-17T07:00:00Z", { status: "cancelled" }); // legacy record, time unavailable
  const records = [a, b, c, b, appointment("EARLY", "2026-11-15T06:59:59Z"), appointment("LATER", "2026-12-15T07:00:00Z"),
    ...["confirming", "failed", "action_needed", "rescheduled"].map(status => ({ ...a, id: status, status })),
    { ...a, id: "office", source: "phone_dispatch" }];
  const issued = statement(first, records);
  assert.deepEqual(issued.lines.map(x => [x.appointmentId, x.type, x.commissionCents]),
    [["A","booking",0],["action_needed","pending",0],["C","cancelled",0],["B","booking",900]]);
  assert.deepEqual(issued.totals, { bookingCount: 2, cancelledCount: 1, creditCount: 0, bookedRevenueCents: 49998, creditedRevenueCents: 0,
    netRevenueCents: 49998, commissionCents: 900, creditCents: 0, amountDueCents: 900 });
  assert.deepEqual(statement(first, records, { asOf: "2026-11-16T00:00:00Z" }).lines.map(l => l.appointmentId), ["A","action_needed"]);
});

test("each Jobber job bills once even with duplicate rows and prior before-upgrade invoices", () => {
  const a = appointment("A", "2026-11-16T10:00:00Z");
  const duplicate = { ...a, id: "B" };
  const original = statement(first, [duplicate, a]);
  assert.deepEqual(original.lines.map(l => [l.appointmentId, l.verificationStatus, l.commissionCents]),
    [["A", "completed", 1200], ["B", "duplicate", 0]]);
  assert.equal(original.totals.netRevenueCents, 24999);
  const later = { ...duplicate, id:"C", createdAt:"2026-12-20T10:00:00Z" };
  for (const closed of [original, { ...original, lines: [{ ...original.lines[0], jobberJobId: undefined }] }]) {
    const next = statement(second, [later], { closedStatements: [closed] });
    assert.equal(next.totals.amountDueCents, 0);
    assert.equal(next.lines[0].verificationStatus, "duplicate");
  }
});

test("local completion and an invoice cannot substitute for verified completion, and the cutoff applies to completion time", () => {
  const a = appointment("A", "2026-11-20T20:00:00Z", { status:"completed" });
  const midnight = "2026-12-15T07:00:00Z";
  const none = buildBillingStatement({ period:first, appointments:[a], asOf:midnight });
  assert.equal(none.totals.amountDueCents, 0);
  assert.equal(none.lines[0].verificationStatus, "unverified");
  for (const status of ["upcoming", "in_progress", "incomplete", "unscheduled", "unverified", "completed"]) {
    const verification = new Map([[a.id, { status, invoiceNumber:"4521", revenueCents:21651, completedAt:midnight }]]);
    const past = statement(first, [a], { verification });
    assert.equal(past.lines[0].type, "pending");
    assert.equal(past.totals.amountDueCents, 0);
    assert.equal(past.totals.cancelledCount, 0);
    assert.equal(past.totals.netRevenueCents, 0);
    const next = statement(second, [a], { closedStatements:[past], verification });
    assert.equal(next.totals.bookingCount, status === "completed" ? 1 : 0);
    assert.equal(next.totals.bookedRevenueCents, status === "completed" ? 21651 : 0);
  }
  const cancelled = { ...a, status:"cancelled", cancelledAt:midnight };
  const next = statement(second, [cancelled], { closedStatements:[none] });
  assert.equal(next.totals.cancelledCount, 1);
  assert.equal(next.totals.creditCount, 0);
  assert.equal(next.totals.amountDueCents, 0);
});

test("earlier bookings qualify in the first cycle by verified Arizona completion and export the actual date", () => {
  const before = appointment("before", "2026-10-10T12:00:00Z");
  const inside = appointment("inside", "2026-11-01T12:00:00Z");
  const next = appointment("next", "2026-11-10T12:00:00Z");
  const verification = new Map([
    [before.id, { ...completed(before), completedAt: "2026-11-15T06:59:59.999Z" }],
    [inside.id, { ...completed(inside), completedAt: "2026-11-15T07:00:00Z" }],
    [next.id, { ...completed(next), completedAt: "2026-12-15T07:00:00Z" }],
  ]);
  const issued = statement(first, [before, inside, next], { verification });
  assert.deepEqual(issued.lines.map(l => l.appointmentId), [inside.id]);
  assert.match(billingStatementCsv(issued), /"Date Completed"/);
  assert.match(billingStatementCsv(issued), /"2026-11-15T07:00:00.000Z","2026-11-15"/);
  const following = statement(second, [before, inside, next], { verification, closedStatements: [issued] });
  assert.deepEqual(following.lines.map(l => l.appointmentId), [next.id]);
});

test("a visit scheduled beyond the cutoff rolls into the following statement once", () => {
  const a = appointment("A", "2026-11-20T20:00:00Z");
  const verification = new Map([[a.id, { ...completed(a), billableAt: "2026-12-15T07:00:00Z" }]]);
  const past = statement(first, [a], { verification });
  assert.equal(past.lines[0].verificationStatus, "upcoming");
  assert.equal(past.totals.amountDueCents, 0);
  const current = statement(second, [a], { verification, closedStatements: [past] });
  assert.equal(current.totals.amountDueCents, 1200);
  assert.equal(statement(third, [a], { verification, closedStatements: [past, current] }).totals.amountDueCents, 0);
});

test("closed invoices are immutable and a late cancellation credits the charged amount exactly once", () => {
  const a = appointment("A", "2026-11-20T20:00:00Z");
  const billed = statement(first, [a]);
  const cancelled = { ...a, status: "cancelled", cancelledAt: "2026-12-18T20:00:00Z", price: 900, bookedCommissionCents: 7500 };
  assert.deepEqual(statement(first, [cancelled], { closedStatements: [billed] }), billed);
  const adjustment = statement(second, [cancelled], { commissionCents: 3000, closedStatements: [billed] });
  assert.equal(adjustment.totals.amountDueCents, -1200);
  assert.equal(adjustment.totals.netRevenueCents, -24999);
  assert.deepEqual(adjustment.lines.map(l => [l.type,l.originalPeriod]), [["credit",first]]);
  assert.deepEqual(statement(third, [cancelled], { closedStatements: [adjustment,billed] }).lines, []);
  assert.deepEqual(statement(second, [{...a, status:"action_needed"}], { closedStatements:[billed] }).lines, []);
  assert.deepEqual(statement(second, [], { closedStatements: [billed] }).lines, []);
  assert.deepEqual(statement(second, [{...cancelled, cancelledAt:"2027-01-16T08:00:00Z"}], { closedStatements:[billed] }).lines, []);
  const undated = statement(second, [{ ...cancelled, cancelledAt: undefined }], { closedStatements: [billed] });
  assert.equal(undated.totals.creditCents, 1200);
  assert.equal(undated.lines[0].cancelledAt, null);
  assert.deepEqual(statement(second, [{ ...cancelled, cancelledAt: undefined }]).lines, []);
});

test("a late confirmed booking from a closed cycle is charged once without sweeping unrelated older bookings", () => {
  const a = appointment("A", "2026-11-29T16:00:00Z");
  const past = statement(first, [{ ...a, status: "action_needed" }]);
  const carried = statement(second, [a, appointment("BEFORE", "2026-10-01T15:00:00Z")], { closedStatements:[past] });
  assert.deepEqual(carried.lines.map(l => l.appointmentId), ["A"]);
  assert.equal(carried.totals.amountDueCents, 1200);
  assert.equal(statement(third, [a], { closedStatements:[past,carried] }).totals.amountDueCents, 0);
});

test("a delayed close charges the job as it stood on the 14th and credits the later cancellation once", () => {
  const a = appointment("A", "2026-11-20T18:00:00Z", { status: "cancelled", cancelledAt: "2026-12-16T16:00:00Z" });
  const unresolved = { ...a, id: "B", statusBeforeCancellation: "action_needed" };
  const billed = statement(first, [a, unresolved], { asOf: "2026-12-17T12:00:00Z" });
  assert.equal(billed.asOf, "2026-12-15T06:59:59.999Z");
  assert.deepEqual(billed.lines.map(l => [l.appointmentId, l.type, l.cancelledAt]), [["A", "booking", null], ["B", "pending", null]]);
  const credit = statement(second, [a, unresolved], { closedStatements: [billed] });
  assert.equal(credit.totals.creditCount, 1);
  assert.equal(credit.totals.amountDueCents, -1200);
  assert.equal(statement(third, [a, unresolved], { closedStatements: [billed, credit] }).totals.creditCount, 0);
});

test("a Jobber confirmation at Arizona midnight is first chargeable in the new cycle after a delayed close", () => {
  const created = "2026-12-15T06:59:55Z", midnight = "2026-12-15T07:00:00Z";
  const a = appointment("A", created, { status: "confirming" });
  setBookingStatus(a, "action_needed", created);
  assert.equal(a.billingStatusChanges, undefined);
  setBookingStatus(a, "confirmed", midnight);
  setBookingStatus(a, "in_progress", "2026-12-15T16:00:00Z");
  setBookingStatus(a, "completed", "2026-12-15T17:00:00Z");
  assert.equal(a.billingStatusChanges.length, 1);
  const closed = statement(first, [a]);
  assert.deepEqual(closed.lines.map(l => [l.type,l.commissionCents]), [["pending",0]]);
  const current = statement(second, [a], { closedStatements:[closed] });
  assert.deepEqual(current.lines.map(l => [l.type,l.commissionCents]), [["booking",1200]]);
  // A later Jobber cancellation keeps its effective time even if the callback was delayed too.
  const jobberCancelled = { ...a, status:"cancelled", statusBeforeCancellation:"confirmed", cancelledAt:"2026-12-16T16:00:00Z" };
  assert.deepEqual(statement(first, [jobberCancelled]).lines.map(l => [l.type,l.commissionCents]), [["pending",0]]);
  assert.equal(statement(second, [jobberCancelled], { closedStatements:[closed] }).lines[0].type, "cancelled");
});

test("the office resolution endpoint cannot turn a scheduled visit into a billable completion", async t => {
  const h = await harness(t);
  h.advance(Date.parse("2026-12-15T06:58:00Z") - h.now());
  h.jobber.failNext = "timeout";
  const booked = await h.book();
  assert.equal(booked.status, 202);
  const a = await h.store.appointment(booked.data.receipt.id);
  const tech = (await h.store.technicians()).find(tech => tech.id === a.technicianId);
  const start = Date.parse(a.scheduledAt);
  h.jobber.visits.push({ id:"verified-visit", jobNumber:998, start, end:start + a.durationMins * 60_000,
    allDay:false, jobberUserIds:[tech.jobberUserId], address:a.address });
  h.advance(3 * 60_000);
  const cookie = await h.login();
  const resolved = await h.call(`/api/admin/appointments/${a.id}/resolve`, {
    method:"POST", cookie, body:{outcome:"in_jobber", jobNumber:998},
  });
  assert.equal(resolved.status, 200, JSON.stringify(resolved.data));
  const ledger = createBillingLedger({store:h.store,jobber:h.jobber,clock:h.now});
  const report = await ledger.report();
  assert.equal(report.closed[0].period, first);
  assert.equal(report.closed[0].totals.bookingCount, 0);
  const closed = await ledger.report({ period:first });
  assert.deepEqual(closed.lines.map(l => [l.appointmentId,l.type,l.commissionCents]), [[a.id,"pending",0]]);
  assert.equal(report.open.totals.amountDueCents, 0);
});

test("an office cancellation and reinstatement stay in their effective cycles when multiple closes were missed", () => {
  const a = appointment("A", "2026-11-20T20:00:00Z", { bookedCommissionCents:825 });
  setBookingStatus(a, "cancelled", "2026-12-20T17:00:00Z");
  setBookingStatus(a, "confirmed", "2027-01-15T07:00:00Z");
  assert.equal(a.cancelledAt, undefined);
  const billed = statement(first, [a]);
  const credited = statement(second, [a], { closedStatements:[billed] });
  const reinstated = statement(third, [a], { closedStatements:[billed,credited] });
  assert.deepEqual([billed,credited,reinstated].map(s => s.lines.map(l => [l.type,l.commissionCents,l.cancelledAt])),
    [[["booking",825,null]],[["credit",-825,"2026-12-20T17:00:00.000Z"]],[["booking",825,null]]]);
});

test("reactivating a previously stored cancellation preserves its known timestamp and leaves an unknown timestamp blank", () => {
  const old = appointment("A", "2026-11-20T20:00:00Z", { status:"cancelled", cancelledAt:"2026-12-16T09:00:00Z" });
  const unknown = appointment("B", old.createdAt, { status:"cancelled", cancelledAt:undefined });
  for (const a of [old,unknown]) setBookingStatus(a, "confirmed", "2027-01-17T19:00:00Z");
  const original = statement(first, [old,unknown]);
  assert.deepEqual(original.lines.map(l => [l.appointmentId,l.type,l.cancelledAt]), [["A","booking",null],["B","cancelled",null]]);
  const adjustment = statement(second, [old,unknown], { closedStatements:[original] });
  assert.deepEqual(adjustment.lines.map(l => [l.type,l.cancelledAt]), [["credit","2026-12-16T09:00:00.000Z"]]);
  const recovered = statement(third, [old,unknown], { closedStatements:[original,adjustment] });
  assert.deepEqual(recovered.lines.map(l => [l.appointmentId,l.type]), [["A","booking"],["B","booking"]]);
});

test("a reinstated booking with an issued credit returns to its original fee only once", () => {
  const a = appointment("A", "2026-11-20T18:00:00Z");
  const billed = statement(first, [a], { commissionCents: 850 });
  const credit = statement(second, [{ ...a, status: "cancelled" }], { closedStatements: [billed] });
  const prior = [billed, credit];
  const prelaunch = appointment("LEGACY", "2025-10-01T12:00:00Z");
  const reinstated = statement(third, [a, prelaunch], { commissionCents: 1350, closedStatements: prior });
  assert.deepEqual(reinstated.lines.map(l => [l.appointmentId, l.type, l.commissionCents]), [["A","booking",850]]);
  assert.deepEqual(statement("2027-02-15", [a, prelaunch], { closedStatements: [...prior, reinstated] }).lines, []);
});

test("invoice CSV escapes customer-entered values and keeps negative credit amounts numeric", () => {
  const a = appointment("A", "2026-11-29T16:00:00Z", { customerName: '=SUM(1,2)', package:'Cleaning "plus", service' });
  const billed = statement(first, [a]);
  const cancelled = statement(second, [{...a, status:"cancelled"}], { closedStatements:[billed] });
  const csv = billingStatementCsv(cancelled);
  assert.ok(csv.includes("\"'=SUM(1,2)\",\"Cleaning \"\"plus\"\", service\""));
  assert.match(csv, /-249\.99,-12\.00\r\n/);
  assert.match(csv, /"Total".*,-249\.99,-12\.00\r\n$/);
});

test("booking report respects the stored cancellation and mixed original commission rates", () => {
  const a = appointment("A", "2026-11-29T16:00:00Z", { bookedCommissionCents: 900 });
  const b = appointment("B", "2026-11-29T16:01:00Z", { bookedCommissionCents: 1200 });
  const c = appointment("C", "2026-11-29T16:02:00Z");
  const report = bookingTotals([a,b,{...c,status:"cancelled"}], c);
  assert.equal(report.month.number, 2);
  assert.equal(report.month.commissionCents, 2100);
  assert.equal(report.monthRatesVary, true);
});

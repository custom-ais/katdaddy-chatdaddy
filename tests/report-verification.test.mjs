import test from "node:test";
import assert from "node:assert/strict";
import { createJobber } from "../server/jobber.mjs";
import { verifyReportAppointments } from "../server/report-verification.mjs";

const now = Date.parse("2026-12-14T21:00:00Z");
const booked = "2026-11-19T16:00:00Z";
const completedAt = "2026-12-01T18:00:00Z";
const page = (...nodes) => ({ nodes, pageInfo: { hasNextPage: false } });
const booking = {
  id: "A", source: "ai_bot", createdAt: booked, status: "confirmed", price: 199,
  jobber: { accountId: "COMPANY", jobId: "JOB", visitId: "VISIT", jobNumber: 7802 },
};
const invoice = {
  id: "I", invoiceNumber: "4521", invoiceStatus: "paid", issuedDate: "2026-12-02T01:00:00Z",
  amounts: { total: 216.51 }, jobs: page({ id: "JOB" }),
};
const visit = { id: "VISIT", isComplete: true, visitStatus: "completed", completedAt };
const job = {
  id: "JOB", jobNumber: 7802, jobStatus: "archived", completedAt,
  visits: page(visit), invoices: page(invoice),
};
const provider = (overrides = {}, accountId = "COMPANY") => ({
  readReportJobs: async () => new Map([["JOB", { accountId, job: { ...job, ...overrides } }]]),
});
async function verify(jobber, appointment = booking) {
  return (await verifyReportAppointments({ jobber, appointments: [appointment], now })).get(appointment.id);
}

test("a verified completed job shows actual invoiced revenue and Arizona dates", async () => {
  const row = await verify(provider());
  assert.deepEqual(row, {
    status: "completed", completedAt: "2026-12-01T18:00:00.000Z", jobNumber: "7802",
    invoiceNumber: "4521", invoicedOn: "2026-12-01", revenueCents: 21651,
  });
  const pending = await verify(provider({ jobStatus: "REQUIRES_INVOICING", invoices: page() }));
  assert.equal(pending.status, "completed");
  assert.equal(pending.revenueCents, null);
  assert.equal(pending.invoicedOn, null);
});

test("a future Jobber visit sets the earliest billing time even if marked complete early", async () => {
  const startAt = "2026-12-15T07:00:00Z";
  const row = await verify(provider({ visits: page({ ...visit, startAt }) }));
  assert.equal(row.completedAt, "2026-12-01T18:00:00.000Z");
  assert.equal(row.billableAt, "2026-12-15T07:00:00.000Z");
});

test("cancellations and unresolved local bookings cannot become billable from an invoice or local status", async () => {
  const cancelled = await verify(provider(), { ...booking, status: "cancelled" });
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.invoiceNumber, "4521");
  assert.equal(cancelled.revenueCents, null);
  assert.equal((await verify(provider(), { ...booking, status: "action_needed" })).status, "unverified");
  assert.equal((await verify(null, { ...booking, status: "completed" })).status, "unverified");
  assert.equal((await verify(null, { ...booking, status: "cancelled", jobber: null })).status, "cancelled");
});

test("the actual visit determines scheduled, late, active and unscheduled jobs", async () => {
  for (const [visitStatus, startAt, expected] of [
    ["upcoming", "2027-01-01T12:00:00Z", "upcoming"], ["TODAY", "2026-12-14T22:00:00Z", "upcoming"],
    ["late", booked, "incomplete"], ["ACTIVE", booked, "in_progress"], ["unscheduled", null, "unscheduled"],
  ]) {
    const result = await verify(provider({ completedAt: null, jobStatus: visitStatus,
      visits: page({ id: "VISIT", isComplete: false, completedAt: null, visitStatus, startAt }) }));
    assert.equal(result.status, expected);
    assert.equal(result.revenueCents, null);
    assert.equal(result.completedAt, null);
  }
});

test("action_required with no visits or invoices is a verified nonbillable Jobber status", async () => {
  const empty = { jobStatus: "action_required", completedAt: null, visits: page(), invoices: page() };
  for (const jobStatus of ["action_required", "ACTION_REQUIRED", "Action_Required"]) {
    const row = await verify(provider({ ...empty, jobStatus }));
    assert.equal(row.status, "action_required");
    assert.equal(row.jobNumber, "7802");
    assert.equal(row.completedAt, null);
    assert.equal(row.invoiceNumber, null);
    assert.equal(row.invoicedOn, null);
    assert.equal(row.revenueCents, null);
  }
});

test("action_required does not override conflicting, missing or partial Jobber evidence", async () => {
  const empty = { jobStatus: "action_required", completedAt: null, visits: page(), invoices: page() };
  const partial = { nodes: [], pageInfo: { hasNextPage: true } };
  for (const overrides of [
    { id: "OTHER" }, { jobNumber: 99 }, { jobStatus: "archived" },
    { completedAt }, { completedAt: undefined }, { visitGenerationInProgress: true }, { visitReschedulingInProgress: true },
    { visits: null }, { visits: partial }, { visits: page({ ...visit, id: "OTHER" }) },
    { invoices: null }, { invoices: partial }, { invoices: page(invoice) }, { invoices: page({ invoiceStatus: "draft" }) },
  ]) {
    const row = await verify(provider({ ...empty, ...overrides }));
    assert.equal(row.status, "unverified", JSON.stringify(overrides));
    assert.equal(row.revenueCents, null);
    assert.equal(row.completedAt, null);
  }
  assert.equal((await verify(provider(empty, "OTHER"))).status, "unverified");
  assert.equal((await verify(provider(empty), { ...booking, status: "action_needed" })).status, "unverified");
  assert.equal((await verify(provider(empty), { ...booking, status: "cancelled" })).status, "cancelled");
});

test("a replacement visit can establish upcoming work but cannot justify a charge", async () => {
  const replacement = { id: "REPLACEMENT", isComplete: false, visitStatus: "upcoming", startAt: "2026-12-15T18:00:00Z" };
  const next = await verify(provider({ jobStatus: "upcoming", completedAt: null, visits: page(replacement) }));
  assert.equal(next.status, "upcoming");
  assert.equal(next.revenueCents, null);
  const closed = await verify(provider({ visits: page({ ...visit, id: replacement.id }) }));
  assert.equal(closed.status, "unverified");
});

test("matching company, job and visit and affirmative completion of all work are required", async () => {
  const bad = [
    provider({}, "OTHER"), provider({ id: "OTHER" }), provider({ jobNumber: 9 }), provider({ completedAt: null }),
    provider({ visitReschedulingInProgress: true }), provider({ visitGenerationInProgress: true }),
    provider({ completedAt: "2026-11-01T21:00:00Z" }), provider({ completedAt: "2026-12-15T21:00:00Z" }),
    provider({ completedAt: "2026-11-31T21:00:00Z" }), provider({ visits: page() }),
    provider({ visits: page({ ...visit, id: "OTHER" }) }), provider({ visits: page({ ...visit, completedAt: null }) }),
    provider({ visits: page({ ...visit, isComplete: false }) }), provider({ visits: page({ ...visit, visitStatus: "LATE" }) }),
    provider({ visits: page(visit, { ...visit, id: "OPEN", isComplete: false }) }),
    provider({ visits: { nodes: [visit], pageInfo: { hasNextPage: true } } }), provider({ jobStatus: "active" }),
  ];
  for (const jobber of bad) {
    const row = await verify(jobber);
    assert.notEqual(row.status, "completed");
    assert.equal(row.revenueCents, null);
    assert.equal(row.completedAt, null);
  }
  for (const key of ["accountId", "jobId", "visitId"]) {
    const row = await verify(provider(), { ...booking, jobber: { ...booking.jobber, [key]: null } });
    assert.equal(row.status, "unverified");
  }
});

test("split invoices sum once, shared and partial invoices never inflate revenue", async () => {
  const result = await verify(provider({ invoices: page(invoice, { ...invoice, id: "J", invoiceNumber: "4522",
    invoiceStatus: "AWAITING_PAYMENT", issuedDate: "2026-12-03", amounts: { total: 3.49 } },
    { invoiceStatus: "draft" }, { invoiceStatus: "VOIDED" }) }));
  assert.equal(result.revenueCents, 22000);
  assert.equal(result.invoiceNumber, "4521, 4522");
  assert.equal(result.invoicedOn, "2026-12-03");
  for (const invoices of [null, page(invoice, invoice), { nodes: [invoice], pageInfo: { hasNextPage: true } },
    page({ ...invoice, amounts: null }), page({ ...invoice, invoiceStatus: "unknown" }),
    page({ ...invoice, jobs: { nodes: [{ id: "JOB" }], pageInfo: { hasNextPage: true } } }),
    page({ ...invoice, jobs: page({ id: "OTHER" }) }), page({ ...invoice, issuedDate: null })]) {
    const row = await verify(provider({ invoices }));
    assert.equal(row.status, "completed");
    assert.equal(row.revenueCents, null);
    assert.ok(row.reason);
  }
});

test("batching limits requests, rechecks fresh data, and preserves all rows on timeout", async () => {
  const appointments = Array.from({ length: 19 }, (_, i) =>
    ({ ...booking, id: "a" + i, jobber: { ...booking.jobber, jobId: "j" + i } }));
  const batches = [];
  const jobber = { readReportJobs: async ids => {
    batches.push(ids.length);
    return new Map(ids.map(id => [id, { accountId: "COMPANY", job: { ...job, id, invoices: page() } }]));
  } };
  const rows = await verifyReportAppointments({ appointments, jobber, now });
  assert.deepEqual(batches, [8, 8, 3]);
  assert.equal(rows.size, 19);
  assert.ok([...rows.values()].every(row => row.status === "completed"));
  const controller = new AbortController();
  const blocking = { readReportJobs: async () => { controller.abort(); return new Promise(() => {}); } };
  const timedOut = await verifyReportAppointments({ appointments, jobber: blocking, now, signal: controller.signal });
  assert.equal(timedOut.size, 19);
  assert.ok([...timedOut.values()].every(row => row.status === "unverified"));
  const failed = await verify({ readReportJobs: async () => { throw new Error("private provider message"); } });
  assert.equal(failed.status, "unverified");
  assert.doesNotMatch(failed.reason, /private/);
});

function harness(reply) {
  const calls = [];
  const jobber = createJobber({
    env: { JOBBER_CLIENT_ID: "test", JOBBER_CLIENT_SECRET: "test", JOBBER_REDIRECT_URI: "https://example.com/" },
    tokens: { load: async () => ({ refreshToken: "test", accessToken: "test", expiresAt: Date.now() + 3600_000 }) },
    fetchImpl: async (_, init) => {
      const body = JSON.parse(init.body);
      calls.push(body);
      return reply(body, calls.length);
    },
  });
  return { calls, jobber };
}
const response = (data, errors = [], status = 200) => Response.json({ data, errors }, { status });
const live = { account: { id: "COMPANY" }, j0: job };

test("report GraphQL reads exact IDs and account on every request with separate visit and invoice evidence", async () => {
  const { jobber, calls } = harness(() => response(live));
  assert.equal((await verify(jobber)).status, "completed");
  assert.equal((await verify(jobber)).revenueCents, 21651);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].variables, { id0: "JOB" });
  const { query } = calls[0];
  assert.match(query, /query BobReportJobs/);
  assert.match(query, /account \{ id \}/);
  assert.match(query, /j0: job\(id: \$id0\)/);
  assert.match(query, /isComplete completedAt visitStatus/);
  assert.match(query, /invoiceNumber invoiceStatus issuedDate amounts \{ total \}/);
  assert.match(query, /jobs\(first: 1\)/);
  assert.doesNotMatch(query, /mutation|JOB/);
});

test("denied invoice scopes retry without invoices, but cannot fabricate billed revenue", async () => {
  for (const status of [200, 400, 403]) {
    const { jobber, calls } = harness((_, count) => count === 1
      ? response(null, [{ message: "invoice access denied" }], status)
      : response({ ...live, j0: { ...job, invoices: undefined } }));
    const row = await verify(jobber);
    assert.equal(row.status, "completed");
    assert.equal(row.revenueCents, null);
    assert.match(row.reason, /invoice/);
    assert.equal(calls.length, 2);
    assert.doesNotMatch(calls[1].query, /invoices/);
  }
});

test("a partial GraphQL error cannot count the affected job or contaminate its neighbour", async () => {
  const { jobber } = harness(() => response({ ...live, j1: { ...job, id: "OTHER" } }, [{ path: ["j1", "visits"], message: "blocked" }]));
  const result = await jobber.readReportJobs(["JOB", "OTHER"]);
  assert.equal(result.get("JOB").job.id, "JOB");
  assert.equal(result.has("OTHER"), false);
});

test("long visit and invoice lists get a larger single-job read before deciding completion", async () => {
  const partial = { ...job, visits: { nodes: [visit], pageInfo: { hasNextPage: true } } };
  const { jobber, calls } = harness((_, n) => response(n === 1 ? { ...live, j0: partial } : live));
  assert.equal((await verify(jobber)).status, "completed");
  assert.equal(calls.length, 2);
  assert.match(calls[1].query, /visits\(first: 100\)/);
  assert.match(calls[1].query, /invoices\(first: 25\)/);
  const truncated = harness(() => response({ ...live, j0: partial }));
  assert.equal((await verify(truncated.jobber)).status, "unverified");
  assert.equal(truncated.calls.length, 2);
});

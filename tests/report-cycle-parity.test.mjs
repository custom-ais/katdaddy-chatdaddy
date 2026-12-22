import assert from 'node:assert/strict';
import test from 'node:test';
import { createBillingLedger } from '../server/billing-ledger.mjs';
import { createClientReports } from '../server/client-reports.mjs';
import { createPgliteDb } from '../server/db.mjs';
import { createStore } from '../server/store.mjs';
import { restDb } from './helpers.mjs';

const account = { id: 'SYNTHETIC', name: 'Sample Company' };
const page = (...nodes) => ({ nodes, pageInfo: { hasNextPage: false } });
const jobs = [
  // Job number, booked, visit completed, job closed, invoice cents, issued
  [9101, '11-16', '11-30', '11-30', 24800, '12-01'],
  [9102, '11-19', '12-01', '12-01', 32651, '12-01'],
  [9103, '12-01', '12-15', '12-15', 30797, '12-15'],
  [9104, '12-03', '12-16', '12-16', 29700, '12-16'],
  [9105, '12-07', '12-18', '12-21', 24800, '12-21'],
  [9106, '12-08', '12-17', '12-18', 24800, '12-18'],
];

test('delayed close and out-of-order reports agree on six verified jobs across the Arizona cutoff over REST', async t => {
  const pg = await createPgliteDb();
  t.after(() => pg.close());
  let now = Date.parse('2026-11-16T08:00:00-07:00');
  const clock = () => now;
  const store = createStore(await restDb(pg), { clock });
  await store.init();
  const records = new Map();
  const jobber = {
    connectedAccount: async () => account,
    readReportJobs: async ids => new Map(ids.map(id => [id, records.get(id)])),
  };
  const options = { store, jobber, clock, commissionCents: 1200 };
  const ledger = createBillingLedger(options);
  const reports = createClientReports({ ...options, emailReady: () => false, cronReady: false });
  assert.equal((await ledger.report()).open.startDate, '2026-11-15');

  for (const [jobNumber, booked, visit, closed, cents, issued] of jobs) {
    const jobId = 'J' + jobNumber, visitId = 'V' + jobNumber;
    const createdAt = '2026-' + booked + 'T10:00:00-07:00';
    const scheduledAt = '2026-' + visit + 'T11:00:00-07:00';
    now = Date.parse(createdAt);
    await store.insertAppointment({
      id: 'A' + jobNumber, source: 'ai_bot', status: 'confirmed', createdAt, scheduledAt,
      customerName: 'Sample ' + jobNumber, package: 'Service', durationMins: 60, technicianId: 'sample',
      jobber: { accountId: account.id, jobId, visitId, jobNumber },
    });
    records.set(jobId, { accountId: account.id, job: {
      id: jobId, jobNumber, jobStatus: 'archived', completedAt: '2026-' + closed + 'T13:00:00-07:00',
      visits: page({ id: visitId, isComplete: true, visitStatus: 'completed', startAt: scheduledAt,
        completedAt: '2026-' + visit + 'T12:00:00-07:00' }),
      invoices: page({ id: 'I' + jobNumber, invoiceNumber: 'INV-' + jobNumber, invoiceStatus: 'paid',
        issuedDate: '2026-' + issued, amounts: { total: cents / 100 }, jobs: page({ id: jobId }) }),
    } });
  }

  // The first close was missed. All six jobs are already closed when maintenance catches up.
  now = Date.parse('2026-12-22T09:00:00-07:00');
  const { open } = await ledger.report();
  const frozen = await ledger.report({ period: '2026-11-15' });
  assert.equal(frozen.asOf, '2026-12-15T06:59:59.999Z');
  assert.equal(open.startDate, '2026-12-15');
  const { scope, history, previousCycle, nextCycleStart } = await reports.list();
  assert.deepEqual(previousCycle, { startDate: '2026-11-15', endDate: '2026-12-14' });
  assert.equal(nextCycleStart, '2027-01-15');
  assert.deepEqual(history, []);
  const current = await reports.generate({ scope, startDate: '2026-12-15', endDate: '2026-12-22' });
  const earlier = { scope, startDate: '2026-11-15', endDate: '2026-12-14' };
  const previous = await reports.generate(earlier);
  const repeat = await reports.generate(earlier);
  assert.deepEqual(repeat.rows, previous.rows);
  assert.deepEqual(repeat.totals, previous.totals);

  for (const [report, statement, count, revenue, fees] of [
    [current, open, 4, 110097, 4800], [previous, frozen, 2, 57451, 2400],
  ]) {
    assert.deepEqual([report.totals.billableCount, report.totals.revenueCents, report.totals.commissionCents],
      [count, revenue, fees]);
    assert.deepEqual([statement.totals.bookingCount, statement.totals.netRevenueCents, statement.totals.amountDueCents],
      [count, revenue, fees]);
    assert.equal(report.rows.length, report === previous ? 6 : 4);
    for (const [number, , , closed, cents] of report === previous ? jobs : jobs.slice(2)) {
      const row = report.rows.find(r => r.jobNumber === String(number));
      const line = statement.lines.find(l => String(l.jobberJobNumber) === String(number));
      const due = report === current || closed <= '12-14';
      assert.equal(row.completedOn, '2026-' + closed);
      assert.equal(row.carriedOver, report === current);
      assert.equal(row.status, due ? 'completed' : 'completed_later');
      assert.equal(row.billable, due);
      assert.equal(row.revenueCents, due ? cents : null);
      assert.equal(line.verificationStatus, row.status);
      assert.equal(line.type, due ? 'booking' : 'pending');
      assert.equal(line.commissionCents, due ? 1200 : 0);
    }
  }
  assert.deepEqual(await ledger.report({ period: '2026-11-15' }), frozen);
  now = Date.parse('2027-01-15T09:00:00-07:00');
  assert.equal((await ledger.report()).open.totals.amountDueCents, 0);
  assert.deepEqual((await ledger.report({ period: '2026-12-15' })).lines, open.lines);
});

test('a prior booking-based charge stays visible in the completion period without charging twice', async t => {
  const pg = await createPgliteDb();
  t.after(() => pg.close());
  const clock = () => Date.parse('2026-12-22T17:00:00Z');
  const store = createStore(pg, { clock });
  await store.init();
  const createdAt = '2026-12-02T17:00:00Z';
  const scheduledAt = '2026-12-15T18:00:00Z';
  const completedAt = '2026-12-15T19:00:00Z';
  const job = { id: 'J1', jobNumber: 8100, jobStatus: 'archived', completedAt, invoices: page(),
    visits: page({ id: 'V1', visitStatus: 'completed', isComplete: true, startAt: scheduledAt, completedAt }) };
  const jobber = { connectedAccount: async () => account,
    readReportJobs: async () => new Map([[job.id, { accountId: account.id, job }]]) };
  const options = { store, jobber, clock, commissionCents: 1200 };
  await store.insertAppointment({ id: 'A1', source: 'ai_bot', status: 'confirmed', createdAt, scheduledAt,
    customerName: 'Sample', package: 'Service', durationMins: 60, technicianId: 'sample',
    jobber: { accountId: account.id, jobId: job.id, visitId: 'V1', jobNumber: job.jobNumber } });
  const legacy = { period: '2026-11-15', startDate: '2026-11-15', endDateExclusive: '2026-12-15',
    lines: [{ type: 'booking', appointmentId: 'A1', jobberJobNumber: 8100, commissionCents: 1200, revenueCents: 17900 }] };
  await store.kvSet('billing:statement:2026-11-15', legacy);
  const ledger = createBillingLedger(options);
  const reports = createClientReports({ ...options, emailReady: () => false, cronReady: false });
  const current = await reports.generate({ scope: (await reports.list()).scope, startDate: '2026-12-15', endDate: '2026-12-22' });
  const { open } = await ledger.report();
  assert.equal(current.rows[0].status, 'previously_listed');
  assert.equal(current.rows[0].completedOn, '2026-12-15');
  assert.equal(current.totals.commissionCents, 0);
  assert.equal(open.lines[0].verificationStatus, 'previously_listed');
  assert.equal(open.lines[0].commissionCents, 0);
  assert.equal(open.totals.amountDueCents, 0);
  assert.deepEqual(await ledger.report({ period: legacy.period }), legacy);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { createBillingLedger } from '../server/billing-ledger.mjs';
import { billingStatementCsv, setBookingStatus } from '../server/billing-statement.mjs';
import { createPgliteDb } from '../server/db.mjs';
import { createStore } from '../server/store.mjs';
import { restDb } from './helpers.mjs';

async function fixture(t, date, rest = false) {
  const pg = await createPgliteDb();
  t.after(() => pg.close());
  const db = rest ? await restDb(pg) : pg;
  let now = Date.parse(date);
  const clock = () => now;
  const store = createStore(db, { clock });
  const jobber = {
    connectedAccount: async () => ({ id: 'A' }),
    readReportJobs: async ids => new Map(ids.map(id => [id, verifiedJob(id)])),
  };
  const ledger = createBillingLedger({ store, jobber, commissionCents: 1200, clock });
  return { db, store, jobber, ledger, clock, move: value => { now = Date.parse(value); } };
}
function verifiedJob(id, completedAt = '2026-12-02T16:00:00Z') {
  const connection = nodes => ({ nodes, pageInfo: { hasNextPage: false } });
  return { accountId:'A', job: {
    id, jobNumber:7802, jobStatus:'ARCHIVED', completedAt, visitGenerationInProgress:false, visitReschedulingInProgress:false,
    visits:connection([{ id:'V' + id, isComplete:true, visitStatus:'COMPLETED', completedAt }]),
    invoices:connection([{ id:'I', invoiceNumber:'4521', invoiceStatus:'PAID', issuedDate:'2026-12-02',
      amounts:{ total:216.51 }, jobs:connection([{ id }]) }]),
  } };
}
const appointment = (id, createdAt) => ({
  id, createdAt, source: 'ai_bot', status: 'confirmed', customerName: 'Synthetic booking', price: 200, package: 'Cleaning',
  technicianId: 'tech-fixture', scheduledAt: '2026-12-02T15:00:00Z', durationMins: 45,
  jobber: { accountId:'A', jobId:'J' + id, visitId:'VJ' + id, jobNumber:7802 },
});

test('tester jobs and repeats stay out of open and closed billing while unrelated completed work is billed', async t => {
  const f = await fixture(t, '2026-12-05T17:00:00Z', true);
  const make = id => {
    const a = appointment(id, '2026-12-01T17:00:00Z');
    a.jobber.clientId = 'shared-client';
    return a;
  };
  const seed = make('test');
  const real = { ...make('real'), customerName: 'Another Customer' };
  const foreign = make('foreign');
  foreign.jobber.accountId = 'B';
  for (const a of [seed, make('repeat'), real, foreign]) await f.store.insertAppointment(a);
  await f.store.kvSet('billing:tester:' + seed.id, { accountId: 'A', jobId: seed.jobber.jobId });
  // Stale markers with a different linked job or account must not suppress real work.
  await f.store.kvSet('billing:tester:' + real.id, { accountId: 'A', jobId: 'old-link' });
  await f.store.kvSet('billing:tester:' + foreign.id, { accountId: 'A', jobId: foreign.jobber.jobId });
  const calls = [];
  f.jobber.readReportJobs = async ids => {
    calls.push(...ids);
    return new Map(ids.map(id => [id, { ...verifiedJob(id), accountId: id === foreign.jobber.jobId ? 'B' : 'A' }]));
  };
  const { open } = await f.ledger.report();
  assert.deepEqual(calls, [real.jobber.jobId]);
  assert.deepEqual(open.lines.map(l => l.appointmentId), [real.id]);
  assert.equal(open.totals.amountDueCents, 1200);
  assert.equal(open.totals.netRevenueCents, 21651);
  f.jobber.connectedAccount = async () => ({ id: 'B' });
  const other = (await f.ledger.report()).open;
  assert.deepEqual(other.lines.map(l => l.appointmentId), [foreign.id]);
  assert.equal(other.totals.amountDueCents, 1200);
  f.jobber.connectedAccount = async () => ({ id: 'A' });
  f.move('2026-12-15T16:00:00Z');
  const closed = await f.ledger.report({ period: '2026-11-15' });
  assert.deepEqual(closed.lines, open.lines);
  assert.doesNotMatch(billingStatementCsv(closed), /Synthetic booking/);
  assert.deepEqual(await f.store.appointment(seed.id), seed);
});

test('the first read on the 15th closes the previous cycle, even before scheduled maintenance', async t => {
  const f = await fixture(t, '2026-12-15T16:00:00Z');
  const visit = appointment('DVS-A', '2026-12-01T17:00:00Z');
  await f.store.insertAppointment(visit);
  const seen = await f.ledger.report();
  assert.equal(seen.closed[0].startDate, '2026-11-15');
  assert.equal(seen.closed[0].totals.amountDueCents, 1200);
  assert.equal(seen.closed[0].totals.netRevenueCents, 21651);
  const item = (await f.ledger.report({ period:'2026-11-15' })).lines[0];
  assert.deepEqual([item.verificationStatus,item.invoiceNumber,item.invoicedOn], ['completed','4521','2026-12-02']);
  const csv = billingStatementCsv(await f.ledger.report({ period:'2026-11-15' }));
  assert.match(csv, /"4521","2026-12-02",216\.51,12\.00/);
  assert.equal(seen.open.startDate, '2026-12-15');
  assert.equal((await f.ledger.report()).closed.length, 1);
  await f.store.kvDel('billing:cycle');
  await f.store.kvDel('billing:statement:2026-11-15');
  f.move('2026-12-16T16:00:00Z');
  const later = await f.ledger.report();
  assert.equal(later.open.startDate, '2026-12-15');
  assert.deepEqual(later.closed, []);
});

test('atomic rollover survives a lost response, stays immutable and credits on the short transition cycle over REST', async t => {
  const f = await fixture(t, '2026-12-02T18:00:00Z', true);
  const a = appointment('DVS-A', '2026-12-01T19:00:00Z');
  await f.store.insertAppointment(a);
  // During confirmation the SQL status can be ahead of the JSON status in a different direction.
  await f.store.insertAppointment(appointment('DVS-TENTATIVE', a.createdAt), { status: 'confirming' });
  const settings = await f.ledger.report({ changeDay: 20 });
  assert.equal(settings.cycleStartDay, 20);
  assert.equal(settings.open.endDateExclusive, '2026-12-15');
  assert.equal(settings.open.totals.bookingCount, 1);
  f.move('2026-12-17T12:00:00Z');
  const cancelled = { ...a, status:'cancelled', cancelledAt:'2026-12-16T16:00:00Z', statusBeforeCancellation:'confirmed' };
  let lost = false;
  const originalQuery = f.db.query;
  f.db.query = async (sql, params) => {
    const rows = await originalQuery(sql, params);
    if (!lost && params?.includes('billing:statement:2026-11-15')) {
      lost = true;
      throw Error('connection closed after commit');
    }
    return rows;
  };
  await assert.rejects(f.ledger.report(), /after commit/);
  assert.equal(lost, true);
  await f.store.updateAppointment(cancelled);
  const [first, concurrent] = await Promise.all([f.ledger.report(), f.ledger.report()]);
  assert.deepEqual(first, concurrent);
  assert.deepEqual(first.closed.map(s => [s.period,s.totals.amountDueCents]), [['2026-11-15',1200]]);
  assert.equal(first.open.endDateExclusive, '2026-12-20');
  assert.equal(first.open.totals.amountDueCents, -1200);
  const frozen = await f.ledger.report({ period:'2026-11-15' });
  const frozenCsv = billingStatementCsv(frozen);
  await f.store.updateAppointment({ ...cancelled, customerName:'After closing', price:2000, bookedCommissionCents:9000 });
  f.move('2027-02-20T19:00:00Z');
  const caughtUp = await f.ledger.report();
  assert.deepEqual(caughtUp.closed.map(s => [s.period,s.totals.amountDueCents]), [
    ['2027-01-20',0], ['2026-12-20',0], ['2026-12-15',-1200], ['2026-11-15',1200],
  ]);
  assert.equal(caughtUp.open.startDate, '2027-02-20');
  assert.equal(billingStatementCsv(await f.ledger.report({period:'2026-11-15'})), frozenCsv);
});

test('an outage closes at zero, then the original fee is charged once without re-billing or crossing accounts', async t => {
  const f = await fixture(t, '2026-12-15T15:00:00Z');
  const a = { ...appointment('DVS-A','2026-12-01T12:00:00Z'), status:'completed', bookedCommissionCents:845 };
  await f.store.insertAppointment(a);
  await f.store.insertAppointment({ ...a, id:'OTHER', jobber:{ ...a.jobber, accountId:'B', jobId:'J-OTHER' } });
  f.jobber.readReportJobs = async () => { throw new Error('offline'); };
  const outage = await f.ledger.report();
  assert.equal(outage.closed[0].totals.amountDueCents, 0);
  const frozen = await f.ledger.report({ period:'2026-11-15' });
  assert.deepEqual(frozen.lines.map(l => [l.appointmentId,l.verificationStatus]), [[a.id,'unverified']]);
  await f.store.kvSet('jobber:account', { id:'A' });
  f.jobber.connectedAccount = async () => { throw new Error('disconnected'); };
  assert.equal((await f.ledger.report()).open.jobberAccountId,'A');
  assert.equal((await f.ledger.report()).open.totals.amountDueCents,0);
  f.jobber.connectedAccount = async () => ({ id:'A' });
  f.jobber.readReportJobs = async ids => {
    assert.deepEqual(ids, [a.jobber.jobId]);
    return new Map([[ids[0], verifiedJob(ids[0])]]);
  };
  const recovered = await f.ledger.report();
  assert.equal(recovered.open.totals.amountDueCents, 845);
  assert.equal(recovered.open.totals.netRevenueCents, 21651);
  f.move('2027-01-15T08:00:00Z');
  const next = await f.ledger.report();
  assert.equal(next.closed[0].totals.amountDueCents, 845);
  assert.equal(next.open.totals.amountDueCents, 0);
  assert.deepEqual(await f.ledger.report({ period:'2026-11-15' }), frozen);
  f.jobber.connectedAccount = async () => ({ id:'B' });
  await assert.rejects(f.ledger.report({ period:'2026-11-15' }), {status:404});
});

test('a link changed during verification cannot reuse the previous job’s completion', async t => {
  const f = await fixture(t, '2026-12-08T20:00:00Z');
  const a = appointment('DVS-A','2026-12-01T12:00:00Z');
  await f.store.insertAppointment(a);
  f.jobber.readReportJobs = async ids => {
    await f.store.updateAppointment({ ...a, jobber:{ ...a.jobber, visitId:'replacement' } });
    return new Map([[ids[0], verifiedJob(ids[0])]]);
  };
  const report = await f.ledger.report();
  assert.equal(report.open.totals.amountDueCents, 0);
  assert.equal(report.open.lines[0].verificationStatus, 'unverified');
});

test('missed closes replay a cancellation and verified reinstatement, even with an existing charge', async t => {
  const f = await fixture(t, '2026-12-15T07:01:00Z');
  const a = appointment('DVS-A','2026-12-01T12:00:00Z');
  await f.store.insertAppointment(a);
  assert.equal((await f.ledger.report()).closed[0].totals.amountDueCents, 1200);
  setBookingStatus(a, 'cancelled', '2026-12-18T20:10:00Z');
  setBookingStatus(a, 'confirmed', '2027-01-20T19:00:00Z');
  await f.store.updateAppointment(a);
  f.move('2027-02-16T07:30:00Z');
  const result = await f.ledger.report();
  assert.deepEqual(result.closed.map(s => s.totals.amountDueCents), [1200,-1200,1200]);
  assert.equal(result.open.totals.amountDueCents, 0);
});

test('a stale worker cannot close or rewind a billing cycle after another changes its settings', async t => {
  const f = await fixture(t, '2026-12-05T17:00:00Z');
  await f.ledger.report();
  f.move('2026-12-15T10:00:00Z');
  const current = await f.store.kvGet('billing:cycle');
  const newer = { ...current, version: current.version + 1, cycleStartDay: 20 };
  const query = f.db.query;
  let contested = false;
  f.db.query = async (sql, params) => {
    if (!contested && params?.includes('billing:statement:2026-11-15')) {
      contested = true;
      await query('update bob.kv set value=$2::jsonb where key=$1', ['billing:cycle', JSON.stringify(newer)]);
    }
    return query(sql, params);
  };
  await assert.rejects(f.ledger.report(), { status:409 });
  assert.deepEqual(await f.store.kvGet('billing:cycle'), newer);
  assert.equal(await f.store.kvGet('billing:statement:2026-11-15'), null);
  const retry = await f.ledger.report();
  assert.equal(retry.closed.length, 1);
  assert.equal(retry.open.endDateExclusive, '2026-12-20');
});

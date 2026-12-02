import assert from 'node:assert/strict';
import test from 'node:test';
import { createBillingLedger } from '../server/billing-ledger.mjs';
import { billingStatementCsv } from '../server/billing-statement.mjs';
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
  const ledger = createBillingLedger({ store, commissionCents: 1200, clock });
  return { db, store, ledger, clock, move: value => { now = Date.parse(value); } };
}
const appointment = (id, createdAt) => ({
  id, createdAt, source: 'ai_bot', status: 'confirmed', customerName: 'Synthetic booking', price: 200, package: 'Cleaning',
  technicianId: 'tech-fixture', scheduledAt: '2027-03-01T17:00:00Z', durationMins: 45,
});

test('the first read on the 15th closes the previous cycle, even before scheduled maintenance', async t => {
  const f = await fixture(t, '2026-12-15T16:00:00Z');
  const visit = appointment('DVS-A', '2026-12-01T17:00:00Z');
  await f.store.insertAppointment(visit);
  const seen = await f.ledger.report();
  assert.equal(seen.closed[0].startDate, '2026-11-15');
  assert.equal(seen.closed[0].totals.amountDueCents, 1200);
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
  await f.store.updateAppointment(cancelled);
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

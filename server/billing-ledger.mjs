import { phoenixDate } from '../shared/domain.mjs';
import { billingPeriod, nextBillingBoundary, buildBillingStatement, verificationCandidates } from './billing-statement.mjs';
import { waitForRequestLock } from './request-lock.mjs';
import { inOtherAccount } from './jobber-account.mjs';
import { verifyReportAppointments } from './report-verification.mjs';
import { reportBookings } from './report-bookings.mjs';
import { combineAbortSignals, currentMaintenanceDeadline, raceDeadline } from './maintenance.mjs';

const stateKey = 'billing:cycle';
const statementKey = period => 'billing:statement:' + period;
const missing = () => Object.assign(new Error('Billing statement not found.'), { status: 404 });
const changed = () => Object.assign(new Error('The billing cycle changed. Refresh and try again.'), { status: 409 });

function initialStart(now) {
  // On the first closing day, even a portal read before the cron must close yesterday's cycle.
  return billingPeriod(phoenixDate(new Date(now)).endsWith('-15') ? now - 86_400_000 : now, 15);
}

// Reports can read the ledger without taking a lease, closing a period or changing the cursor.
export async function readClosedStatements(store, account) {
  const rows = await store.db.query("select value from bob.kv where key like 'billing:statement:%' order by key");
  return rows.map(row => row.value).filter(s => !account?.id || !s.jobberAccountId || s.jobberAccountId === account.id);
}

export async function reportCycleDefaults(store, today) {
  const cycle = await store.kvGet(stateKey);
  const day = cycle?.cycleStartDay ?? 15;
  let start = cycle?.start ?? billingPeriod(today, day);
  let end = cycle?.end ?? nextBillingBoundary(start, day);
  let previousStart;
  // Mirror a delayed close or a change of billing day without issuing a statement.
  while (end <= today) {
    previousStart = start;
    start = end;
    end = nextBillingBoundary(start, day);
  }
  const endDate = new Date(Date.parse(start) - 86_400_000).toISOString().slice(0, 10);
  if (!previousStart) {
    const [prior] = await store.db.query(`select value->>'startDate' as start from bob.kv
      where key like 'billing:statement:%' and value->>'endDateExclusive'=$1 order by key desc limit 1`, [start]);
    previousStart = prior?.start ?? billingPeriod(endDate, Number(start.slice(-2)));
  }
  return { previousCycle: { startDate: previousStart, endDate }, nextCycleStart: end };
}

export function createBillingLedger({ store, jobber, commissionCents, clock = Date.now }) {
  // A tentative insertion can already contain "confirmed" in JSON while SQL still says "confirming".
  const readAppointments = async account => {
    const rows = await store.db.query("select id, status, data from bob.appointments where data->>'source'='ai_bot'");
    return reportBookings(store, rows.map(({ id, status, data }) => ({ ...data, id, status })).filter(a => !inOtherAccount(a, account)));
  };

  async function report({ changeDay, period, currentStatement = false, signal, deadline } = {}) {
    if (changeDay !== undefined && (!Number.isInteger(changeDay) || changeDay < 1 || changeDay > 28)) {
      throw Object.assign(new Error('Choose a billing start day from 1 through 28.'), { status: 400 });
    }
    let connected = null;
    try {
      const lookup = jobber?.connectedAccount ? jobber.connectedAccount() : jobber?.accountIdentity?.();
      connected = lookup ? await raceDeadline(lookup) : null;
    }
    catch { /* Retain the last known company during an outage, without claiming a live verification. */ }
    const account = connected?.id ? connected : await store.kvGet('jobber:account');
    const visible = s => !account?.id || !s.jobberAccountId || s.jobberAccountId === account.id;
    if (period != null) {
      const snapshot = await store.kvGet(statementKey(period));
      if (snapshot && !visible(snapshot)) throw missing();
      if (snapshot) return snapshot;
    }
    // Never hold the billing lease across remote reads. Bind results to the same
    // revision and exact job/visit again when we reload authoritative SQL rows.
    const observed = new Map();
    if (connected?.id && jobber?.readReportJobs) {
      const [appointments, closed, cycle] = await Promise.all([readAppointments(account), readClosedStatements(store, account), store.kvGet(stateKey)]);
      const candidates = verificationCandidates(appointments, closed, cycle?.start ?? initialStart(clock()));
      if (candidates.length) {
        const verifySignal = combineAbortSignals(signal, currentMaintenanceDeadline()?.signal, AbortSignal.timeout(15_000));
        const results = await verifyReportAppointments({ appointments: candidates, jobber, now: clock(), signal: verifySignal });
        for (const a of candidates) observed.set(a.id, { original: a, check: results.get(a.id) });
      }
    }
    const lock = await waitForRequestLock(store, stateKey, currentMaintenanceDeadline() ? { waitMs: 2_000 } : {});
    try {
      const now = clock(), today = phoenixDate(new Date(now));
      let state = await store.kvGet(stateKey);
      if (!state) {
        const start = initialStart(now);
        const initial = { version: 1, cycleStartDay: 15, start, end: nextBillingBoundary(start, 15) };
        const inserted = await store.db.query('insert into bob.kv(key,value) values($1,$2::jsonb) on conflict do nothing returning value',
          [stateKey, JSON.stringify(initial)]);
        state = inserted[0]?.value ?? await store.kvGet(stateKey);
      }
      const closed = await readClosedStatements(store, account);
      const appointments = await readAppointments(account);
      const verification = new Map();
      for (const a of appointments) {
        const { original, check } = observed.get(a.id) || {};
        if (check && a.revision === original.revision && a.status === original.status && a.createdAt === original.createdAt &&
            a.jobber?.jobId === original.jobber?.jobId && a.jobber?.visitId === original.jobber?.visitId &&
            a.jobber?.accountId === original.jobber?.accountId && a.jobber?.jobNumber === original.jobber?.jobNumber) verification.set(a.id, check);
      }
      const build = at => buildBillingStatement({ period: state.start, endDateExclusive: state.end, cycleStartDay: state.cycleStartDay,
        appointments, verification, jobberAccountId: account?.id, closedStatements: closed, commissionCents, asOf: at });
      while (state.end <= today) {
        const snapshot = build(Date.parse(state.end + 'T00:00:00-07:00') - 1);
        const next = { ...state, version: (state.version ?? 0) + 1, start: state.end, end: nextBillingBoundary(state.end, state.cycleStartDay) };
        // Lock and compare the cursor, then write the frozen report and advance together. One SQL
        // statement is atomic over the REST adapter too. A worker whose lease expired cannot
        // overwrite a newer cursor. Old snapshots from before the cursor update are kept verbatim.
        const written = await store.db.query(`insert into bob.kv(key,value)
          select entry.key,entry.value from
            (select key from bob.kv where key=$1 and value=$2::jsonb for update) current_state
            cross join (values ($1::text,$3::jsonb),($4::text,$5::jsonb)) as entry(key,value)
          on conflict (key) do update set value=excluded.value where bob.kv.key=$1
          returning key`, [stateKey, JSON.stringify(state), JSON.stringify(next), statementKey(state.start), JSON.stringify(snapshot)]);
        if (!written.some(row => row.key === stateKey)) throw changed();
        if (!closed.some(s => s.period === state.start)) closed.push(snapshot);
        state = next;
      }
      if (changeDay !== undefined && changeDay !== state.cycleStartDay) {
        const next = { ...state, version: (state.version ?? 0) + 1, cycleStartDay: changeDay };
        const updated = await store.db.query('update bob.kv set value=$3::jsonb where key=$1 and value=$2::jsonb returning key',
          [stateKey, JSON.stringify(state), JSON.stringify(next)]);
        if (!updated.length) throw changed();
        state = next;
      }
      if (period != null && period !== state.start) return closed.find(s => s.period === period) ?? Promise.reject(missing());
      const open = build(now);
      if (period != null || currentStatement) return open;
      const latest = await store.db.query(`select data from bob.appointments where data->>'cancellationSource'='jobber'
        order by data->>'cancelledAt' desc, id limit 100`);
      const notices = latest.filter(({data}) => !inOtherAccount(data, account)).map(({data: a}) => ({id:a.id, customerName:a.customerName, package:a.package, scheduledAt:a.scheduledAt,
        cancelledAt:a.cancelledAt, emailStatus:a.cancellationEmailStatus || 'pending'}));
      const syncStatus = await store.kvGet('jobber:cancellation-subscription-status');
      const reviews = await store.db.query(`select a.data, k.value->>'reason' as reason from bob.appointments a join bob.kv k on k.key='jobber:cancel-review:' || a.id
        where a.status='confirmed' and a.data->>'source'='ai_bot'
          and a.data->'jobber'->>'accountId'=k.value->>'accountId'
          and a.jobber_job_id=k.value->>'jobId' and a.jobber_visit_id=k.value->>'visitId'
        order by a.start_ms, a.id`);
      const needsReview = reviews.filter(({data}) => !inOtherAccount(data, account)).map(({data: a, reason}) => ({id:a.id, customerName:a.customerName, package:a.package, scheduledAt:a.scheduledAt, revision:a.revision, reason:reason || 'unscheduled'}));
      return {cycleStartDay:state.cycleStartDay, open, closed:closed.map(({lines, ...summary}) => summary).reverse(), notices, needsReview, syncStatus};
    } finally { await lock.release(); }
  }
  return { report };
}

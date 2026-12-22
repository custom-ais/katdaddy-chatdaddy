import { createHash, randomUUID } from 'node:crypto';
import { phoenixDate } from '../shared/domain.mjs';
import { buildClientReport, clientReportEmail } from './client-report.mjs';
import { readClosedStatements, reportCycleDefaults } from './billing-ledger.mjs';
import { reportBookings } from './report-bookings.mjs';
import { waitForRequestLock } from './request-lock.mjs';
import { mailbox } from './sendgrid.mjs';

const problem = (message, status = 400) => Object.assign(new Error(message), { status });
const day = 86_400_000;
const dateKey = ms => new Date(ms).toISOString().slice(0, 10);
function checkDate(value) {
  if (typeof value !== 'string' || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(value) ||
      !Number.isFinite(Date.parse(value)) || dateKey(Date.parse(value)) !== value) {
    throw problem('Choose a valid date.');
  }
  return value;
}

function checkRange({ startDate, endDate }, latest) {
  if (checkDate(startDate) > checkDate(endDate)) throw problem('The end date must be on or after the start date.');
  if (endDate > latest) throw problem('Choose an end date on or before ' + latest + '.');
  return { startDate, endDate };
}

// Calendar keys are Arizona dates. Use UTC only for arithmetic on those keys.
// Preserve the 29th–31st anchor when a short month ends earlier.
function adjacentMonth(run, offset, anchor) {
  const [year, month] = run.split('-').map(Number);
  const last = new Date(Date.UTC(year, month + offset, 0)).getUTCDate();
  return dateKey(Date.UTC(year, month - 1 + offset, Math.min(last, anchor)));
}
function monthly(nextRun, anchorDay) {
  return { nextRun, anchorDay, startDate: adjacentMonth(nextRun, -1, anchorDay), endDate: dateKey(Date.parse(nextRun) - day) };
}

function plan(input, previous, today) {
  const { mode } = input;
  if (!['once', 'monthly'].includes(mode)) throw problem('Choose a one-time or monthly schedule.');
  const nextRun = checkDate(input.nextRun);
  if (nextRun <= today) throw problem('Choose a future run date, or generate the report now.');
  const email = input.email ?? '';
  if (typeof email !== 'string' || (email && !mailbox(email.trim()))) throw problem('Enter one valid recipient email address.');
  const base = { mode, email: email.trim(), id: randomUUID(), nextRun, carry: [] };
  if (mode === 'once') return { ...base, ...checkRange(input, dateKey(Date.parse(nextRun) - day)), anchorDay: Number(nextRun.slice(-2)) };
  const prior = previous?.mode === 'monthly' ? previous : null;
  const anchor = prior?.nextRun === nextRun ? prior.anchorDay : Number(nextRun.slice(-2));
  return { ...base, ...monthly(nextRun, anchor), carry: prior?.carry ?? [] };
}

const scheduleKey = scope => 'billing:reports:schedule:' + scope;
const archiveKey = (scope, id = '') => 'billing:reports:archive:' + scope + ':' + id;
const publicSchedule = schedule => {
  if (!schedule) return null;
  const { id, carry, ...visible } = schedule;
  return visible;
};

export function createClientReports({ store, jobber, clock, commissionCents, emailReady, deliverEmail, cronReady }) {
  async function context() {
    const config = await store.config();
    let connected;
    try { connected = await jobber?.connectedAccount?.(); } catch { /* history remains available during outages */ }
    const account = connected?.id ? connected : await store.kvGet('jobber:account');
    const scope = createHash('sha256').update(account?.id || 'offline').digest('hex');
    return {
      account, scope, jobberReady: Boolean(connected?.id), today: phoenixDate(new Date(clock())),
      emailReady: emailReady(config), cronReady, businessName: account?.name || config.businessName || 'ChatDaddy',
    };
  }

  async function list(ctx) {
    const { account, ...visible } = ctx ?? await context();
    const [schedule, defaults] = await Promise.all([
      store.kvGet(scheduleKey(visible.scope)), reportCycleDefaults(store, visible.today),
    ]);
    const history = await store.db.query(`select (value->'report') - 'rows' as summary from bob.kv
      where key like $1 order by value->'report'->>'generatedAt' desc, key desc limit 100`, [archiveKey(visible.scope) + '%']);
    return { ...visible, ...defaults, schedule: publicSchedule(schedule), history: history.map(row => row.summary) };
  }

  async function read(id) {
    if (typeof id !== 'string' || !/^[a-f\d-]{36}$/.test(id)) throw problem('Select a saved report.');
    const { scope } = await context();
    const record = await store.kvGet(archiveKey(scope, id));
    if (!record?.report) throw problem('Report not found for this company.', 404);
    return record.report;
  }

  function assertScope(ctx, input) {
    if (input.scope !== ctx.scope) throw problem('The connected company changed. Reload Client reports and try again.', 409);
  }

  async function savePlan(input) {
    const ctx = await context();
    assertScope(ctx, input);
    const key = scheduleKey(ctx.scope);
    const lock = await waitForRequestLock(store, key);
    try {
      if (input.mode === 'off') {
        await store.kvDel(key);
      } else {
        if (!ctx.jobberReady) throw problem('Connect Jobber before scheduling reports.', 409);
        if (!cronReady) throw problem('Configure scheduled maintenance before enabling reports.', 409);
        const schedule = plan(input, await store.kvGet(key), ctx.today);
        if (schedule.email && !ctx.emailReady) throw problem('Set up email delivery or save without a recipient.', 409);
        await store.kvSet(key, schedule);
      }
      await store.audit('billing.reports.schedule', input.mode);
      return await list(ctx);
    } finally { await lock.release(); }
  }

  async function checkCurrent(selected) {
    const rows = await store.db.query(`select id, status, data->'revision' as revision, data->'jobber' as link
      from bob.appointments where id in (select jsonb_array_elements_text($1::jsonb))`,
      [JSON.stringify(selected.map(a => a.id))]);
    const latest = new Map(rows.map(row => [row.id, row]));
    for (const a of selected) {
      const row = latest.get(a.id);
      if (!row || row.status !== a.status || (row.revision ?? 0) !== (a.revision ?? 0) ||
          ['accountId', 'jobId', 'visitId', 'jobNumber'].some(key => row.link?.[key] !== a.jobber?.[key])) {
        throw problem('A booking changed during verification. Run the report again.', 409);
      }
    }
  }

  async function snapshot(ctx, { id, mode, startDate, endDate, email, carry }) {
    const now = clock();
    const appointments = await reportBookings(store, await store.appointments());
    if (!ctx.account?.id && appointments.some(a => a.source === 'ai_bot' && a.jobber?.accountId)) {
      throw problem('Reconnect Jobber to select the correct company before creating a report.', 409);
    }
    const closed = await readClosedStatements(store, ctx.account);
    // A report never creates a charge. Until a ledger exists, adjacent saved
    // reports can still identify unresolved work, even across a schedule edit.
    const pending = new Set(carry);
    if (!closed.some(s => s.endDateExclusive <= startDate)) {
      const prior = await store.db.query(`select distinct jsonb_array_elements_text(value->'nextCarry') as id from bob.kv
        where key like $1 and value->'report'->>'endDate'=$2 and value->'report'->>'cutoffVersion'='1'`,
        [archiveKey(ctx.scope) + '%', dateKey(Date.parse(startDate) - day)]);
      for (const row of prior) pending.add(row.id);
    }
    const { rows, totals, nextCarry, holdEmail } = await buildClientReport({
      appointments, jobber: ctx.jobberReady ? jobber : null, account: ctx.account,
      now, startDate, endDate, commissionCents, carry: pending, closedStatements: closed, checkCurrent,
    });
    const report = {
      id, mode, cutoffVersion: 1, businessName: ctx.businessName, startDate, endDate, generatedAt: new Date(now).toISOString(),
      rows, totals, emailStatus: !email ? 'off' : holdEmail ? 'held' : 'pending',
    };
    const record = { report, nextCarry };
    const key = archiveKey(ctx.scope, id);
    const saved = await store.db.query('insert into bob.kv(key,value) values($1,$2::jsonb) on conflict do nothing returning key',
      [key, JSON.stringify(record)]);
    return saved.length ? record : store.kvGet(key);
  }

  async function generate(input) {
    const ctx = await context();
    assertScope(ctx, input);
    const { report } = await snapshot(ctx, { id: randomUUID(), mode: 'manual', ...checkRange(input, ctx.today) });
    await store.audit('billing.reports.created', report.id);
    return report;
  }

  // The due run has a durable ID before it starts. A lost response can resume it
  // without regenerating different rows or repeating a provider attempt.
  async function runDue() {
    const ctx = await context();
    const key = scheduleKey(ctx.scope);
    const lock = await waitForRequestLock(store, key, { waitMs: 0 });
    try {
      const schedule = await store.kvGet(key);
      if (!schedule || schedule.nextRun > ctx.today) return 'idle';
      if (!ctx.jobberReady) throw problem('Reconnect Jobber to resume the report schedule.', 503);
      const archive = archiveKey(ctx.scope, schedule.id);
      const record = await store.kvGet(archive) ?? await snapshot(ctx, schedule);
      const { report, nextCarry } = record;
      if (report.emailStatus === 'pending') {
        // Reconfirm the company immediately before disclosure, including on empty reports.
        const fresh = await jobber.accountIdentity();
        if (fresh?.id !== ctx.account.id || (await store.kvGet(key))?.id !== schedule.id) {
          throw problem('The report company or schedule changed. Review the schedule.', 409);
        }
        const sent = await deliverEmail('client_report', report.id, schedule.email, clientReportEmail(report));
        const status = sent.status === 'already_attempted' ? sent.prior?.status : sent.status;
        report.emailStatus = ['accepted', 'rejected', 'skipped'].includes(status) ? status : 'failed_or_uncertain';
        await store.kvSet(archive, record);
      }
      if (schedule.mode === 'once') {
        await store.db.query('delete from bob.kv where key=$1 and value=$2::jsonb', [key, JSON.stringify(schedule)]);
      } else {
        const next = adjacentMonth(schedule.nextRun, 1, schedule.anchorDay);
        const updated = { ...schedule, ...monthly(next, schedule.anchorDay), id: randomUUID(), carry: nextCarry };
        await store.db.query('update bob.kv set value=$3::jsonb where key=$1 and value=$2::jsonb',
          [key, JSON.stringify(schedule), JSON.stringify(updated)]);
      }
      await store.audit('billing.reports.generated', report.id);
      return report.emailStatus;
    } finally { await lock.release(); }
  }

  return { list, read, generate, savePlan, runDue };
}

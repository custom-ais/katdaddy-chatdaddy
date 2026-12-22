import test from 'node:test';
import assert from 'node:assert/strict';
import { createAdminAuth } from '../server/admin-auth.mjs';
import { buildClientReport, clientReportCsv, clientReportEmail } from '../server/client-report.mjs';
import { harness } from './helpers.mjs';
import { createSendGrid } from '../server/sendgrid.mjs';

const path = '/api/admin/billing/reports';
const cronPath = '/api/maintenance/reports';
const accountId = 'ACCOUNT-A';
const page = nodes => ({ nodes, pageInfo: { hasNextPage: false } });
const range = { startDate: '2026-09-01', endDate: '2026-09-20' };
const daily = '2026-09-22';
const booked = (id, overrides = {}) => ({
  id, source: 'ai_bot', createdAt: '2026-09-04T22:00:00Z', scheduledAt: '2026-09-14T14:00:00Z', durationMins: 60,
  customerName: 'Sample ' + id, package: 'Test', technicianId: 'a', price: 999, status: 'confirmed',
  phone: 'Private phone', email: 'private@example.test', notes: 'Secret notes',
  jobber: { jobId: id, jobNumber: 8100, visitId: 'v' + id, accountId }, ...overrides,
});
function record(id, completedAt = '2026-09-14T15:16:00Z') {
  return { accountId, job: {
    id, jobNumber: 8100, jobStatus: completedAt ? 'archived' : 'upcoming', completedAt,
    visitGenerationInProgress: false, visitReschedulingInProgress: false,
    visits: page([{ id: 'v' + id, isComplete: !!completedAt, completedAt, visitStatus: completedAt ? 'completed' : 'upcoming',
      startAt: completedAt || '2026-10-02T15:00:00Z' }]),
    invoices: page(completedAt ? [{ id: 'invoice-' + id, invoiceNumber: 'A-222', invoiceStatus: 'paid',
      issuedDate: '2026-09-16T05:15:00Z', amounts: { total: 258.19 }, jobs: page([{ id }]) }] : []),
  } };
}

const novCycle = { startDate: '2026-11-15', endDate: '2026-12-14' };
const decCycle = { startDate: '2026-12-15', endDate: '2027-01-14' };
function cycleBooking(id, number, completedAt) {
  const a = booked(id, { createdAt: '2026-11-23T17:00:00Z', scheduledAt: '2026-12-14T23:00:00Z' });
  const entry = record(id, completedAt);
  a.jobber.jobNumber = entry.job.jobNumber = number;
  const invoice = entry.job.invoices.nodes[0];
  invoice.invoiceNumber = 'INV-' + number;
  invoice.issuedDate = completedAt;
  return { a, entry };
}

test('a historical report uses Arizona midnight to separate completed jobs from later completions', async () => {
  const before = cycleBooking('before', 8210, '2026-12-15T06:59:59.999Z');
  const after = cycleBooking('after', 8211, '2026-12-15T07:00:00.000Z');
  // Both invoices post after the cutoff. Completion determines which job counts.
  before.entry.job.invoices.nodes[0].issuedDate = '2026-12-16T19:00:00Z';
  const jobs = new Map([before, after].map(({ a, entry }) => [a.jobber.jobId, entry]));
  const report = await buildClientReport({
    ...novCycle, carry: [], appointments: [before.a, after.a], account: { id: accountId },
    jobber: { readReportJobs: async () => jobs }, now: Date.parse('2027-03-15T19:00:00Z'),
    commissionCents: 1200, checkCurrent: async () => {},
  });
  assert.deepEqual(report.totals, { listed: 2, billableCount: 1, unverifiedCount: 0, revenueCents: 25819, commissionCents: 1200 });
  assert.deepEqual(report.nextCarry, [after.a.id]);
  const byJob = number => report.rows.find(r => r.jobNumber === number);
  assert.equal(byJob('8210').status, 'completed');
  assert.equal(byJob('8210').completedOn, '2026-12-14');
  assert.equal(byJob('8211').completedOn, '2026-12-15');
  const email = clientReportEmail({ ...report, ...novCycle, businessName: 'Sample' });
  assert.match(email.html, /Date Completed/);
  assert.match(email.text, /Date Booked \| Date Completed \| Date Invoiced/);
  assert.match(email.reportCsv.content, /"12\/14\/2026","12\/16\/2026","Completed"/);
  assert.equal(byJob('8210').billable, true);
  assert.equal(byJob('8211').status, 'completed_later');
  assert.equal(byJob('8211').billable, false);
  assert.equal(byJob('8211').revenueCents, null);
  assert.match(clientReportCsv(report), /"Completed later","8211",[^\r\n]*,\r\n/);
});

test('action_required stays in monthly carry without blocking delivery or contributing to billing', async () => {
  const appointment = booked('open');
  const entry = record(appointment.id, null);
  entry.job.jobStatus = 'action_required';
  entry.job.visits = page([]);
  const options = {
    appointments: [appointment], account: { id: accountId }, commissionCents: 1200,
    jobber: { readReportJobs: async () => new Map([[appointment.id, entry]]) },
    now: Date.parse('2026-10-21T18:00:00Z'), checkCurrent: async () => {},
  };
  const report = await buildClientReport({ ...options, ...range });
  assert.deepEqual(report.totals, { listed: 1, billableCount: 0, revenueCents: 0, commissionCents: 0, unverifiedCount: 0 });
  assert.equal(report.holdEmail, false);
  assert.deepEqual(report.nextCarry, [appointment.id]);
  assert.equal(report.rows[0].status, 'action_required');
  assert.equal(report.rows[0].billable, false);
  assert.equal(report.rows[0].revenueCents, null);
  const output = { ...report, ...range, businessName: 'Sample' };
  const email = clientReportEmail(output);
  assert.match(clientReportCsv(output), /"Action required","8100","",\r\n/);
  assert.equal(email.reportCsv.content, clientReportCsv(output));
  assert.match(email.text, /Action required/);
  assert.match(email.html, />Action required<\/td>/);
  const next = await buildClientReport({ ...options, startDate: '2026-09-21', endDate: '2026-10-20', carry: report.nextCarry });
  assert.equal(next.rows[0].carriedOver, true);
  assert.deepEqual(next.nextCarry, [appointment.id]);
  assert.deepEqual(next.totals, report.totals);
});

async function setup(t, { rest = false, env = {}, uncertain = false } = {}) {
  const mail = [], records = new Map(), calls = [];
  const h = await harness(t, { rest, env: { CRON_SECRET: 'test-cron', BOOKING_EMAIL_PROVIDER: 'sendgrid', ...env },
    sendgrid: { configured: true, sendEmail: async (to, message) => {
      mail.push({ to, ...message });
      if (uncertain) throw Error('Simulated provider timeout');
      return { status: 'accepted' };
    } } });
  h.jobber.accountIdentity = async () => h.jobber.account;
  h.jobber.readReportJobs = async ids => {
    calls.push(ids);
    return new Map(ids.map(id => [id, records.get(id)]));
  };
  const legacy = await h.login();
  const auth = createAdminAuth({ store: h.store, clock: h.now });
  const password = 'Synthetic-report-test-only-2026', email = 'master@example.test';
  const owner = await auth.prepareOwnerBootstrap({ email, name: 'Synthetic Owner' });
  const post = (endpoint, body, cookie) => h.call(endpoint, { method: 'POST', body, cookie });
  await post('/api/admin/owner-bootstrap/accept', { token: owner.token, password });
  const login = async () => (await post('/api/admin/login', { email, password })).cookie;
  let cookie = await login();
  await auth.activateNamedMode({ ownerId: owner.user.id });
  const get = (suffix = '') => h.call(path + suffix, { cookie });
  const { data: { scope } } = await get();
  assert.ok(scope);
  const generate = body => post(path, { scope, ...body }, cookie);
  const plan = body => h.call(path, { method: 'PATCH', body: { scope, ...body }, cookie });
  const cron = () => h.call(cronPath, { headers: { Authorization: 'Bearer test-cron' } });
  const move = async day => {
    h.advance(Date.parse(day + 'T15:10:00Z') - h.now());
    cookie = await login();
    assert.ok(cookie);
  };
  return { ...h, scope, get, generate, plan, cron, move, records, calls, mail, legacy, cookie, post };
}

test('Master-only report includes every booked date, accounts for Arizona time and remains a repeatable snapshot', async t => {
  const h = await setup(t, { rest: true });
  assert.equal((await h.call(path)).status, 401);
  assert.equal((await h.call(path, { cookie: h.legacy })).status, 401);
  const email = 'staff@example.test', password = 'Synthetic-test-only-password-staff';
  const invite = await h.post('/api/admin/users/invite', { name: 'Finance', email, permissions: ['appointments.view', 'finance.view', 'analytics.view'] }, h.cookie);
  await h.post('/api/admin/invite/accept', { token: invite.data.token, password });
  const staff = (await h.post('/api/admin/login', { email, password })).cookie;
  assert.ok(staff);
  for (const [method, url] of [['GET', path], ['GET', path + '/csv?id=anything'], ['PATCH', path], ['POST', path]]) {
    assert.equal((await h.call(url, { method, cookie: staff, ...(method === 'GET' ? {} : { body: {} }) })).status, 403);
  }
  for (const a of [
    booked('outside', { createdAt: '2026-09-01T06:59:59Z' }),
    booked('A', { customerName: '=SUM(1,2)', createdAt: '2026-09-01T07:00:00Z', bookedCommissionCents: 850 }),
    booked('B', { status: 'cancelled' }), booked('C', { createdAt: '2026-09-21T06:59:59Z' }),
    booked('D', { status: 'completed' }), booked('E', { status: 'action_needed' }),
    booked('F', { source: 'office' }), booked('G', { jobber: { accountId: 'OTHER' } }),
  ]) await h.store.insertAppointment(a);
  await h.store.insertAppointment(booked('tentative'), { status: 'confirming' });
  h.records.set('A', record('A'));
  h.records.set('B', record('B'));
  h.records.set('C', record('C', null));
  const run = await h.generate({ ...range, email: 'must-not-send@example.test' });
  assert.equal(run.status, 201, JSON.stringify(run.data));
  const r = run.data;
  assert.equal(r.emailStatus, 'off');
  assert.equal(h.mail.length, 0);
  assert.deepEqual(r.rows.map(row => row.status), ['completed', 'cancelled', 'unverified', 'unverified', 'upcoming']);
  assert.deepEqual(r.totals, { listed: 5, billableCount: 1, unverifiedCount: 2, revenueCents: 25819, commissionCents: 850 });
  assert.equal(r.cutoffVersion, 1);
  assert.equal(r.rows[0].completedOn, '2026-09-14');
  assert.equal(r.rows[1].completedOn, null);
  assert.equal(r.rows[0].invoicedOn, '2026-09-15');
  assert.equal(r.rows[1].revenueCents, null);
  assert.equal(r.rows[1].invoiceNumber, 'A-222');
  assert.doesNotMatch(JSON.stringify(r), /Private phone|private@example|Secret notes|ACCOUNT-A|tentative/);
  assert.ok(!h.calls.flat().includes('G'));
  assert.equal(await h.store.kvGet('billing:cycle'), null);
  h.records.clear();
  const saved = (await h.get('?id=' + r.id)).data;
  assert.deepEqual(saved, r);
  const list = (await h.get()).data;
  assert.equal(list.history[0].rows, undefined);
  const csv = await h.get('/csv?id=' + r.id);
  assert.match(csv.headers.get('content-type'), /text\/csv/);
  assert.match(csv.data, /^"Name","Date Booked","Date Completed","Date Invoiced","Status","Job #","Invoice #","Revenue"\r\n/);
  assert.ok(csv.data.includes(`"'=SUM(1,2)","09/01/2026","09/14/2026","09/15/2026","Completed","8100","A-222",258.19`));
  assert.doesNotMatch(csv.data, /999|Private phone|Secret notes/);
  assert.equal((await h.generate(range)).data.totals.billableCount, 0);
  h.jobber.account = { id: 'B', name: 'Other' };
  assert.equal((await h.get('?id=' + r.id)).status, 404);
  assert.equal((await h.get('/csv?id=' + r.id)).status, 404);
  assert.deepEqual((await h.get()).data.history, []);
  assert.equal((await h.generate(range)).status, 409);
});

test('tester exclusions match the linked job or a corroborated identity and leave operational bookings intact', async t => {
  const h = await setup(t, { rest: true });
  const person = { customerName: 'Sample Tester', phone: '+16025550123', phoneVerified: true };
  const make = (id, clientId, overrides = {}) => {
    const a = booked(id, { ...person, ...overrides });
    a.jobber.clientId = clientId;
    return a;
  };
  const seed = make('seed', 'client-test');
  const rows = [
    seed,
    { ...booked('duplicate'), jobber: seed.jobber },
    make('client', 'client-test', { customerName: '  SAMPLE   tester ', phone: '+16025550124' }),
    make('phone', 'another-id', { phone: '(602) 555-0123', customerName: 'sample tester' }),
    make('cancelled', 'client-test', { status: 'cancelled' }),
    make('family', 'client-test', { customerName: 'Another Person' }),
    make('namesake', 'client-other', { phone: '+16025550128' }),
    make('unverified-phone', 'client-different', { phoneVerified: false }),
  ];
  for (const [n, a] of rows.entries()) {
    if (a.jobber !== seed.jobber) a.jobber.jobNumber += n;
    await h.store.insertAppointment(a);
    const entry = record(a.jobber.jobId);
    entry.job.jobNumber = a.jobber.jobNumber;
    h.records.set(entry.job.id, entry);
  }
  await h.store.kvSet('billing:tester:' + seed.id, { accountId, jobId: seed.jobber.jobId });
  const { data: report, status } = await h.generate(range);
  assert.equal(status, 201);
  assert.deepEqual(h.calls.flat().sort(), ['family', 'namesake', 'unverified-phone']);
  assert.deepEqual(report.rows.map(r => r.jobNumber).sort(), ['8105', '8106', '8107']);
  assert.deepEqual(report.totals, { listed: 3, billableCount: 3, unverifiedCount: 0, revenueCents: 77457, commissionCents: 3600 });
  const csv = (await h.get('/csv?id=' + report.id)).data;
  assert.match(csv, /"Another Person"/);
  assert.doesNotMatch(csv, /"810[0-4]"|billing:tester|client-test/);
  assert.equal((await h.store.appointments()).length, rows.length);
  assert.deepEqual(await h.store.appointment(seed.id), seed);
});

test('marking a tester retires existing monthly carry and omits the test from email and CSV', async t => {
  const h = await setup(t);
  const a = booked('pending-test');
  await h.store.insertAppointment(a);
  h.records.set(a.id, record(a.id, null));
  const plan = await h.plan({ mode: 'monthly', nextRun: daily, email: 'review@example.test' });
  assert.equal(plan.status, 200);
  await h.move(daily);
  assert.equal((await h.cron()).data.report, 'accepted');
  const key = 'billing:reports:schedule:' + h.scope;
  assert.deepEqual((await h.store.kvGet(key)).carry, [a.id]);
  const prior = (await h.get()).data.history[0].id;
  await h.store.kvSet('billing:tester:' + a.id, { accountId, jobId: a.jobber.jobId });
  h.records.set(a.id, record(a.id, '2026-10-02T16:00:00Z'));
  await h.move('2026-10-22');
  assert.equal((await h.cron()).data.report, 'accepted');
  assert.deepEqual((await h.store.kvGet(key)).carry, []);
  assert.equal((await h.get()).data.history[0].totals.listed, 0);
  assert.equal((await h.get('?id=' + prior)).data.rows[0].status, 'upcoming');
  assert.match(h.mail[0].reportCsv.content, /Sample pending-test/);
  assert.doesNotMatch(JSON.stringify(h.mail[1]), /Sample pending-test|A-222|8100/);
});

test('manual reports include earlier bookings completed in range, even without prior report history', async t => {
  const h = await setup(t);
  await h.move('2027-03-15');
  const old = cycleBooking('older', 8209, '2026-11-15T07:00:00Z');
  const tooEarly = cycleBooking('finished-before', 8208, '2026-11-15T06:59:59.999Z');
  tooEarly.a.createdAt = '2026-11-10T16:00:00Z';
  old.a.createdAt = '2026-11-15T06:59:59.999Z';
  for (const { a, entry } of [
    old, tooEarly,
    cycleBooking('prior', 8210, '2026-12-15T06:59:59.999Z'),
    cycleBooking('rolled', 8211, '2026-12-15T07:00:00.000Z'),
    cycleBooking('later', 8212, '2027-01-15T07:00:00.000Z'),
  ]) {
    await h.store.insertAppointment(a);
    h.records.set(a.id, entry);
  }
  const first = await h.generate(novCycle);
  assert.equal(first.status, 201);
  assert.equal(first.data.totals.listed, 4);
  assert.equal(first.data.totals.billableCount, 2);
  assert.equal(first.data.rows[0].jobNumber, '8209');
  assert.equal(first.data.rows[0].carriedOver, true);
  assert.equal(first.data.rows[0].completedOn, '2026-11-15');
  const second = await h.generate(decCycle);
  assert.equal(second.status, 201);
  assert.deepEqual(second.data.rows.map(r => [r.jobNumber, r.status, r.carriedOver, r.billable, r.revenueCents]).sort(),
    [['8211', 'completed', true, true, 25819], ['8212', 'completed_later', true, false, null]]);
  assert.deepEqual(second.data.totals, { listed: 2, billableCount: 1, unverifiedCount: 0, revenueCents: 25819, commissionCents: 1200 });
  const third = await h.generate({ startDate: '2027-01-15', endDate: '2027-02-14' });
  assert.equal(third.status, 201);
  assert.deepEqual(third.data.rows.map(r => [r.jobNumber, r.carriedOver, r.billable, r.bookedOn]), [['8212', true, true, '2026-11-23']]);
});

test('a recurring month-end run survives February, carries unfinished work once and sends one account-bound CSV per run', async t => {
  const h = await setup(t, { rest: true });
  const email = 'review@example.test';
  const a = booked('late', { customerName: '<Example>', createdAt: '2027-01-04T16:00:00Z' });
  await h.store.insertAppointment(a);
  const future = record('late', null);
  future.job.visits.nodes[0].startAt = '2027-02-02T18:00:00Z';
  h.records.set('late', future);
  const setupRun = await h.plan({ mode: 'monthly', nextRun: '2027-01-31', email });
  assert.equal(setupRun.status, 200);
  assert.deepEqual(setupRun.data.schedule, { mode: 'monthly', nextRun: '2027-01-31', anchorDay: 31, startDate: '2026-12-31', endDate: '2027-01-30', email });
  assert.equal((await h.call(cronPath)).status, 401);
  assert.equal((await h.cron()).data.report, 'idle');
  await h.move('2027-01-31');
  const runs = await Promise.all([h.cron(), h.cron()]);
  assert.ok(runs.some(r => r.data.report === 'accepted'), JSON.stringify(runs));
  assert.equal(h.mail.length, 1);
  assert.equal(h.mail[0].to, email);
  assert.match(h.mail[0].html, /&lt;Example&gt;/);
  assert.match(h.mail[0].reportCsv.content, /Upcoming/);
  assert.doesNotMatch(JSON.stringify(h.mail), /Private phone|private@example|Secret notes/);
  const feb = (await h.get()).data;
  assert.equal(feb.history[0].totals.billableCount, 0);
  assert.equal(feb.schedule.nextRun, '2027-02-28');
  assert.equal(feb.schedule.startDate, '2027-01-31');
  assert.equal(feb.schedule.endDate, '2027-02-27');
  assert.equal((await h.plan({ mode: 'monthly', nextRun: '2027-02-28', email })).data.schedule.anchorDay, 31);
  const late = record('late', '2027-02-02T19:00:00Z');
  late.job.invoices.nodes[0].issuedDate = '2027-02-02T23:00:00Z';
  h.records.set('late', late);
  await h.move('2027-02-28');
  assert.equal((await h.cron()).data.report, 'accepted');
  assert.equal((await h.cron()).data.report, 'idle');
  const mar = (await h.get()).data;
  assert.equal(mar.history[0].totals.billableCount, 1);
  assert.equal((await h.get('?id=' + mar.history[0].id)).data.rows[0].carriedOver, true);
  assert.equal(mar.schedule.nextRun, '2027-03-31');
  assert.equal(mar.schedule.startDate, '2027-02-28');
  await h.move('2027-03-31');
  assert.equal((await h.cron()).data.report, 'accepted');
  assert.equal((await h.get()).data.history[0].totals.listed, 0);
  assert.equal(h.mail.length, 3);
  assert.equal((await h.plan({ mode: 'off' })).data.schedule, null);
  await h.move('2027-04-30');
  assert.equal((await h.cron()).data.report, 'idle');
});

test('validates ranges and recipients, holds incomplete verification, and automatically retires a one-time report', async t => {
  const h = await setup(t);
  const input = { mode: 'once', nextRun: daily, ...range, email: 'review@example.test' };
  for (const patch of [{ nextRun: '2026-09-21' }, { nextRun: '2026-09-31' }, { endDate: daily }, { email: 'one@example.test, two@example.test' }, {mode:'weekly'}]) {
    assert.equal((await h.plan({ ...input, ...patch })).status, 400);
  }
  for (const patch of [{ endDate: '2026-09-23' }, { startDate: '2026-09-21' }, { endDate: 'invalid' }]) {
    assert.equal((await h.generate({ ...range, ...patch })).status, 400);
  }
  assert.equal((await h.plan(input)).status, 200);
  await h.store.insertAppointment(booked('no-data', { status: 'completed' }));
  h.jobber.readReportJobs = async () => { throw Error('Provider failure'); };
  await h.move(daily);
  assert.equal((await h.cron()).data.report, 'held');
  assert.equal((await h.cron()).data.report, 'idle');
  const { schedule, history } = (await h.get()).data;
  assert.equal(schedule, null);
  assert.equal(history[0].emailStatus, 'held');
  assert.equal(history[0].totals.billableCount, 0);
  assert.equal(h.mail.length, 0);
});

test('does not retry uncertain sends or send to a different account', async t => {
  const h = await setup(t, { uncertain: true });
  const plan = { mode: 'once', nextRun: daily, ...range, email: 'review@example.test' };
  assert.equal((await h.plan(plan)).status, 200);
  await h.move(daily);
  h.jobber.accountIdentity = async () => ({ id: 'wrong-company' });
  assert.equal((await h.cron()).status, 409);
  assert.equal(h.mail.length, 0);
  h.jobber.accountIdentity = async () => h.jobber.account;
  assert.equal((await h.cron()).data.report, 'failed_or_uncertain');
  assert.equal((await h.cron()).data.report, 'idle');
  assert.equal(h.mail.length, 1);
  assert.equal((await h.get()).data.history.length, 1);
});

test('report attachments use UTF-8 CSV, fixed filenames and no arbitrary files', async () => {
  let sent;
  const provider = createSendGrid({ env: { SENDGRID_API_KEY: 'test', SENDGRID_FROM_EMAIL: 'from@example.test', SENDGRID_SENDER_VERIFIED: 'true' },
    fetchImpl: async (_, init) => { sent = JSON.parse(init.body); return new Response(null, { status: 202 }); } });
  const msg = { subject: 'Report', text: 'Summary', reportCsv: { filename: 'ChatDaddy-2026-01-01-to-2026-01-31.csv', content: 'Sample,José' } };
  await provider.sendEmail('sample@example.test', msg);
  assert.equal(sent.attachments[0].type, 'text/csv');
  assert.equal(Buffer.from(sent.attachments[0].content, 'base64').toString('utf8'), msg.reportCsv.content);
  await assert.rejects(provider.sendEmail('sample@example.test', { ...msg, reportCsv: { filename: 'other.html', content: 'test' } }), { code: 'INVALID_EMAIL' });
});

test('racing cancellations prevent sending stale reports and a later retry saves a cancelled row', async t => {
  const h = await setup(t);
  const a = booked('racing');
  await h.store.insertAppointment(a);
  await h.plan({ mode: 'once', nextRun: daily, ...range, email: 'review@example.test' });
  await h.move(daily);
  const completed = new Map([[a.id, record(a.id)]]);
  h.jobber.readReportJobs = async () => {
    await h.store.updateAppointment({ ...a, status: 'cancelled' });
    return completed;
  };
  assert.equal((await h.cron()).status, 409);
  assert.equal(h.mail.length, 0);
  assert.equal((await h.get()).data.history.length, 0);
  h.jobber.readReportJobs = async () => completed;
  assert.equal((await h.cron()).data.report, 'accepted');
  assert.match(h.mail[0].reportCsv.content, /Cancelled/);
  assert.equal((await h.get()).data.history[0].totals.billableCount, 0);
});

test('duplicate job links are listed but count only once and automation needs a configured worker', async t => {
  const h = await setup(t, { env: { CRON_SECRET: undefined } });
  const a = booked('same', { bookedCommissionCents: 725 });
  await h.store.insertAppointment(a);
  await h.store.insertAppointment({ ...a, id: 'duplicate', createdAt: '2026-09-04T22:00:01Z', bookedCommissionCents: 1800 });
  h.records.set(a.id, record(a.id));
  assert.equal((await h.plan({ mode: 'monthly', nextRun: daily })).status, 409);
  assert.equal((await h.cron()).status, 401);
  const { data } = await h.generate(range);
  assert.deepEqual(data.rows.map(row => row.status), ['completed', 'unverified']);
  assert.equal(data.totals.commissionCents, 725);
  assert.equal(data.totals.revenueCents, 25819);
  assert.equal(data.totals.billableCount, 1);
});

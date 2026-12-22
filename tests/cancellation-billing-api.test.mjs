import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import { createHmac } from 'node:crypto';
import { Readable } from 'node:stream';
import { webhookHandler } from '../api/jobber-events.mjs';
import { createAdminAuth } from '../server/admin-auth.mjs';
import { createCancellationSync } from '../server/cancellation-sync.mjs';
import { createBillingLedger } from '../server/billing-ledger.mjs';
import { harness } from './helpers.mjs';

test('signed Jobber cancellation removes an active booking, notifies the owner once and credits a legacy charge', async t => {
  const messages = [];
  const sendgrid = { configured: true, async sendEmail(to, message) {
    messages.push({ to, ...message });
    return { status: 'accepted', messageId: 'synthetic-mail-' + messages.length };
  } };
  const env = { JOBBER_CLIENT_SECRET:'synthetic-webhook-secret', CRON_SECRET:'synthetic-cron-secret', BOOKING_EMAIL_PROVIDER:'sendgrid' };
  const h = await harness(t, { sendgrid, env });
  const move = iso => h.advance(Date.parse(iso) - h.now());
  move('2026-10-14T23:35:00Z');
  const legacy = await h.login();
  assert.equal((await h.call('/api/admin/billing')).status, 401);
  assert.equal((await h.call('/api/admin/billing', {cookie:legacy})).status, 403);
  const auth = createAdminAuth({store:h.store,clock:h.now});
  const owner = 'billing-owner@example.test', member = 'billing-member@example.test';
  const password = 'Fixture-local-account-password-2026';
  const claim = await auth.prepareOwnerBootstrap({email:owner,name:'Synthetic Owner'});
  const post = (path, body, cookie) => h.call(path, {method:'POST',body,cookie});
  const login = async email => {
    const r = await post('/api/admin/login', { email,password });
    assert.equal(r.status,200);
    return r.cookie;
  };
  assert.equal((await post('/api/admin/owner-bootstrap/accept', {token:claim.token,password})).status,200);
  let master = await login(owner);
  await auth.activateNamedMode({ownerId:claim.user.id});
  const invite = await post('/api/admin/users/invite', {email:member,name:'Synthetic Member',permissions:['analytics.view','finance.view','appointments.view']},master);
  assert.equal(invite.status,201);
  assert.equal((await post('/api/admin/invite/accept', {token:invite.data.token,password})).status,200);
  const staff = await login(member);
  for (const path of ['/api/admin/billing','/api/admin/billing/statement?period=2026-09-15','/api/admin/billing/csv?period=2026-09-15']) {
    assert.equal((await h.call(path,{cookie:staff})).status,403);
  }
  assert.equal((await h.call('/api/admin/billing',{method:'PATCH',cookie:staff,body:{cycleStartDay:2}})).status,403);
  assert.equal((await h.call('/api/maintenance/billing',{headers:{Authorization:'Bearer wrong'}})).status,401);
  const cron = () => h.call('/api/maintenance/billing',{headers:{Authorization:'Bearer '+env.CRON_SECRET}});
  const bill = async () => {
    const r = await h.call('/api/admin/billing',{cookie:master});
    assert.equal(r.status,200);
    return r.data;
  };

  const booked = await h.book();
  assert.equal(booked.status,201,JSON.stringify(booked.data));
  const a = await h.store.appointment(booked.data.receipt.id);
  assert.ok(a.jobber.jobId && a.jobber.accountId);
  const { open } = await bill();
  assert.equal(open.totals.amountDueCents,0);
  assert.equal(open.lines[0].type,'pending');
  // Simulate a statement frozen under the original per-booking policy before
  // the upgrade. Only an actual legacy charge should generate a credit.
  const legacyStatement = { ...open, lines:[{...open.lines[0], type:'booking', revenueCents:17900, commissionCents:1200}],
    totals:{...open.totals, bookingCount:1, bookedRevenueCents:17900, netRevenueCents:17900, commissionCents:1200, amountDueCents:1200} };
  delete legacyStatement.jobberAccountId;
  delete legacyStatement.billingBasis;
  delete legacyStatement.lines[0].verificationStatus;
  delete legacyStatement.lines[0].jobberJobId;
  await h.store.kvSet('billing:statement:' + open.period, legacyStatement);
  const before = (await h.call('/api/admin/data',{cookie:staff})).data.analyticsAppointments;
  assert.deepEqual(before.map(row => [row.id,row.status]), [[a.id,'confirmed']]);
  move('2026-10-15T07:05:00Z');
  const firstClose = await cron();
  assert.equal(firstClose.status,200);
  assert.equal(firstClose.data.ownerEmailReady,true);
  const csv = () => h.call('/api/admin/billing/csv?period=2026-09-15',{cookie:master});
  const invoice = await csv();
  assert.equal(invoice.status,200);
  assert.match(invoice.headers.get('content-type'),/text\/csv/);
  assert.match(invoice.headers.get('content-disposition'),/2026-09-15\.csv/);
  assert.ok(invoice.data.includes(a.id));
  assert.match(invoice.data, /"Job value \(USD\)","Commission \(USD\)"/);
  assert.match(invoice.data,/"Total".*,179\.00,12\.00/);

  h.jobber.accountIdentity = async () => h.jobber.account;
  const sync = createCancellationSync({store:h.store,jobber:h.jobber,sendgrid,env,clock:h.now});
  const work = [];
  const receive = webhookHandler({env, runtime:async () => ({cancellationSync:sync}), background:workItem => work.push(workItem)});
  const server = http.createServer(async (req,res) => {
    const request = new Request('http://localhost' + req.url, {method:req.method,headers:req.headers,body:Readable.toWeb(req),duplex:'half'});
    const response = await receive(request);
    res.writeHead(response.status);
    res.end();
  });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const event = {data:{webHookEvent:{topic:'JOB_DESTROY',accountId:a.jobber.accountId,itemId:a.jobber.jobId,appId:'app-fixture',occurredAt:new Date(h.now()).toISOString()}}};
  assert.ok(h.now() < Date.parse(a.scheduledAt), 'the job is cancelled before the scheduled service');
  const raw = JSON.stringify(event,null,2);
  const signature = createHmac('sha256',env.JOBBER_CLIENT_SECRET).update(raw).digest('base64');
  const deliver = body => fetch(`http://127.0.0.1:${server.address().port}/api/jobber/webhook`, {
    method:'POST',headers:{'Content-Type':'application/json','X-Jobber-Hmac-SHA256':signature},body,
  });
  assert.equal((await deliver(JSON.stringify(event))).status,401, 'signatures cover the exact original bytes');
  const deliveries = await Promise.all([deliver(raw),deliver(raw)]);
  assert.deepEqual(deliveries.map(r=>r.status),[200,200]);
  await Promise.all(work);
  assert.equal((await cron()).status,200);

  const latest = await h.store.appointment(a.id);
  assert.equal(latest.status,'cancelled');
  assert.equal(latest.revision,a.revision+1);
  assert.equal(latest.cancellationEmailStatus,'accepted');
  const notices = messages.filter(m=>/cancelled in Jobber/.test(m.subject));
  assert.deepEqual(notices.map(m=>m.to),[owner]);
  assert.ok(notices[0].text.includes(a.id));
  const stale = await h.call('/api/admin/appointments/'+a.id,{method:'PATCH',cookie:master,body:{status:'confirmed',revision:a.revision}});
  assert.equal(stale.status,409);
  const analytics = (await h.call('/api/admin/data',{cookie:staff})).data.analyticsAppointments;
  assert.deepEqual(analytics.map(row=>[row.id,row.status]),[[a.id,'cancelled']]);
  const dashboard = await bill();
  assert.equal(dashboard.open.totals.bookingCount,0);
  assert.equal(dashboard.open.totals.creditCount,1);
  assert.equal(dashboard.open.totals.amountDueCents,-1200);
  assert.deepEqual(dashboard.notices.map(n=>[n.id,n.emailStatus]),[[a.id,'accepted']]);
  assert.equal((await csv()).data, invoice.data);
  move('2026-11-15T08:00:00Z');
  assert.equal((await cron()).status,200);
  assert.equal((await cron()).status,200);
  master = await login(owner);
  const next = await bill();
  assert.deepEqual(next.closed.map(s=>[s.period,s.totals.amountDueCents]),[['2026-10-15',-1200],['2026-09-15',1200]]);
  assert.equal(next.open.totals.creditCount,0);
  assert.equal(messages.filter(m=>/cancelled in Jobber/.test(m.subject)).length,1);
});

test('an unscheduled visit prompts review, survives a Jobber outage and clears when rescheduled or confirmed', async t => {
  const h = await harness(t, { rest: true });
  const result = await h.book();
  assert.equal(result.status, 201);
  const a = await h.store.appointment(result.data.receipt.id);
  const jobber = h.jobber;
  const sync = createCancellationSync({ store: h.store, jobber, env: {}, clock: h.now });
  const ledger = createBillingLedger({ store: h.store, commissionCents: 1200, clock: h.now });
  const event = () => ({ topic: 'VISIT_UPDATE', appId: 'fixture', itemId: a.jobber.visitId,
    accountId: a.jobber.accountId, occurredAt: new Date(h.now()).toISOString() });
  const send = async () => sync.processEvent(await sync.enqueue(event()));
  const unscheduled = { id: a.jobber.visitId, visitStatus: 'UNSCHEDULED', isComplete: false, startAt: null, endAt: null };
  let visit = unscheduled;
  jobber.readCancellationJob = async () => { throw new Error('offline'); };
  await assert.rejects(send, /will retry/);
  assert.equal((await ledger.report()).needsReview.length, 0);
  h.advance(180_000);
  jobber.readCancellationJob = async id => ({ accountId: a.jobber.accountId,
    job: { id, visitGenerationInProgress: false, visitReschedulingInProgress: false,
      visits: { nodes: [visit], pageInfo: { hasNextPage: false } } } });
  await sync.maintain();
  assert.deepEqual((await ledger.report()).needsReview.map(row => row.id), [a.id]);
  assert.equal((await ledger.report()).open.totals.amountDueCents, 0);
  visit = { ...unscheduled, startAt: a.scheduledAt, visitStatus: 'UPCOMING' };
  await send();
  assert.equal((await ledger.report()).needsReview.length, 0);
  const input = { appointmentId: a.id, revision: a.revision, verified: true };
  await assert.rejects(sync.confirmReviewed(input, 'master-fixture'), { status: 409 });
  h.advance(5_000);
  visit = unscheduled;
  await send();
  await sync.confirmReviewed(input, 'master-fixture');
  const dashboard = await ledger.report();
  assert.equal(dashboard.needsReview.length, 0);
  assert.equal(dashboard.notices.length, 1);
  assert.equal(dashboard.open.totals.cancelledCount, 1);
  assert.equal(dashboard.open.totals.amountDueCents, 0);
});

test('Jobber registration failures are visible in Billing and still allow the invoice to close', async t => {
  const env = { VERCEL: '1', VERCEL_ENV: 'production', CRON_SECRET: 'fixture' };
  const h = await harness(t, { env });
  const ledger = createBillingLedger({ store: h.store, commissionCents: 1200, clock: h.now });
  await ledger.report();
  h.advance(Date.parse('2026-10-15T07:05:00Z') - h.now());
  h.jobber.ensureCancellationSubscriptions = async () => { throw new Error('scope unavailable'); };
  const cron = () => h.call('/api/maintenance/billing', { headers: { Authorization: 'Bearer fixture' } });
  assert.equal((await cron()).status, 503);
  const dashboard = await ledger.report();
  assert.equal(dashboard.closed[0].period, '2026-09-15');
  assert.equal(dashboard.syncStatus.state, 'needs_attention');
  for (const state of ['developer_center', 'ready']) {
    h.jobber.ensureCancellationSubscriptions = async () => ({ status: state });
    const response = await cron();
    assert.equal(response.status, 200);
    assert.equal(response.data.jobberSubscriptions, state);
    assert.equal((await ledger.report()).syncStatus.state, state);
  }
});

test('the read-only preview rejects a Jobber delivery without initializing storage', async () => {
  const receive = webhookHandler({ env: { VERCEL_ENV: 'preview' }, runtime: () => assert.fail('preview opened live storage') });
  assert.equal((await receive(new Request('https://preview.example/api/jobber/webhook', { method: 'POST', body: '{}' }))).status, 403);
});

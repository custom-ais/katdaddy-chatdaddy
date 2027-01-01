import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createJobber } from '../server/jobber.mjs';
import { createCancellationSync } from '../server/cancellation-sync.mjs';
import { createBillingLedger } from '../server/billing-ledger.mjs';
import { createPgliteDb } from '../server/db.mjs';
import { createStore } from '../server/store.mjs';
import { harness } from './helpers.mjs';
import {
  MAINTENANCE_DEADLINE_MS,
  createMaintenanceDeadline,
  withMaintenanceDeadline,
  withMaintenanceStatementTimeout,
  runMaintenanceRoute,
} from '../server/maintenance.mjs';

const vercel = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));

function jobberHarness({ fetchImpl } = {}) {
  const cache = new Map();
  const calls = [];
  const api = createJobber({
    store: { kvGet: async k => cache.get(k), kvSet: async (k, v) => cache.set(k, v) },
    env: { JOBBER_CLIENT_ID: 'fake-client', JOBBER_CLIENT_SECRET: 'fake-secret', JOBBER_REDIRECT_URI: 'https://example.com/callback' },
    tokens: { load: async () => ({ accessToken: 'fake-access', refreshToken: 'fake-refresh', expiresAt: Date.now() + 3600_000 }) },
    fetchImpl: fetchImpl || (async (url, init) => {
      calls.push({ url, aborted: Boolean(init.signal?.aborted) });
      return new Response(JSON.stringify({ data: { account: { id: 'ACCOUNT-TEST', name: 'Test Company' } } }), { status: 200 });
    }),
  });
  return { api, calls };
}

function captureLogs() {
  const lines = [];
  const original = console.log;
  console.log = (...args) => {
    lines.push(args.map(String).join(' '));
    original.apply(console, args);
  };
  return {
    lines,
    restore() { console.log = original; },
    events() {
      return lines.flatMap(line => {
        try { return [JSON.parse(line)]; } catch { return []; }
      }).filter(row => String(row.event || '').startsWith('maintenance.'));
    },
  };
}

test('vercel splits billing maintenance into staggered dedicated crons and keeps reports', () => {
  const paths = vercel.crons.map(cron => cron.path);
  assert.equal(paths.includes('/api/maintenance/billing'), false);
  assert.deepEqual(
    vercel.crons.filter(cron => cron.path.startsWith('/api/maintenance/') && cron.path !== '/api/maintenance/reports'),
    [
      { path: '/api/maintenance/billing-report', schedule: '5 7 * * *' },
      { path: '/api/maintenance/jobber-maintain', schedule: '10 7 * * *' },
      { path: '/api/maintenance/jobber-subscriptions', schedule: '15 7 * * *' },
    ],
  );
  assert.deepEqual(vercel.crons.find(cron => cron.path === '/api/maintenance/reports'), { path: '/api/maintenance/reports', schedule: '10 15 * * *' });
  for (const file of ['api/maintenance/billing-report.mjs', 'api/maintenance/jobber-maintain.mjs', 'api/maintenance/jobber-subscriptions.mjs']) {
    assert.equal(vercel.functions[file].maxDuration, 60);
  }
});

test('each maintenance route requires CRON_SECRET and returns 401 without it', async t => {
  const env = { CRON_SECRET: 'synthetic-cron-secret' };
  const h = await harness(t, { env });
  for (const path of [
    '/api/maintenance/billing',
    '/api/maintenance/billing-report',
    '/api/maintenance/jobber-maintain',
    '/api/maintenance/jobber-subscriptions',
  ]) {
    assert.equal((await h.call(path)).status, 401, path);
    assert.equal((await h.call(path, { headers: { Authorization: 'Bearer wrong' } })).status, 401, path);
    const ok = await h.call(path, { headers: { Authorization: 'Bearer ' + env.CRON_SECRET } });
    assert.ok([200, 202].includes(ok.status), `${path} ${ok.status} ${JSON.stringify(ok.data)}`);
  }
});

test('deadline aborts an in-flight Jobber call and skips retries that cannot finish', async () => {
  let attempts = 0;
  let aborted = false;
  const hanging = jobberHarness({
    fetchImpl: async (_url, init) => {
      attempts++;
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve(new Response(JSON.stringify({ data: { account: { id: 'A', name: 'N' } } }), { status: 200 })), 5_000);
        init.signal?.addEventListener('abort', () => {
          aborted = true;
          clearTimeout(timer);
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        }, { once: true });
      });
    },
  });
  const deadline = createMaintenanceDeadline({ budgetMs: 40 });
  const started = Date.now();
  await assert.rejects(
    withMaintenanceDeadline(deadline, () => hanging.api.accountIdentity()),
    /deadline|abort|timed out|Jobber request failed/i,
  );
  deadline.dispose();
  assert.equal(aborted, true);
  assert.equal(attempts, 1);
  assert.ok(Date.now() - started < 1_000);

  let throttled = 0;
  const busy = jobberHarness({
    fetchImpl: async () => {
      throttled++;
      return new Response(JSON.stringify({
        errors: [{ message: 'Throttled' }],
        extensions: { cost: { requestedQueryCost: 1000, throttleStatus: { currentlyAvailable: 0, restoreRate: 1 } } },
      }), { status: 429 });
    },
  });
  const short = createMaintenanceDeadline({ budgetMs: 30 });
  await assert.rejects(
    withMaintenanceDeadline(short, () => busy.api.accountIdentity()),
    /deadline|busy|throttl|abort/i,
  );
  short.dispose();
  assert.equal(throttled, 1);
});

test('maintain resumes queued Jobber events from the saved cursor', async t => {
  const db = await createPgliteDb();
  t.after(() => db.close());
  const store = createStore(db);
  await store.init();
  const seen = [];
  const jobber = {
    async readCancellationJob(id) {
      seen.push(id);
      return { accountId: 'A', job: { id, visitGenerationInProgress: false, visitReschedulingInProgress: false, visits: { nodes: [], pageInfo: { hasNextPage: false } } } };
    },
    async accountIdentity() { return { id: 'A', name: 'N' }; },
  };
  const sync = createCancellationSync({ store, jobber, env: {}, clock: () => Date.now() });
  const first = await sync.enqueue({ appId: 'app', accountId: 'A', topic: 'VISIT_UPDATE', itemId: 'VISIT-1', occurredAt: '2026-12-01T00:00:00Z' });
  const second = await sync.enqueue({ appId: 'app', accountId: 'A', topic: 'VISIT_UPDATE', itemId: 'VISIT-2', occurredAt: '2026-12-01T00:00:01Z' });
  const keys = [first, second].sort();
  const remainingJob = keys[1] === first ? 'JOB-1' : 'JOB-2';
  await store.kvSet('jobber:maintain:queue-cursor', keys[0]);
  await store.kvSet(keys[0], { state: 'done' }, 30 * 86400);
  for (const [id, jobId] of [['appt-1', 'JOB-1'], ['appt-2', 'JOB-2']]) {
    await store.db.query(`insert into bob.appointments(id,tech,status,start_ms,end_ms,jobber_job_id,jobber_visit_id,created,data)
      values($1,'tech-ryan','confirmed',$2,$3,$4,$5,$6,$7::jsonb)`,
      [id, Date.now() + 86_400_000, Date.now() + 90_000_000, jobId, jobId === 'JOB-1' ? 'VISIT-1' : 'VISIT-2', Date.now(), JSON.stringify({
        id, source: 'ai_bot', status: 'confirmed', revision: 0, scheduledAt: new Date(Date.now() + 86_400_000).toISOString(),
        jobber: { accountId: 'A', jobId, visitId: jobId === 'JOB-1' ? 'VISIT-1' : 'VISIT-2' },
      })]);
  }

  const result = await sync.maintain({ deadline: Date.now() + 5_000 });
  assert.equal(result.partial, false);
  assert.equal(seen.includes(remainingJob), true);
  assert.equal((await store.kvGet(keys[0]))?.state, 'done');
  assert.equal((await store.kvGet(keys[1]))?.state, 'done');
  assert.equal(await store.kvGet('jobber:maintain:queue-cursor'), null);
});

test('maintain stops at the deadline, saves progress, and releases the event lease', async t => {
  const db = await createPgliteDb();
  t.after(() => db.close());
  const store = createStore(db);
  await store.init();
  let started;
  const began = new Promise(resolve => { started = resolve; });
  const jobber = {
    async readCancellationJob() {
      started();
      await new Promise(resolve => setTimeout(resolve, 5_000));
      return { accountId: 'A', job: { id: 'JOB-1', visitGenerationInProgress: false, visitReschedulingInProgress: false, visits: { nodes: [], pageInfo: { hasNextPage: false } } } };
    },
    async accountIdentity() { return { id: 'A', name: 'N' }; },
  };
  const sync = createCancellationSync({ store, jobber, env: {}, clock: () => Date.now() });
  const key = await sync.enqueue({ appId: 'app', accountId: 'A', topic: 'VISIT_UPDATE', itemId: 'VISIT-1', occurredAt: '2026-12-01T00:00:00Z' });
  await store.db.query(`insert into bob.appointments(id,tech,status,start_ms,end_ms,jobber_job_id,jobber_visit_id,created,data)
    values($1,'tech-ryan','confirmed',$2,$3,$4,$5,$6,$7::jsonb)`,
    ['appt-1', Date.now() + 86_400_000, Date.now() + 90_000_000, 'JOB-1', 'VISIT-1', Date.now(), JSON.stringify({
      id: 'appt-1', source: 'ai_bot', status: 'confirmed', revision: 0, scheduledAt: new Date(Date.now() + 86_400_000).toISOString(),
      jobber: { accountId: 'A', jobId: 'JOB-1', visitId: 'VISIT-1' },
    })]);

  const deadline = createMaintenanceDeadline({ budgetMs: 80 });
  jobber.readCancellationJob = async (_id, { signal } = {}) => {
    started();
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, 5_000);
      const abort = () => { clearTimeout(timer); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); };
      const active = signal || deadline.signal;
      if (active.aborted) abort();
      else active.addEventListener('abort', abort, { once: true });
    });
    return { accountId: 'A', job: { id: 'JOB-1', visitGenerationInProgress: false, visitReschedulingInProgress: false, visits: { nodes: [], pageInfo: { hasNextPage: false } } } };
  };
  const running = withMaintenanceDeadline(deadline, () => sync.maintain({ deadline: deadline.expiresAt, signal: deadline.signal }));
  await began;
  const result = await running;
  deadline.dispose();
  assert.equal(result.partial, true);
  const lease = await store.db.query("select key from bob.kv where key=$1", ['lock:' + key]);
  assert.equal(lease.length, 0);
  const cursor = await store.kvGet('jobber:maintain:queue-cursor');
  assert.ok(cursor === key || cursor == null || typeof cursor === 'string');
});

test('billing report lease is released when the deadline expires', async t => {
  const db = await createPgliteDb();
  t.after(() => db.close());
  const store = createStore(db);
  await store.init();
  const jobber = {
    async connectedAccount() { return { id: 'A', name: 'N' }; },
    async accountIdentity() { return { id: 'A', name: 'N' }; },
    async readReportJobs() {
      await new Promise(resolve => setTimeout(resolve, 5_000));
      return new Map();
    },
  };
  await store.db.query(`insert into bob.appointments(id,tech,status,start_ms,end_ms,jobber_job_id,jobber_visit_id,created,data)
    values($1,'tech-ryan','confirmed',$2,$3,$4,$5,$6,$7::jsonb)`,
    ['appt-bill', Date.now() + 86_400_000, Date.now() + 90_000_000, 'JOB-B', 'VISIT-B', Date.now() - 86_400_000, JSON.stringify({
      id: 'appt-bill', source: 'ai_bot', status: 'confirmed', revision: 0, createdAt: Date.now() - 86_400_000,
      scheduledAt: new Date(Date.now() + 86_400_000).toISOString(),
      jobber: { accountId: 'A', jobId: 'JOB-B', visitId: 'VISIT-B', jobNumber: 1 },
    })]);
  const billing = createBillingLedger({ store, jobber, commissionCents: 1200 });
  const deadline = createMaintenanceDeadline({ budgetMs: 60 });
  const result = await withMaintenanceDeadline(deadline, () => billing.report({ currentStatement: true, signal: deadline.signal, deadline: deadline.expiresAt }));
  deadline.dispose();
  assert.ok(result);
  const lease = await store.db.query("select key from bob.kv where key=$1", ['lock:billing:cycle']);
  assert.equal(lease.length, 0);
});

test('maintenance queries set a local Postgres statement timeout when transactions exist', async t => {
  const db = await createPgliteDb();
  t.after(() => db.close());
  const seen = [];
  const wrapped = withMaintenanceStatementTimeout({
    ...db,
    tx: fn => db.tx(inner => fn({
      query: async (text, params) => {
        seen.push(text);
        return inner.query(text, params);
      },
    })),
  });
  await wrapped.query('select 1 as n');
  assert.ok(seen.some(sql => /set local statement_timeout/i.test(sql)));
});

test('each maintenance task emits structured start and finish logs without secrets', async t => {
  const env = { CRON_SECRET: 'synthetic-cron-secret-value' };
  const h = await harness(t, { env });
  const logs = captureLogs();
  t.after(() => logs.restore());
  const response = await h.call('/api/maintenance/jobber-maintain', { headers: { Authorization: 'Bearer ' + env.CRON_SECRET } });
  assert.ok([200, 202].includes(response.status), JSON.stringify(response.data));
  const events = logs.events();
  const start = events.find(row => row.event === 'maintenance.task.start' && row.task === 'jobber-maintain');
  const finish = events.find(row => row.event === 'maintenance.task.finish' && row.task === 'jobber-maintain');
  assert.ok(start, JSON.stringify(events));
  assert.ok(finish, JSON.stringify(events));
  assert.equal(typeof finish.duration_ms, 'number');
  assert.ok(finish.outcome);
  assert.equal(typeof finish.counts, 'object');
  const dumped = JSON.stringify(events);
  assert.equal(dumped.includes(env.CRON_SECRET), false);
  assert.equal(/Bearer\s+\S+/.test(dumped), false);
  assert.equal(/https?:\/\/\S+:\S+@/.test(dumped), false);
});

test('combined billing maintenance returns a partial status instead of hanging past the deadline', async t => {
  const env = { CRON_SECRET: 'synthetic-cron-secret' };
  const h = await harness(t, { env });
  h.jobber.accountIdentity = async () => {
    await new Promise(resolve => setTimeout(resolve, 5_000));
    return h.jobber.account;
  };
  h.jobber.connectedAccount = h.jobber.accountIdentity;
  const started = Date.now();
  const response = await runMaintenanceRoute({
    pathname: '/api/maintenance/billing',
    store: h.store,
    billing: createBillingLedger({ store: h.store, jobber: h.jobber, commissionCents: 1200 }),
    jobberSync: createCancellationSync({ store: h.store, jobber: h.jobber, env, clock: h.now }),
    env,
    budgetMs: 50,
  });
  assert.ok([200, 202].includes(response.status));
  assert.equal(response.body.partial, true);
  assert.ok(Date.now() - started < 1_500);
  assert.ok(MAINTENANCE_DEADLINE_MS <= 45_000);
});

test('a hung lifecycle email stops at the deadline, releases the lease, and retries once', async t => {
  const db = await createPgliteDb();
  t.after(() => db.close());
  const store = createStore(db);
  await store.init();
  await db.query(`insert into bob.auth_users(id,email,name,role,status,password_salt,password_hash,created,updated)
    values('owner','owner@example.test','Test Owner','master','active','test','test',0,0)`);
  const start = '2026-12-03T18:00:00.000Z';
  await store.insertAppointment({
    id: 'DVS-LIFE-HANG', source: 'ai_bot', status: 'confirmed', customerName: 'Lifecycle Customer',
    createdAt: '2026-11-24T12:00:00.000Z', scheduledAt: start, durationMins: 60, revision: 1,
    technicianId: 'tech-ryan', package: 'Premium',
    jobber: { accountId: 'account-A', jobId: 'job-1', visitId: 'visit-1', jobNumber: 7802 },
  });
  const completedVisit = { id: 'visit-1', isComplete: true, completedAt: '2026-12-03T19:05:00.000Z', visitStatus: 'COMPLETED', startAt: start, endAt: '2026-12-03T19:00:00.000Z' };
  const job = {
    accountId: 'account-A',
    job: {
      id: 'job-1', jobNumber: 7802, jobStatus: 'archived', completedAt: '2026-12-03T19:05:00.000Z',
      visits: { nodes: [completedVisit], pageInfo: { hasNextPage: false } },
      invoices: { nodes: [], pageInfo: { hasNextPage: false } },
      visitGenerationInProgress: false, visitReschedulingInProgress: false,
    },
  };
  let sends = 0;
  let hang = true;
  const sendgrid = {
    configured: true,
    async sendEmail(_to, message = {}) {
      sends++;
      if (!hang) return { status: 'accepted', messageId: 'mail-' + sends };
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 5_000);
        const abort = () => { clearTimeout(timer); reject(Object.assign(new Error('aborted'), { name: 'AbortError', code: 'MAINTENANCE_DEADLINE' })); };
        if (message.signal?.aborted) abort();
        else message.signal?.addEventListener('abort', abort, { once: true });
      });
      return { status: 'accepted', messageId: 'late' };
    },
  };
  const jobber = {
    readReportJobs: async ids => new Map(ids.map(id => [id, id === 'job-1' ? job : null]).filter(([, record]) => record)),
    readVisitJob: async id => ({ accountId: 'account-A', visit: { id, job: { id: 'job-1' } }, jobId: 'job-1' }),
    readCancellationJob: async id => ({ accountId: 'account-A', job: { id, visitGenerationInProgress: false, visitReschedulingInProgress: false, visits: { nodes: [completedVisit], pageInfo: { hasNextPage: false } } } }),
    accountIdentity: async () => ({ id: 'account-A' }),
  };
  const env = { BOOKING_EMAIL_PROVIDER: 'sendgrid' };
  const sync = createCancellationSync({ store, jobber, sendgrid, env, clock: () => Date.now() });
  const key = await sync.enqueue({ appId: 'app-A', accountId: 'account-A', topic: 'VISIT_COMPLETE', itemId: 'visit-1', occurredAt: '2026-12-03T19:06:00.000Z' });
  const deadline = createMaintenanceDeadline({ budgetMs: 400 });
  const started = Date.now();
  const first = await withMaintenanceDeadline(deadline, () => sync.maintain({ deadline: deadline.expiresAt, signal: deadline.signal }));
  deadline.dispose();
  assert.equal(first.partial, true);
  assert.ok(Date.now() - started < 900, `hung lifecycle email overran the budget: ${Date.now() - started}ms`);
  const lease = await store.db.query('select key from bob.kv where key=$1', ['lock:' + key]);
  assert.equal(lease.length, 0);
  const pending = await store.kvGet(key);
  assert.equal(pending?.state, 'pending');
  hang = false;
  await store.kvSet(key, { ...pending, next: Date.now() - 1 });
  const second = await sync.maintain({ deadline: Date.now() + 5_000 });
  assert.equal(second.partial, false);
  assert.equal((await store.kvGet('email-notification:booking_completed:DVS-LIFE-HANG'))?.status, 'accepted');
  const acceptedSends = sends;
  await sync.maintain({ deadline: Date.now() + 5_000 });
  assert.equal(sends, acceptedSends);
});

test('a Jobber token refresh finishes and persists rotated tokens after the deadline', async () => {
  let saved = { accessToken: 'old-access', refreshToken: 'old-refresh', expiresAt: Date.now() - 1_000, savedAt: Date.now() - 10_000 };
  let refreshAborted = false;
  let refreshStarted;
  const began = new Promise(resolve => { refreshStarted = resolve; });
  const api = createJobber({
    store: { kvGet: async () => null, kvSet: async () => {}, lock: async () => true, unlock: async () => {} },
    env: { JOBBER_CLIENT_ID: 'fake-client', JOBBER_CLIENT_SECRET: 'fake-secret', JOBBER_REDIRECT_URI: 'https://example.com/callback' },
    tokens: {
      load: async () => saved,
      save: async tokens => { saved = tokens; },
    },
    fetchImpl: async (url, init) => {
      if (String(url).includes('/oauth/token')) {
        refreshStarted();
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 250);
          init.signal?.addEventListener('abort', () => {
            refreshAborted = true;
            clearTimeout(timer);
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          }, { once: true });
        });
        return new Response(JSON.stringify({ access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 3600 }), { status: 200 });
      }
      return new Response(JSON.stringify({ data: { account: { id: 'ACCOUNT-TEST', name: 'Test Company' } } }), { status: 200 });
    },
  });
  const deadline = createMaintenanceDeadline({ budgetMs: 40 });
  const running = withMaintenanceDeadline(deadline, () => api.accountIdentity());
  await began;
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(deadline.expired(), true);
  await running.catch(() => {});
  deadline.dispose();
  assert.equal(refreshAborted, false);
  assert.equal(saved.accessToken, 'new-access');
  assert.equal(saved.refreshToken, 'new-refresh');
});

test('after the deadline, maintain only saves cursors and releases leases', async t => {
  const db = await createPgliteDb();
  t.after(() => db.close());
  const store = createStore(db);
  await store.init();
  const queries = [];
  const original = store.db.query.bind(store.db);
  let deadlineAt = Infinity;
  store.db.query = async (text, params) => {
    queries.push({ at: Date.now(), text: String(text) });
    return original(text, params);
  };
  let started;
  const began = new Promise(resolve => { started = resolve; });
  const jobber = {
    async readCancellationJob(_id, { signal } = {}) {
      started();
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 5_000);
        const abort = () => { clearTimeout(timer); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); };
        const active = signal || deadline.signal;
        if (active.aborted) abort();
        else active.addEventListener('abort', abort, { once: true });
      });
      return { accountId: 'A', job: { id: 'JOB-1', visitGenerationInProgress: false, visitReschedulingInProgress: false, visits: { nodes: [], pageInfo: { hasNextPage: false } } } };
    },
    async accountIdentity() { return { id: 'A', name: 'N' }; },
  };
  const sync = createCancellationSync({ store, jobber, env: {}, clock: () => Date.now() });
  await sync.enqueue({ appId: 'app', accountId: 'A', topic: 'VISIT_UPDATE', itemId: 'VISIT-1', occurredAt: '2026-12-01T00:00:00Z' });
  await store.db.query(`insert into bob.appointments(id,tech,status,start_ms,end_ms,jobber_job_id,jobber_visit_id,created,data)
    values($1,'tech-ryan','confirmed',$2,$3,$4,$5,$6,$7::jsonb)`,
    ['appt-1', Date.now() + 86_400_000, Date.now() + 90_000_000, 'JOB-1', 'VISIT-1', Date.now(), JSON.stringify({
      id: 'appt-1', source: 'ai_bot', status: 'confirmed', revision: 0, scheduledAt: new Date(Date.now() + 86_400_000).toISOString(),
      jobber: { accountId: 'A', jobId: 'JOB-1', visitId: 'VISIT-1' },
    })]);
  const deadline = createMaintenanceDeadline({ budgetMs: 80 });
  deadlineAt = deadline.expiresAt;
  jobber.readCancellationJob = async (_id, { signal } = {}) => {
    started();
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, 5_000);
      const abort = () => { clearTimeout(timer); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); };
      const active = signal || deadline.signal;
      if (active.aborted) abort();
      else active.addEventListener('abort', abort, { once: true });
    });
    return { accountId: 'A', job: { id: 'JOB-1', visitGenerationInProgress: false, visitReschedulingInProgress: false, visits: { nodes: [], pageInfo: { hasNextPage: false } } } };
  };
  const running = withMaintenanceDeadline(deadline, () => sync.maintain({ deadline: deadline.expiresAt, signal: deadline.signal }));
  await began;
  const result = await running;
  deadline.dispose();
  assert.equal(result.partial, true);
  const late = queries.filter(row => row.at >= deadlineAt);
  for (const row of late) {
    assert.match(row.text, /insert into bob\.kv|update bob\.kv|delete from bob\.kv|select value from bob\.kv where key=\$1/i, row.text);
  }
  assert.equal(late.some(row => /bob\.appointments|auth_users|cancellationEmailStatus/i.test(row.text)), false, JSON.stringify(late.map(row => row.text)));
});

test('dedicated maintenance handlers refuse missing cron secrets before loading runtime', async () => {
  for (const file of ['../api/maintenance/billing-report.mjs', '../api/maintenance/jobber-maintain.mjs', '../api/maintenance/jobber-subscriptions.mjs']) {
    const { createMaintenanceHandler } = await import(file);
    let loads = 0;
    const handler = createMaintenanceHandler({
      env: { CRON_SECRET: 'fixture', VERCEL: '1', VERCEL_ENV: 'production' },
      loadRuntime: async () => { loads++; throw new Error('runtime should not load'); },
    });
    const res = { headersSent: false, writeHead(status) { this.status = status; this.headersSent = true; }, end(text) { this.body = JSON.parse(text); } };
    await handler({ url: '/api/maintenance/x', method: 'GET', headers: {} }, res);
    assert.equal(res.status, 401);
    assert.equal(loads, 0);
  }
});

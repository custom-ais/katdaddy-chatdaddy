import { AsyncLocalStorage } from 'node:async_hooks';
import { timingSafeEqual } from 'node:crypto';

export const MAINTENANCE_DEADLINE_MS = 45_000;
export const MAINTENANCE_STATEMENT_TIMEOUT_MS = 8_000;
export const MAINTENANCE_PATHS = Object.freeze({
  combined: '/api/maintenance/billing',
  billingReport: '/api/maintenance/billing-report',
  jobberMaintain: '/api/maintenance/jobber-maintain',
  jobberSubscriptions: '/api/maintenance/jobber-subscriptions',
  reports: '/api/maintenance/reports',
});

const als = new AsyncLocalStorage();
const MIN_RETRY_MS = 400;

const deadlineError = () => Object.assign(new Error('Maintenance deadline reached.'), { code: 'MAINTENANCE_DEADLINE', status: 202 });

export function currentMaintenanceDeadline() {
  return als.getStore() || null;
}

export function withMaintenanceDeadline(deadline, fn) {
  return als.run(deadline, fn);
}

export function createMaintenanceDeadline({ budgetMs = MAINTENANCE_DEADLINE_MS, clock = Date.now } = {}) {
  const controller = new AbortController();
  const expiresAt = clock() + budgetMs;
  const timer = setTimeout(() => {
    if (!controller.signal.aborted) controller.abort(deadlineError());
  }, Math.max(1, budgetMs));
  timer.unref?.();
  return {
    signal: controller.signal,
    expiresAt,
    budgetMs,
    remaining() { return Math.max(0, expiresAt - clock()); },
    expired() { return controller.signal.aborted || clock() >= expiresAt; },
    throwIfExpired() { if (this.expired()) throw deadlineError(); },
    dispose() { clearTimeout(timer); },
  };
}

export function combineAbortSignals(...signals) {
  const active = signals.filter(Boolean);
  if (!active.length) return undefined;
  if (active.length === 1) return active[0];
  return AbortSignal.any(active);
}

export function maintenanceRequestSignal(explicit, { attemptMs = 20_000 } = {}) {
  const deadline = currentMaintenanceDeadline();
  const remaining = deadline ? Math.max(1, deadline.remaining()) : attemptMs;
  return combineAbortSignals(explicit, deadline?.signal, AbortSignal.timeout(Math.min(attemptMs, remaining)));
}

export async function abortableWait(ms, signal = currentMaintenanceDeadline()?.signal) {
  if (ms <= 0) return;
  if (signal?.aborted) throw deadlineError();
  await new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(deadlineError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function retryFitsDeadline(waitMs, signal = currentMaintenanceDeadline()?.signal) {
  const deadline = currentMaintenanceDeadline();
  if (signal?.aborted || deadline?.expired()) return false;
  const remaining = deadline ? deadline.remaining() : Infinity;
  return remaining >= waitMs + MIN_RETRY_MS;
}

export async function raceDeadline(promise, deadline = currentMaintenanceDeadline()) {
  if (!deadline) return promise;
  if (deadline.expired()) throw deadlineError();
  return await new Promise((resolve, reject) => {
    const onAbort = () => reject(deadlineError());
    deadline.signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(promise).then(resolve, reject).finally(() => deadline.signal.removeEventListener('abort', onAbort));
  });
}

export function authorizeCron(req, env) {
  const secret = env?.CRON_SECRET;
  const header = req?.headers?.authorization || req?.headers?.Authorization || '';
  if (!secret) return false;
  const expected = Buffer.from('Bearer ' + secret);
  const actual = Buffer.from(String(header));
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function logMaintenance(payload) {
  const safe = { ...payload };
  for (const key of Object.keys(safe)) {
    if (/secret|token|authorization|password|cookie/i.test(key)) delete safe[key];
  }
  console.log(JSON.stringify(safe));
}

export function withMaintenanceStatementTimeout(db, timeoutMs = MAINTENANCE_STATEMENT_TIMEOUT_MS) {
  if (!db || typeof db.query !== 'function') return db;
  const ms = Number(timeoutMs);
  if (!Number.isInteger(ms) || ms < 1) return db;
  const apply = async (runner, text, params) => {
    if (!runner?.query) return db.query(text, params);
    if (/^\s*set\s+local\s+statement_timeout/i.test(text)) return runner.query(text, params);
    await runner.query(`SET LOCAL statement_timeout = '${ms}ms'`);
    return runner.query(text, params);
  };
  if (typeof db.tx !== 'function' || db.kind === 'supabase-rest') {
    return {
      ...db,
      query: (text, params) => db.query(text, params),
    };
  }
  return {
    ...db,
    query: (text, params) => db.tx((inner) => apply(inner, text, params)),
    tx: (fn) => db.tx((inner) => fn({
      ...inner,
      query: (text, params) => apply(inner, text, params),
    })),
  };
}

export async function queryWithMaintenanceTimeout(db, text, params) {
  if (!currentMaintenanceDeadline()) return db.query(text, params);
  return withMaintenanceStatementTimeout(db).query(text, params);
}

async function runLoggedTask(task, work) {
  const started = Date.now();
  logMaintenance({ event: 'maintenance.task.start', task, started_at: new Date(started).toISOString() });
  try {
    const value = await work();
    const outcome = value?.partial ? 'partial' : 'ok';
    const counts = value?.counts && typeof value.counts === 'object' ? value.counts : {};
    logMaintenance({ event: 'maintenance.task.finish', task, duration_ms: Date.now() - started, outcome, counts });
    return { status: 'fulfilled', value };
  } catch (error) {
    const deadline = error?.code === 'MAINTENANCE_DEADLINE' || currentMaintenanceDeadline()?.expired();
    const outcome = deadline ? 'partial' : 'error';
    logMaintenance({
      event: 'maintenance.task.finish', task, duration_ms: Date.now() - started, outcome,
      counts: {}, error: String(error?.message || error).slice(0, 180),
    });
    if (deadline) return { status: 'fulfilled', value: { partial: true, counts: {} } };
    return { status: 'rejected', reason: error };
  }
}

export async function runMaintenanceRoute({
  pathname, store, billing, jobberSync, env, clock = Date.now, budgetMs = MAINTENANCE_DEADLINE_MS,
} = {}) {
  const deadline = createMaintenanceDeadline({ budgetMs, clock });
  try {
    return await withMaintenanceDeadline(deadline, async () => {
      if (pathname === MAINTENANCE_PATHS.billingReport) {
        const task = await runLoggedTask('billing-report', () => billing.report({
          currentStatement: true, signal: deadline.signal, deadline: deadline.expiresAt,
        }));
        if (task.status === 'rejected') return { status: 503, body: { ok: false, error: 'The billing statement could not be finalized.' } };
        const partial = Boolean(task.value?.partial) || deadline.expired();
        return { status: partial ? 202 : 200, body: { ok: !partial, partial, task: 'billing-report' } };
      }
      if (pathname === MAINTENANCE_PATHS.jobberMaintain) {
        const task = await runLoggedTask('jobber-maintain', () => jobberSync.maintain({
          deadline: deadline.expiresAt, signal: deadline.signal,
        }));
        if (task.status === 'rejected') return { status: 503, body: { ok: false, error: 'Jobber booking reconciliation needs another pass.' } };
        const partial = Boolean(task.value?.partial) || deadline.expired();
        return {
          status: partial ? 202 : 200,
          body: { ok: !partial, partial, ownerEmailReady: Boolean(task.value?.ownerEmailReady), counts: task.value?.counts || {} },
        };
      }
      if (pathname === MAINTENANCE_PATHS.jobberSubscriptions) {
        const task = await runLoggedTask('jobber-subscriptions', () => jobberSync.checkSubscriptions({
          deadline: deadline.expiresAt, signal: deadline.signal,
        }));
        if (task.status === 'rejected') {
          return { status: 503, body: { ok: false, jobberSubscriptions: 'needs_attention',
            error: 'Jobber did not confirm the webhook subscriptions. Check the app in the Jobber Developer Center.' } };
        }
        const partial = Boolean(task.value?.partial) || deadline.expired();
        return { status: partial ? 202 : 200, body: { ok: !partial, partial, jobberSubscriptions: task.value?.state || 'skipped' } };
      }

      const billingTask = await runLoggedTask('billing-report', () => billing.report({
        currentStatement: true, signal: deadline.signal, deadline: deadline.expiresAt,
      }));
      const maintainTask = deadline.expired()
        ? { status: 'fulfilled', value: { partial: true, ownerEmailReady: false, counts: {} } }
        : await runLoggedTask('jobber-maintain', () => jobberSync.maintain({ deadline: deadline.expiresAt, signal: deadline.signal }));
      const subscriptionTask = deadline.expired()
        ? { status: 'fulfilled', value: { partial: true, state: 'skipped' } }
        : await runLoggedTask('jobber-subscriptions', () => jobberSync.checkSubscriptions({ deadline: deadline.expiresAt, signal: deadline.signal }));

      if (billingTask.status === 'rejected') return { status: 503, body: { ok: false, error: 'The billing statement could not be finalized.' } };
      if (maintainTask.status === 'rejected') return { status: 503, body: { ok: false, error: 'Jobber booking reconciliation needs another pass.' } };
      const ownerEmailReady = Boolean(maintainTask.value?.ownerEmailReady);
      if (subscriptionTask.status === 'rejected') {
        return { status: 503, body: { ok: false, ownerEmailReady, jobberSubscriptions: 'needs_attention',
          error: 'Jobber did not confirm the webhook subscriptions. Check the app in the Jobber Developer Center.' } };
      }
      const partial = Boolean(billingTask.value?.partial || maintainTask.value?.partial || subscriptionTask.value?.partial || deadline.expired());
      return {
        status: partial ? 202 : 200,
        body: {
          ok: !partial, partial, ownerEmailReady,
          jobberSubscriptions: subscriptionTask.value?.state || 'skipped',
        },
      };
    });
  } finally {
    deadline.dispose();
  }
}

export function isMaintenancePath(pathname) {
  return Object.values(MAINTENANCE_PATHS).includes(pathname);
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { createAdminAuth } from '../server/admin-auth.mjs';
import { requireAdminRoute } from '../server/admin-authorization.mjs';
import { harness } from './helpers.mjs';

for (const rest of [false, true]) {
  test(`monthly API costs add concurrent counters and retain unknown amounts (${rest ? 'REST' : 'Postgres'})`, async t => {
    const h = await harness(t, { rest });
    h.advance(Date.parse('2026-10-01T06:59:59Z') - h.now());
    const event = { provider: 'openai', operation: 'interpret', model: 'gpt-4.1-mini' };
    await Promise.all(Array.from({ length: 10 }, () => h.store.recordApiUsage({
      ...event, units: { inputTokens: 7 }, estimatedUsd: 0.0000028,
    })));
    await h.store.recordApiUsage({ ...event, units: { outputTokens: 1 }, actualUsd: 0, estimatedUsd: 1 });
    await h.store.recordApiUsage({ ...event, units: {}, estimatedUsd: null });
    await h.store.recordApiUsage({ provider: 'sendgrid', operation: 'email', units: { emails: 2 } });

    h.advance(1000); // midnight in Arizona
    assert.deepEqual((await h.store.apiCostsForMonth()).totals, { calls: 0, actualUsd: null, estimatedUsd: null, unpricedCalls: 0 });
    const report = await h.store.apiCostsForMonth('2026-09');
    assert.equal(report.timezone, 'America/Phoenix');
    assert.deepEqual(report.totals, { calls: 13, actualUsd: 0, estimatedUsd: 0.000028, unpricedCalls: 2 });
    assert.deepEqual(report.rows[0], { ...event, calls: 12, units: {inputTokens: 70, outputTokens: 1}, estimatedUsd: 0.000028, actualUsd: 0, unpricedCalls: 1 });
    assert.equal(report.rows[1].estimatedUsd, null);
    assert.equal(report.rows[1].actualUsd, null);
  });
}

test('the signed-in Master Admin can load the monthly report from the portal', async t => {
  const h = await harness(t);
  const path = '/api/admin/api-costs';
  assert.equal((await h.call(path)).status, 401);
  assert.equal((await h.call(path, { cookie: await h.login() })).status, 403);
  assert.throws(() => requireAdminRoute({ role: 'member', permissions: ['finance.view'] }, 'GET', path), { status: 403 });
  const auth = createAdminAuth({ store: h.store, clock: h.store.clock });
  const email = 'costs-owner@example.test';
  const password = 'Synthetic-billing-view-password!';
  const owner = await auth.prepareOwnerBootstrap({ email, name: 'Test owner' });
  const accept = await h.call('/api/admin/owner-bootstrap/accept', {method: 'POST', body: { token: owner.token, password }});
  assert.equal(accept.status, 200);
  const login = await h.call('/api/admin/login', {method: 'POST', body: { email, password }});
  await auth.activateNamedMode({ ownerId: owner.user.id });
  await h.store.recordApiUsage({ provider: 'twilio', operation: 'sms', units: { messages: 1 }, actualUsd: 0.01 });
  const current = await h.call(path, { cookie: login.cookie });
  assert.equal(current.status, 200);
  assert.equal(current.data.month, '2026-09');
  assert.equal(current.data.totals.actualUsd, 0.01);
  assert.equal(current.data.rows[0].units.messages, 1);
  assert.equal((await h.call(path + '?month=2026-13', { cookie: login.cookie })).status, 400);
});

import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { createCancellationSync } from '../server/cancellation-sync.mjs';
import { createBillingLedger } from '../server/billing-ledger.mjs';
import { inspectCancellationSchedule, reviewableJobberCancellation, verifyJobberWebhook } from '../server/jobber-cancellations.mjs';
import { harness } from './helpers.mjs';

const env = { JOBBER_CLIENT_SECRET: 'fixture-webhook-secret' };
const emptyJob = id => ({ id, visitGenerationInProgress: false, visitReschedulingInProgress: false,
  visits: { nodes: [], pageInfo: { hasNextPage: false } } });

function signedEvent(topic, a, occurredAt) {
  const itemId = topic === 'JOB_DESTROY' ? a.jobber.jobId : a.jobber.visitId;
  const raw = Buffer.from(JSON.stringify({ data: { webHookEvent: { topic, appId: 'fixture', accountId: a.jobber.accountId, itemId, occurredAt } } }));
  const signature = createHmac('sha256', env.JOBBER_CLIENT_SECRET).update(raw).digest('base64');
  return verifyJobberWebhook(raw, { 'x-jobber-hmac-sha256': signature }, env);
}

for (const topic of ['JOB_DESTROY', 'VISIT_DESTROY']) {
  test(`a signed post-start ${topic} stays unbilled until the Master checks the cancellation in Jobber`, async t => {
    const h = await harness(t, { rest: true });
    const booking = await h.book();
    assert.equal(booking.status, 201);
    const a = await h.store.appointment(booking.data.receipt.id);
    h.advance(Date.parse(a.scheduledAt) - h.now() + 60_000);
    const original = new Date(h.now()).toISOString();
    const event = signedEvent(topic, a, original);
    const {accountId, jobId, visitId} = a.jobber;
    const matching = { accountId, job: topic === 'JOB_DESTROY' ? null : emptyJob(jobId) };
    let live = matching;
    let reads = 0;
    h.jobber.readCancellationJob = async id => { assert.equal(id, jobId); reads++; return live; };
    h.jobber.readDeletionAudit = async () => { throw new Error('history unavailable'); };
    const sync = createCancellationSync({ store: h.store, jobber: h.jobber, env, clock: h.now });
    const ledger = createBillingLedger({ store: h.store, commissionCents: 1200, clock: h.now });
    const input = { appointmentId: a.id, revision: a.revision, verified: true };
    const markerKey = 'jobber:cancel-review:' + a.id;
    await sync.maintain();
    assert.equal(await h.store.kvGet(markerKey), null, 'a missing record alone cannot start deletion review');
    await assert.rejects(sync.confirmReviewed(input, 'master-fixture'), { status: 409 });

    const key = await sync.enqueue(event);
    const before = reads;
    await sync.processEvent(key);
    assert.ok(reads > before);
    assert.deepEqual(await h.store.kvGet(markerKey), { accountId, jobId, visitId, reason: 'deleted', topic, occurredAt: original });
    h.advance(60_000);
    await sync.maintain();
    const bill = await ledger.report();
    assert.deepEqual(bill.needsReview.map(r => [r.id, r.reason]), [[a.id, 'deleted']]);
    assert.equal(bill.open.totals.amountDueCents, 0);
    assert.equal(bill.open.lines[0].verificationStatus, 'unverified');
    await assert.rejects(sync.confirmReviewed({ ...input, verified: false }, 'master-fixture'), { status: 400 });
    for (const changed of [
      { ...matching, accountId: 'different' },
      { accountId, job: { ...emptyJob(jobId), visits: { nodes: [{ id: 'replacement' }], pageInfo: { hasNextPage: false } } } },
      { accountId, job: { ...emptyJob(jobId), visitReschedulingInProgress: true } },
    ]) {
      live = changed;
      await assert.rejects(sync.confirmReviewed(input, 'master-fixture'), { status: 409 });
      assert.equal((await h.store.appointment(a.id)).status, 'confirmed');
    }
    live = matching;
    const beforeConfirm = reads;
    await sync.confirmReviewed(input, 'master-fixture');
    assert.ok(reads > beforeConfirm);
    const saved = await h.store.appointment(a.id);
    assert.equal(saved.cancelledAt, original, 'uses the signed event time even when reviewed later');
    assert.equal(saved.status, 'cancelled');
    assert.equal(await h.store.kvGet(markerKey), null);
    await sync.processEvent(await sync.enqueue(event));
    assert.equal((await h.store.appointment(a.id)).revision, a.revision + 1);
    assert.equal((await ledger.report()).open.totals.amountDueCents, 0);
  });
}

test('wrong identities, unrelated updates, a completed visit and a partial schedule cannot create deletion review', async () => {
  const a = { source: 'ai_bot', status: 'confirmed', scheduledAt: '2026-12-01T12:00:00Z',
    createdAt: '2026-11-25T12:00:00Z', jobber: { accountId: 'account', jobId: 'job', visitId: 'visit' } };
  const event = signedEvent('VISIT_DESTROY', a, '2026-12-02T12:00:00.000Z');
  let job = emptyJob('job');
  let nodes = [];
  const jobber = { readCancellationJob: async () => ({ accountId: 'account', job }),
    readDeletionAudit: async () => ({ accountId: 'account', audit: { nodes, pageInfo: { hasNextPage: false } } }) };
  const marker = (await inspectCancellationSchedule(jobber, a, event)).review;
  assert.equal(marker.reason, 'deleted');
  for (const change of [{ accountId: 'wrong' }, { itemId: 'wrong' }, { topic: 'VISIT_UPDATE' }]) {
    assert.equal((await inspectCancellationSchedule(jobber, a, { ...event, ...change }))?.review ?? null, null);
  }
  for (const change of [{ accountId: 'wrong' }, { jobId: 'wrong' }, { visitId: 'wrong' }, { occurredAt: a.createdAt }, { topic: 'JOB_CLOSED' }]) {
    assert.equal(await reviewableJobberCancellation(jobber, a, { ...marker, ...change }), false);
  }
  nodes = [{ targetId: 'visit', targetType: 'ToDo', eventType: 'DELETE', performedAt: event.occurredAt, targetChanges: { isComplete: [true, null] } }];
  assert.equal((await inspectCancellationSchedule(jobber, a, event)).review, null);
  assert.equal(await reviewableJobberCancellation(jobber, a, marker), false);
  nodes = [];
  job.visits.pageInfo.hasNextPage = true;
  assert.equal((await inspectCancellationSchedule(jobber, a, event)).review, null);
  job = null;
  assert.equal(await reviewableJobberCancellation(jobber, a, marker), false);
  job = { ...emptyJob('job'), visits: { nodes: [{ id: 'regenerated' }], pageInfo: { hasNextPage: false } } };
  assert.equal((await inspectCancellationSchedule(jobber, a, undefined, marker)).review, null);
});

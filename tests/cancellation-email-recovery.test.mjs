import assert from 'node:assert/strict';
import test from 'node:test';
import { createCancellationSync } from '../server/cancellation-sync.mjs';
import { createPgliteDb } from '../server/db.mjs';
import { createStore } from '../server/store.mjs';

async function fixture(t) {
  const db = await createPgliteDb();
  t.after(() => db.close());
  let now = Date.parse('2026-12-01T18:00:00Z');
  const clock = () => now;
  const store = createStore(db, { clock });
  await db.query(`insert into bob.auth_users(id,email,name,role,status,password_salt,password_hash,created,updated)
    values('owner','owner@example.test','Test Owner','master','active','test','test',0,0)`);
  const id = 'synthetic-cancellation';
  await store.insertAppointment({ id, status:'cancelled', cancellationSource:'jobber', cancellationEmailStatus:'pending',
    technicianId:'synthetic-tech', scheduledAt:'2026-12-03T18:00:00Z', durationMins:45 });
  const env = { BOOKING_EMAIL_PROVIDER:'sendgrid' };
  const messages = [];
  const sendgrid = { configured:true, async sendEmail(to) {
    messages.push(to);
    return { status:'accepted' };
  } };
  const sync = createCancellationSync({store,jobber:{},sendgrid,env,clock});
  return { db, store, env, messages, sendgrid, sync, id, clock, advance:ms => { now += ms; },
    status:async () => (await store.appointment(id)).cancellationEmailStatus,
    receiptKey:'email-notification:booking_cancelled:' + id };
}

// Pause the specified database write immediately before it would commit.
function delayStatusWrite(db, status) {
  const ready = Promise.withResolvers(), proceed = Promise.withResolvers();
  const query = db.query;
  db.query = async (sql, params) => {
    if (sql.includes('update bob.appointments set data=jsonb_set') && params[1] === status) {
      ready.resolve();
      await proceed.promise;
    }
    return query(sql,params);
  };
  return {ready:ready.promise, release:proceed.resolve};
}

test('a concurrent worker observing an old unresolved claim cannot overwrite SendGrid acceptance', async t => {
  const f = await fixture(t);
  const sending = Promise.withResolvers(), finish = Promise.withResolvers();
  const send = f.sendgrid.sendEmail;
  f.sendgrid.sendEmail = async to => {
    sending.resolve();
    await finish.promise;
    return send(to);
  };
  const first = f.sync.maintain();
  await sending.promise;
  f.advance(10 * 60_000);
  const delayed = delayStatusWrite(f.db,'failed_or_uncertain');
  const duplicate = f.sync.maintain();
  await delayed.ready;
  finish.resolve();
  await first;
  assert.equal(await f.status(),'accepted');
  delayed.release();
  await duplicate;
  assert.equal(await f.status(),'accepted');
  assert.equal((await f.store.kvGet(f.receiptKey)).status,'accepted');
  assert.deepEqual(f.messages,['owner@example.test']);
});

test('a disabled worker cannot replace a newer accepted receipt with skipped', async t => {
  const f = await fixture(t);
  f.env.BOOKING_EMAIL_PROVIDER = '';
  const delayed = delayStatusWrite(f.db,'skipped');
  const disabled = f.sync.maintain();
  await delayed.ready;
  f.env.BOOKING_EMAIL_PROVIDER = 'sendgrid';
  await f.sync.maintain();
  delayed.release();
  await disabled;
  assert.equal(await f.status(),'accepted');
  assert.deepEqual(f.messages,['owner@example.test']);
});

test('a failed claim retries and a lost appointment update recovers its accepted receipt after email is disabled', async t => {
  const f = await fixture(t);
  const query = f.db.query;
  let failClaim = true, failStatusWrite = true;
  f.db.query = async (sql, params) => {
    if (failClaim && sql.includes('insert into bob.kv') && params[0] === f.receiptKey) {
      failClaim = false;
      throw Error('claim storage unavailable');
    }
    if (failStatusWrite && sql.includes('update bob.appointments set data=jsonb_set') && params[1] === 'accepted') {
      failStatusWrite = false;
      throw Error('status storage unavailable');
    }
    return query(sql,params);
  };
  await f.sync.maintain();
  assert.equal(await f.status(),'pending');
  assert.deepEqual(f.messages,[]);
  await assert.rejects(f.sync.maintain(),/status storage unavailable/);
  assert.equal((await f.store.kvGet(f.receiptKey)).status,'accepted');
  assert.equal(await f.status(),'pending');
  f.env.BOOKING_EMAIL_PROVIDER = '';
  await f.sync.maintain();
  assert.equal(await f.status(),'accepted');
  assert.deepEqual(f.messages,['owner@example.test']);
});

test('an interrupted permanent claim becomes uncertain without another send', async t => {
  const f = await fixture(t);
  await f.store.kvSet(f.receiptKey,{status:'attempting',at:f.clock()});
  await f.sync.maintain();
  assert.equal(await f.status(),'pending');
  f.advance(10 * 60_000);
  await f.sync.maintain();
  assert.equal(await f.status(),'failed_or_uncertain');
  assert.deepEqual(f.messages,[]);
});

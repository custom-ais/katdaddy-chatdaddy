import { createHash, randomUUID } from 'node:crypto';
import { cancellationTopics, inspectCancellationSchedule, reviewableJobberCancellation } from './jobber-cancellations.mjs';
import { applyLifecycleEvent, handlesLifecycleTopic, matchLifecycleAppointments } from './jobber-lifecycle.mjs';
import { deliverEmailOnce } from './email-notification.mjs';
import { waitForRequestLock } from './request-lock.mjs';
import { currentMaintenanceDeadline, raceDeadline } from './maintenance.mjs';
const cancellationTopicSet = new Set(cancellationTopics);

const queuePrefix = 'jobber:event:';
const active = new Set(['confirmed', 'in_progress']);
const days = 86_400_000;

export function createCancellationSync({ store, jobber, sendgrid, env, clock = Date.now }) {
  async function enqueue(event) {
    const identity = [event.appId, event.accountId, event.topic, event.itemId, event.occurredAt];
    const key = queuePrefix + createHash('sha256').update(JSON.stringify(identity)).digest('hex');
    const value = { event, received: clock(), next: clock(), attempts: 0, state: 'pending' };
    await store.db.query('insert into bob.kv(key,value) values($1,$2::jsonb) on conflict do nothing', [key, JSON.stringify(value)]);
    return key;
  }

  async function ownerEmailDelivery() {
    const [master] = await store.db.query("select email from bob.auth_users where role='master' and status='active' limit 1");
    const c = await store.config();
    return { to: master?.email, enabled: Boolean(master?.email) && c.integrations?.email !== false,
      configured: ['sendgrid', 'gmail'].includes(String(env.BOOKING_EMAIL_PROVIDER || '').trim().toLowerCase()) && Boolean(sendgrid?.configured) };
  }

  async function notifyOwner(a) {
    const delivery = await ownerEmailDelivery();
    const date = new Intl.DateTimeFormat('en-US', {timeZone:'America/Phoenix', dateStyle:'medium', timeStyle:'short'}).format(new Date(a.scheduledAt));
    const result = await deliverEmailOnce({store, kind:'booking_cancelled', id:a.id, ...delivery, clock, provider: String(env.BOOKING_EMAIL_PROVIDER || '').trim().toLowerCase() === 'gmail' ? 'Gmail' : 'SendGrid',
      message:{subject:'ChatDaddy booking cancelled in Jobber',text:[
        `Jobber cancelled ChatDaddy booking ${a.id}.`, `Customer: ${a.customerName}`, `Service: ${a.package}`,
        `Original appointment: ${date} (Arizona time).`, 'You can see the cancellation and commission adjustment in the Billing tab.',
      ].join('\n')},
      sendEmail:({to,...message}) => sendgrid.sendEmail(to, { ...message, signal: currentMaintenanceDeadline()?.signal }),
    });
    let status = result.status;
    if (result.reason === 'claim_failed') {
      // The provider was never called by this worker. Let maintenance check the claim again.
      status = 'pending';
    } else if (status === 'skipped' || status === 'already_attempted') {
      // Email may have been disabled after SendGrid accepted a previous attempt.
      const receipt = result.prior || await store.kvGet(`email-notification:booking_cancelled:${a.id}`);
      if (receipt?.status === 'attempting') {
        // Give the sending worker time to save its result. An abandoned claim remains permanent.
        status = clock() - receipt.at < 5 * 60_000 ? 'pending' : 'failed_or_uncertain';
      } else {
        status = receipt?.status || (status === 'skipped' ? 'skipped' : 'pending');
      }
    }
    // A slower worker must not replace a known delivery outcome with an older observation.
    await store.db.query(`update bob.appointments set data=jsonb_set(data,'{cancellationEmailStatus}',to_jsonb($2::text))
      where id=$1 and data->>'cancellationSource'='jobber'
        and (data->>'cancellationEmailStatus' in ('pending','skipped') or $2='accepted'
          or (data->>'cancellationEmailStatus'='failed_or_uncertain' and $2='rejected'))`, [a.id,status]);
  }

  async function apply(a, evidence) {
    if (!evidence || !active.has(a.status)) return null;
    // The single conditional UPDATE owns the transition and its durable notice. Replayed
    // events, stale API reads and concurrent workers cannot deduct or notify a second time.
    const rows = await store.db.query(`update bob.appointments set status='cancelled',
      data=data || jsonb_build_object('status','cancelled','cancellationSource','jobber','cancelledAt',$2::text,
        'statusBeforeCancellation',status,'cancellationEmailStatus','pending','cancellationReason',$3::text,
        'revision',coalesce((data->>'revision')::int,0)+1)
      where id=$1 and status in ('confirmed','in_progress') and data->>'source'='ai_bot'
        and jobber_job_id is not distinct from $4 and jobber_visit_id is not distinct from $5
        and (data->'jobber'->>'accountId') is not distinct from $6
        and coalesce((data->>'revision')::int,0)=$7 returning data`,
      [a.id, evidence.occurredAt, evidence.reason, a.jobber?.jobId ?? null, a.jobber?.visitId ?? null, a.jobber?.accountId ?? null,a.revision ?? 0]);
    if (rows.length) await notifyOwner(rows[0].data);
    else if (active.has((await store.appointment(a.id))?.status)) throw new Error('Appointment changed during cancellation check.');
    return rows[0]?.data ?? null;
  }

  async function confirmReviewed({appointmentId,revision,verified}, actorId) {
    if (verified !== true || typeof appointmentId !== 'string' || !Number.isInteger(revision)) {
      throw Object.assign(new Error('Verify the cancellation in Jobber and refresh the appointment.'), {status:400});
    }
    const key = 'jobber:cancel-review:' + appointmentId;
    const lock = await waitForRequestLock(store, key);
    try {
      const a = await store.appointment(appointmentId);
      if (!a) throw Object.assign(new Error('Appointment not found.'),{status:404});
      const marker = await store.kvGet(key);
      if (a.revision !== revision || !await reviewableJobberCancellation(jobber, a, marker)) {
        throw Object.assign(new Error('The linked booking no longer matches the cancellation under review. Refresh and check Jobber.'),{status:409});
      }
      const occurredAt = marker?.reason === 'deleted' ? marker.occurredAt : new Date(clock()).toISOString();
      const updated = await apply(a,{occurredAt,reason:`Cancellation verified in Jobber by Master Admin ${actorId}`});
      if (!updated) throw Object.assign(new Error('The appointment changed. Please refresh.'),{status:409});
      await store.kvDel(key);
      return {ok:true};
    } finally { await lock.release(); }
  }

  async function processEvent(key) {
    const owner = randomUUID();
    if (!await store.acquireLease(key,owner,75)) return;
    try {
      const work = await store.kvGet(key);
      if (work?.state !== 'pending' || work.next > clock()) return;
      try {
        const {event} = work;
        currentMaintenanceDeadline()?.throwIfExpired();
        let matched = 0;
        if (handlesLifecycleTopic(event.topic)) {
          const lifecycle = await matchLifecycleAppointments({ store, jobber, event });
          matched += lifecycle.length;
          for (const appointment of lifecycle) {
            await applyLifecycleEvent({ store, jobber, sendgrid, env, clock, appointment, event });
          }
        }
        if (cancellationTopicSet.has(event.topic)) {
          const byVisit = event.topic.startsWith('VISIT_');
          const candidates = await store.db.query(`select data from bob.appointments where ${byVisit ? 'jobber_visit_id' : 'jobber_job_id'}=$1
            and data->>'source'='ai_bot' and status in ('confirmed','in_progress')`,[event.itemId]);
          matched += candidates.length;
          for (const {data: a} of candidates) await inspectSchedule(a, event);
        }
        // Give a just-created Jobber record time to acquire its local IDs.
        if (!matched && !work.attempts && clock() - work.received < 60_000) {
          await store.kvSet(key,{...work,attempts:1,next:clock()+60_000});
        } else await store.kvSet(key,{state:'done'}, 30 * 86400);
      } catch (error) {
        const attempts = work.attempts + 1;
        const delay = error?.code === 'MAINTENANCE_DEADLINE' || currentMaintenanceDeadline()?.expired()
          ? 0
          : Math.min(days, 60_000 * 2 ** Math.min(attempts, 10));
        await store.kvSet(key,{...work,attempts,next:clock()+delay});
        throw new Error('Jobber cancellation sync will retry.');
      }
    } finally { await store.releaseLease(key,owner); }
  }

  async function inspectSchedule(appointment, event) {
    const key = 'jobber:cancel-review:' + appointment.id;
    // A stale poll cannot clear a newer signed event's review while both inspect Jobber.
    const lock = await waitForRequestLock(store, key);
    try {
      const prior = await store.kvGet(key);
      const observed = await inspectCancellationSchedule(jobber, appointment, event, prior);
      if (!observed) return;
      const updated = await apply(appointment, observed.decision);
      if (updated || (prior && observed.review === null)) await store.kvDel(key);
      else if (observed.review) await store.kvSet(key, observed.review);
    } finally { await lock.release(); }
  }

  async function checkSubscriptions({ signal } = {}) {
    if (env.VERCEL !== '1' || env.VERCEL_ENV !== 'production') return;
    const checkedAt = new Date(clock()).toISOString();
    let result;
    try {
      currentMaintenanceDeadline()?.throwIfExpired();
      result = await raceDeadline(jobber.ensureCancellationSubscriptions(env.PUBLIC_ORIGIN || 'https://katdaddy-bookingbot.vercel.app'), currentMaintenanceDeadline());
    } catch (error) {
      if (error?.code === 'MAINTENANCE_DEADLINE' || signal?.aborted || currentMaintenanceDeadline()?.expired()) {
        return { state: 'skipped', partial: true };
      }
      await store.kvSet('jobber:cancellation-subscription-status', { state: 'needs_attention', checkedAt });
      throw new Error('Jobber cancellation subscription check failed.');
    }
    if (result.status === 'busy') return { state: 'busy' };
    const state = ['ready', 'developer_center'].includes(result.status) ? result.status : 'needs_attention';
    await store.kvSet('jobber:cancellation-subscription-status', { state, checkedAt });
    return { state };
  }

  async function maintain({ deadline = Date.now() + 35_000, signal } = {}) {
    const expired = () => clock() >= deadline || Boolean(signal?.aborted) || Boolean(currentMaintenanceDeadline()?.expired());
    const counts = { queued: 0, emails: 0, recovered: 0 };
    let partial = false;
    const queueCursor = await store.kvGet('jobber:maintain:queue-cursor') || '';
    const queued = await store.db.query(`select key from bob.kv where key like 'jobber:event:%' and value->>'state'='pending'
      and (value->>'next')::bigint <= $1 and key > $2 order by key limit 40`,[clock(), queueCursor]);
    for (const {key} of queued) {
      if (expired()) { partial = true; break; }
      try {
        await processEvent(key);
        counts.queued++;
        await store.kvSet('jobber:maintain:queue-cursor', key);
      } catch {
        // each failed event has a durable next attempt; keep the cursor on the unfinished item
        if (expired()) { partial = true; break; }
      }
      if (expired()) { partial = true; break; }
    }
    if (!partial && !queued.length) await store.kvDel('jobber:maintain:queue-cursor');
    else if (!partial && queued.length < 40) await store.kvDel('jobber:maintain:queue-cursor');
    if (expired()) return { ownerEmailReady: false, partial: true, counts };

    const emailCursor = await store.kvGet('jobber:maintain:email-cursor') || '';
    const waiting = await store.db.query(`select data from bob.appointments where data->>'cancellationSource'='jobber'
      and data->>'cancellationEmailStatus' in ('pending','skipped') and id > $1
      order by id limit 30`, [emailCursor]);
    for (const {data} of waiting) {
      if (expired()) { partial = true; break; }
      try { await notifyOwner(data); }
      catch (error) {
        if (error?.code !== 'MAINTENANCE_DEADLINE' && !expired()) throw error;
        partial = true;
        break;
      }
      counts.emails++;
      if (expired()) { partial = true; break; }
      await store.kvSet('jobber:maintain:email-cursor', data.id);
    }
    if (!partial && waiting.length < 30) await store.kvDel('jobber:maintain:email-cursor');
    if (expired()) return { ownerEmailReady: false, partial: true, counts };

    // Rotate across linked active appointments, even when activity on new bookings is high.
    // A missing calendar entry is never sufficient evidence to cancel a booking.
    const cursor = await store.kvGet('jobber:cancel-recovery-cursor') || '';
    const candidates = await store.db.query(`select data from bob.appointments where status in ('confirmed','in_progress')
      and data->>'source'='ai_bot' and jobber_job_id is not null order by (id <= $1), id limit 20`, [cursor]);
    for (const {data:a} of candidates) {
      if (expired()) { partial = true; break; }
      try { await inspectSchedule(a); }
      catch { /* An unverified booking stays on the schedule and is checked on the next pass. */ }
      counts.recovered++;
      if (expired()) { partial = true; break; }
      await store.kvSet('jobber:cancel-recovery-cursor',a.id);
    }
    if (expired()) return { ownerEmailReady: false, partial: true, counts };
    const delivery = await ownerEmailDelivery();
    return { ownerEmailReady: delivery.enabled && delivery.configured, partial, counts };
  }
  return { enqueue, processEvent, maintain, confirmReviewed, checkSubscriptions };
}

// BOB's persistent store on Postgres. Same responsibilities as the original SQLite
// store (settings, sessions, holds, appointments, requests, outbox, audit) plus a
// small key/value table for caches, locks, rate limits and integration tokens.

import { randomUUID } from "node:crypto";
import { DEFAULT_CONFIG, INITIAL_FAQS, INITIAL_TECHNICIANS, withConfigDefaults } from "../shared/domain.mjs";
import { refreshFaqs } from "../shared/faqs.mjs";
import { safeDetails } from "./activity.mjs";
import { apiCostLedger } from "./api-costs.mjs";
import { applyStoredBookingNumber, assignBookingNumber, backfillBookingNumbers, bookingNumberColumnsReady } from "./booking-number.mjs";
import { ensureTenants, mirrorTenantSetting } from "./tenants.mjs";

const num = (v) => (v == null ? null : Number(v));
const json = (v) => JSON.stringify(v ?? null);

export function createStore(db, { clock = Date.now } = {}) {
  const q = (text, params) => db.query(text, params);
  let ready = null;
  let bookingNumbersReady = null;
  const bookingNumbers = async () => {
    bookingNumbersReady ??= bookingNumberColumnsReady(db);
    return bookingNumbersReady;
  };
  const assignBookingNumberSafely = async (appt, status) => {
    if (!(await bookingNumbers())) return;
    try {
      await assignBookingNumber(store, appt, { status });
    } catch (error) {
      const message = String(error?.message || error).replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "[address]").replace(/[A-Za-z0-9_.-]{32,}/g, "[hidden]").slice(0, 240);
      console.warn("booking_number.assign_failed", { appointmentId: appt?.id || null, error: message });
      try { await store.log("booking_number.assign_failed", { appointmentId: appt?.id || null, error: message }, { level: "warning" }); } catch {}
    }
  };

  const store = {
    db,
    clock,
    ...apiCostLedger(db, clock),

    /** Seed default settings once per cold start. */
    async init() {
      ready ??= (async () => {
        for (const [key, value] of [
          ["config", DEFAULT_CONFIG],
          ["faqs", INITIAL_FAQS],
          ["technicians", INITIAL_TECHNICIANS],
        ]) {
          await q("insert into bob.settings(key,value) values($1,$2::jsonb) on conflict (key) do nothing", [key, json(value)]);
        }
        await backfillBookingNumbers(store);
        await ensureTenants(store);
      })().catch((error) => {
        ready = undefined; // a failed start must not stick for the life of the server
        throw error;
      });
      return ready;
    },

    // ---- settings ------------------------------------------------------------
    async get(key, fallback = null) {
      const rows = await q("select value from bob.settings where key=$1", [key]);
      if (!rows.length) return fallback;
      return key === "faqs" ? refreshFaqs(rows[0].value) : rows[0].value; // saved default answers get the current wording
    },
    async set(key, value) {
      await q(
        "insert into bob.settings(key,value) values($1,$2::jsonb) on conflict (key) do update set value=excluded.value",
        [key, json(value)],
      );
      try { await mirrorTenantSetting(db, key, value, clock); } catch { /* schema may not be applied yet */ }
    },
    async config() {
      return withConfigDefaults(await store.get("config"));
    },
    async technicians() {
      return ((await store.get("technicians")) || []).map((t) => ({ jobberUserId: "", workWeek: null, timeOff: [], ...t }));
    },

    // ---- sessions ------------------------------------------------------------
    async createSession(token, data) {
      const now = clock();
      await q("insert into bob.sessions(token,data,created,expires) values($1,$2::jsonb,$3,$4)", [token, json(data), now, now + 86_400_000]);
    },
    async loadSession(token) {
      const rows = await q("select data from bob.sessions where token=$1 and expires>$2", [token, clock()]);
      return rows.length ? rows[0].data : null;
    },
    async saveSession(token, data) {
      await q("update bob.sessions set data=$1::jsonb, expires=$2 where token=$3", [json(data), clock() + 86_400_000, token]);
    },
    async countSessions() {
      return num((await q("select count(*)::int as n from bob.sessions"))[0].n);
    },

    // ---- admin sessions ------------------------------------------------------
    async addAdmin(token, expires) {
      await q("insert into bob.admins(token,expires) values($1,$2)", [token, expires]);
    },
    async isAdmin(token) {
      return (await q("select 1 from bob.admins where token=$1 and expires>$2", [token, clock()])).length > 0;
    },
    async removeAdmin(token) {
      await q("delete from bob.admins where token=$1", [token]);
    },
    async clearAdmins() {
      await q("delete from bob.admins");
    },

    // ---- holds ----------------------------------------------------------------
    async releaseHolds(session) {
      await q("delete from bob.holds where session=$1", [session]);
    },
    async insertHold(hold) {
      await q(
        "insert into bob.holds(id,session,tech,start_ms,end_ms,expires,quote,lat,lng,address,overflow) values($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11)",
        [hold.id, hold.session, hold.tech, hold.start, hold.end, hold.expires, json(hold.quote), hold.lat ?? null, hold.lng ?? null, hold.address ?? null, Boolean(hold.overflow)],
      );
    },
    async getHold(id, session) {
      const rows = await q("select * from bob.holds where id=$1 and session=$2 and expires>$3", [id, session, clock()]);
      return rows.length ? mapHold(rows[0]) : null;
    },
    /** Unexpired holds that overlap a window, excluding one session's own hold. */
    async activeHolds(fromMs, toMs, excludeSession = "") {
      const rows = await q(
        "select * from bob.holds where expires>$1 and start_ms<$2 and end_ms>$3 and session<>$4",
        [clock(), toMs, fromMs, excludeSession || ""],
      );
      return rows.map(mapHold);
    },
    /** New add-ons on a held time: its quote, and the technician and end time that fit them. */
    async updateHold(id, { quote, tech, end }) {
      await q("update bob.holds set quote=$1::jsonb, tech=$2, end_ms=$3 where id=$4", [json(quote), tech, end, id]);
    },
    async extendHold(id, expires) {
      await q("update bob.holds set expires=$1 where id=$2", [expires, id]);
    },
    async holdById(id) {
      const rows = await q("select * from bob.holds where id=$1", [id]);
      return rows.length ? mapHold(rows[0]) : null;
    },
    async releaseHold(id) {
      await q("delete from bob.holds where id=$1", [id]);
    },
    async countActiveHolds() {
      return num((await q("select count(*)::int as n from bob.holds where expires>$1", [clock()]))[0].n);
    },

    // ---- appointments ------------------------------------------------------------
    async appointments() {
      if (!await bookingNumbers()) {
        return (await q("select data,status from bob.appointments order by start_ms desc")).map((r) => ({...r.data,status:r.status}));
      }
      return (await q("select data,status,booking_number,booking_cycle_start from bob.appointments order by start_ms desc")).map((r) => applyStoredBookingNumber({...r.data,status:r.status}, r));
    },
    async appointment(id) {
      if (!await bookingNumbers()) {
        const rows = await q("select data from bob.appointments where id=$1", [id]);
        return rows.length ? rows[0].data : null;
      }
      const rows = await q("select data,status,booking_number,booking_cycle_start from bob.appointments where id=$1", [id]);
      return rows.length ? applyStoredBookingNumber({...rows[0].data}, rows[0]) : null;
    },
    async appointmentByIdem(idem) {
      const rows = await q("select data, session, status from bob.appointments where idem=$1", [idem]);
      return rows.length ? rows[0] : null;
    },
    /** Non-cancelled appointments overlapping a window. */
    async activeAppointments(fromMs, toMs, ignoreId = null) {
      const rows = await q(
        "select id, tech, start_ms, end_ms, data, jobber_visit_id, status from bob.appointments where status not in ('cancelled','rescheduled','failed') and start_ms<$1 and end_ms>$2 and ($3::text is null or id<>$3)",
        [toMs, fromMs, ignoreId],
      );
      return rows.map((r) => ({
        id: r.id,
        tech: r.tech,
        start: num(r.start_ms),
        end: num(r.end_ms),
        jobberVisitId: r.jobber_visit_id,
        status: r.status,
        location: r.data?.location || null,
        address: r.data?.address ? `${r.data.address}, ${r.data.city}, AZ ${r.data.zip}` : "",
        overflow: Boolean(r.data?.overflow),
        jobber: r.data?.jobber || null,
      }));
    },
    /** Insert; returns false when the idempotency key already exists. */
    async insertAppointment(appt, { session = null, idem = randomUUID(), status = appt.status } = {}) {
      const rows = await q(
        `insert into bob.appointments(id,session,idem,tech,start_ms,end_ms,status,data,jobber_job_id,jobber_visit_id,created)
         values($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11) on conflict (idem) do nothing returning id`,
        [
          appt.id, session, idem, appt.technicianId, Date.parse(appt.scheduledAt),
          Date.parse(appt.scheduledAt) + appt.durationMins * 60_000, status, json(appt),
          appt.jobber?.jobId || null, appt.jobber?.visitId || null, clock(),
        ],
      );
      if (!rows.length) return false;
      await assignBookingNumberSafely(appt, status);
      return true;
    },
    async updateAppointment(appt, expectedRevision = appt.revision ?? 0) {
      if (await bookingNumbers()) {
        const current = await q("select data,status,booking_number,booking_cycle_start from bob.appointments where id=$1", [appt.id]);
        if (current.length && current[0].booking_number != null) applyStoredBookingNumber(appt, current[0]);
        else {
          delete appt.bookingNumber;
          delete appt.bookingWeekNumber;
          delete appt.bookingYearNumber;
          delete appt.bookingCycleStart;
        }
      }
      const start = Date.parse(appt.scheduledAt);
      const changed = await q(
        `update bob.appointments set tech=$1,start_ms=$2,end_ms=$3,status=$4,
         data=case when data->>'cancellationSource'='jobber' then $5::jsonb || jsonb_build_object('cancellationEmailStatus',data->'cancellationEmailStatus') else $5::jsonb end,
         jobber_job_id=$6,jobber_visit_id=$7 where id=$8 and coalesce((data->>'revision')::int,0)=$9 and
         (data->>'cancellationSource' is distinct from 'jobber' or ($4='cancelled' and ($5::jsonb)->>'cancellationSource'='jobber')) returning id`,
        [appt.technicianId, start, start + appt.durationMins * 60_000, appt.status, json(appt), appt.jobber?.jobId || null, appt.jobber?.visitId || null, appt.id, expectedRevision],
      );
      if (!changed.length) throw Object.assign(new Error('The appointment changed. Refresh to see its current status.'), {status:409});
      await assignBookingNumberSafely(appt, appt.status);
    },
    async deleteAppointment(id) {
      await q("delete from bob.appointments where id=$1", [id]);
    },

    /** Move a failed booking's idempotency key aside so the customer can try again. */
    async retireAppointment(appt, status = "failed") {
      const revision = appt.revision ?? 0;
      const rows = await q(`update bob.appointments set status=$1, data=$2::jsonb, idem=idem||':'||$3
        where id=$4 and coalesce((data->>'revision')::int,0)=$5 and status in ('confirming','action_needed') returning id`,
        [status, json({ ...appt, status, revision: revision + 1 }), String(clock()), appt.id, revision]);
      if (!rows.length) throw Object.assign(new Error('The appointment changed. Refresh before resolving it.'), {status:409});
    },

    // ---- approvals -------------------------------------------------------------------
    async insertApproval(a) {
      await q("insert into bob.approvals(id,session,status,data,created,expires) values($1,$2,$3,$4::jsonb,$5,$6)", [a.id, a.session, a.status, json(a), clock(), a.expiresAt]);
    },
    async approval(id) {
      const rows = await q("select data from bob.approvals where id=$1", [id]);
      return rows.length ? rows[0].data : null;
    },
    async updateApproval(a) {
      await q("update bob.approvals set status=$1, data=$2::jsonb, expires=$3 where id=$4", [a.status, json(a), a.expiresAt, a.id]);
    },
    async approvals(limit = 100) {
      return (await q("select data from bob.approvals order by created desc limit $1", [limit])).map((r) => r.data);
    },

    // ---- requests ------------------------------------------------------------------
    async requests() {
      return (await q("select data from bob.requests order by created desc")).map((r) => r.data);
    },
    async requestByIdem(idem) {
      const rows = await q("select data, session from bob.requests where idem=$1", [idem]);
      return rows.length ? rows[0] : null;
    },
    async insertRequest(request, session, idem) {
      await q("insert into bob.requests(id,session,idem,data,created) values($1,$2,$3,$4::jsonb,$5)", [request.id, session, idem, json(request), clock()]);
    },
    async updateRequest(request) {
      await q("update bob.requests set data=$1::jsonb where id=$2", [json(request), request.id]);
    },

    // ---- outbox + audit --------------------------------------------------------------
    async enqueue(kind, data, configured) {
      const id = randomUUID();
      await q("insert into bob.events(id,kind,created,data,status) values($1,$2,$3,$4::jsonb,$5)", [
        id, kind, clock(), json({ ...data, eventId: id }), configured ? "pending" : "not_configured",
      ]);
      return id;
    },
    async nextEvent() {
      const rows = await q(
        "select * from bob.events where status in ('pending','failed') and attempts<5 and next<=$1 order by created limit 1",
        [clock()],
      );
      return rows.length ? { ...rows[0], attempts: num(rows[0].attempts) } : null;
    },
    async markEvent(id, delivered, attempts) {
      if (delivered) await q("update bob.events set status='delivered', attempts=attempts+1 where id=$1", [id]);
      else await q("update bob.events set status='failed', attempts=attempts+1, next=$1 where id=$2", [clock() + 60_000 * 2 ** attempts, id]);
    },
    async recentEvents() {
      return (await q("select id,kind,created,status,attempts from bob.events where kind not like 'activity.%' order by created desc limit 100")).map((e) => ({
        ...e, created: num(e.created), attempts: num(e.attempts),
      }));
    },
    async audit(action, target) {
      await q("insert into bob.audit(id,created,action,target) values($1,$2,$3,$4)", [randomUUID(), clock(), action, String(target)]);
    },
    /** When each audit entry of one kind was recorded (e.g. every "jobber.connected"), oldest first. */
    async auditTimes(action) {
      return (await q("select created from bob.audit where action=$1 order by created", [action])).map((r) => num(r.created));
    },

    // Reuse the durable events store; recorded activity is never dispatched as a webhook.
    // `at` keeps records written together (one transcript batch) in the order they happened.
    async log(kind, details = {}, { sessionId = "", level = "info", requestId = "", at = null } = {}) {
      const id = randomUUID();
      await q("insert into bob.events(id,kind,created,data,status) values($1,$2,$3,$4::jsonb,'recorded')", [id, `activity.${kind}`, Number.isFinite(at) ? at : clock(), json({ sessionId, level, requestId, details: safeDetails(details) })]);
      return id;
    },
    async activity({ sessionId = "", level = "", cursor = "", limit = 100 } = {}) {
      const [before = "", beforeId = ""] = cursor.split(":");
      const ms = /^\d+$/.test(before) ? Number(before) : null;
      const size = Math.max(1, Math.min(100, Number(limit) || 100));
      const rows = await q(`select id,kind,created,data from bob.events where kind like 'activity.%'
        and ($1='' or data->>'sessionId'=$1) and ($2='' or data->>'level'=$2)
        and ($3::bigint is null or created<$3 or (created=$3 and id<$4))
        order by created desc,id desc limit $5`, [sessionId, level, ms, beforeId, size + 1]);
      const items = rows.slice(0, size).map((r) => ({ id: r.id, kind: r.kind.slice(9), created: num(r.created), ...r.data }));
      const last = items.at(-1);
      return { items, nextCursor: rows.length > size && last ? `${last.created}:${last.id}` : null };
    },

    /**
     * The most recent conversations (by latest activity), each with every record oldest first, plus
     * the records about its booking or request that aren't filed under it (texts, emails, alerts).
     */
    async conversations({ cursor = "", limit = 20 } = {}) {
      const [before = "", beforeId = ""] = String(cursor).split(":");
      const ms = /^\d+$/.test(before) ? Number(before) : null;
      const size = Math.max(1, Math.min(50, Number(limit) || 20));
      const heads = await q(`select sid, max(created) as last from (
          select data->>'sessionId' as sid, created from bob.events where kind like 'activity.%' and coalesce(data->>'sessionId', '') <> ''
        ) e group by sid having ($1::bigint is null or max(created) < $1 or (max(created) = $1 and sid < $2))
        order by last desc, sid desc limit $3`, [ms, beforeId, size + 1]);
      const page = heads.slice(0, size);
      if (!page.length) return { conversations: [], nextCursor: null };
      const shape = (r) => ({ id: r.id, kind: r.kind.slice(9), created: num(r.created), ...r.data });
      const ids = page.map((h) => String(h.sid));
      const rows = (await q(`select id,kind,created,data from bob.events where kind like 'activity.%' and data->>'sessionId' in (${ids.map((_, i) => `$${i + 1}`).join(",")}) order by created asc, id asc limit 5000`, ids)).map(shape);
      // Texts, emails and alerts about a conversation's booking or request are filed by its ID.
      const refs = [...new Set(rows.flatMap((r) => [r.details?.appointmentId, r.details?.approvalId, r.details?.requestId]).filter((v) => typeof v === "string" && v))].slice(0, 200);
      const related = refs.length ? (await q(`select id,kind,created,data from bob.events where kind like 'activity.%' and coalesce(data->>'sessionId', '') = ''
          and (data->'details'->>'appointmentId' in (${refs.map((_, i) => `$${i + 1}`).join(",")}) or data->'details'->>'approvalId' in (${refs.map((_, i) => `$${i + 1}`).join(",")}) or data->'details'->>'recordId' in (${refs.map((_, i) => `$${i + 1}`).join(",")}))
          order by created asc, id asc limit 2000`, refs)).map(shape) : [];
      const conversations = page.map((h) => {
        const mine = rows.filter((r) => r.sessionId === h.sid);
        const keys = new Set(mine.flatMap((r) => [r.details?.appointmentId, r.details?.approvalId, r.details?.requestId]).filter(Boolean));
        const extra = related.filter((r) => [r.details?.appointmentId, r.details?.approvalId, r.details?.recordId].some((k) => k && keys.has(k)));
        const items = [...mine, ...extra].sort((a, b) => a.created - b.created || (a.id < b.id ? -1 : 1));
        return { sessionId: h.sid, last: num(h.last), items };
      });
      const tail = page.at(-1);
      return { conversations, nextCursor: heads.length > size ? `${num(tail.last)}:${tail.sid}` : null };
    },

    // ---- key/value: cache, locks, rate limits ---------------------------------------
    async kvGet(key) {
      const rows = await q("select value from bob.kv where key=$1 and (expires is null or expires>$2)", [key, clock()]);
      return rows.length ? rows[0].value : null;
    },
    async kvSet(key, value, ttlSeconds) {
      const expires = ttlSeconds ? clock() + ttlSeconds * 1000 : null;
      await q(
        "insert into bob.kv(key,value,expires) values($1,$2::jsonb,$3) on conflict (key) do update set value=excluded.value, expires=excluded.expires",
        [key, json(value), expires],
      );
    },
    /** Several keys in one round trip: Map key -> value (missing or expired keys are absent). */
    async kvGetMany(keys) {
      const unique = [...new Set(keys)];
      if (!unique.length) return new Map();
      const rows = await q("select key, value from bob.kv where key in (select jsonb_array_elements_text($1::jsonb)) and (expires is null or expires>$2)", [json(unique), clock()]);
      return new Map(rows.map((r) => [r.key, r.value]));
    },
    /** Several [key, value] entries with one expiry, in one round trip. A repeated key keeps its last value. */
    async kvSetMany(entries, ttlSeconds) {
      const latest = new Map(entries);
      if (!latest.size) return;
      const expires = ttlSeconds ? clock() + ttlSeconds * 1000 : null;
      await q(
        `insert into bob.kv(key,value,expires) select e->>'k', e->'v', $2::bigint from jsonb_array_elements($1::jsonb) e
         on conflict (key) do update set value=excluded.value, expires=excluded.expires`,
        [json([...latest].map(([k, v]) => ({ k, v: v ?? null }))), expires],
      );
    },
    async consumeKv(key) {
      const rows = await q('delete from bob.kv where key=$1 and (expires is null or expires>$2) returning value', [key, clock()]);
      return rows[0]?.value || null;
    },
    async kvDel(key) {
      await q("delete from bob.kv where key=$1", [key]);
    },
    /** Take a named lock for ttlSeconds. Returns true if acquired. */
    async lock(key, ttlSeconds) {
      const now = clock();
      const rows = await q(
        `insert into bob.kv(key,value,expires) values($1,'1'::jsonb,$2)
         on conflict (key) do update set value=excluded.value, expires=excluded.expires
         where bob.kv.expires is not null and bob.kv.expires<=$3
         returning key`,
        [`lock:${key}`, now + ttlSeconds * 1000, now],
      );
      return rows.length > 0;
    },
    async unlock(key) {
      await q("delete from bob.kv where key=$1", [`lock:${key}`]);
    },
    async acquireLease(key, owner, ttlSeconds) {
      const now = clock();
      const rows = await q(
        `insert into bob.kv(key,value,expires) values($1,$2::jsonb,$3)
         on conflict (key) do update set value=excluded.value, expires=excluded.expires
         where bob.kv.expires is not null and bob.kv.expires<=$4
         returning key`,
        [`lock:${key}`, json({ owner }), now + ttlSeconds * 1000, now],
      );
      return rows.length > 0;
    },
    async releaseLease(key, owner) {
      await q("delete from bob.kv where key=$1 and value->>'owner'=$2", [`lock:${key}`, owner]);
    },
    /** Fixed-window counter. Returns true while under the limit. */
    async rateHit(key, limit, periodMs) {
      const now = clock();
      const bucket = `rate:${key}:${Math.floor(now / periodMs)}`;
      const rows = await q(
        `insert into bob.kv(key,value,expires) values($1,'1'::jsonb,$2)
         on conflict (key) do update set value=to_jsonb((bob.kv.value)::text::int + 1)
         returning value`,
        [bucket, now + periodMs],
      );
      return Number(rows[0].value) <= limit;
    },

    async cleanup() {
      const now = clock();
      await q("delete from bob.holds where expires<=$1", [now]);
      await q("delete from bob.sessions where expires<=$1", [now]);
      await q("delete from bob.admins where expires<=$1", [now]);
      await q("delete from bob.kv where expires is not null and expires<=$1", [now]);
    },
  };
  return store;
}

function mapHold(r) {
  return {
    id: r.id,
    session: r.session,
    tech: r.tech,
    start: Number(r.start_ms),
    end: Number(r.end_ms),
    expires: Number(r.expires),
    quote: r.quote,
    location: r.lat != null && r.lng != null ? { lat: Number(r.lat), lng: Number(r.lng) } : null,
    address: r.address || "",
    overflow: Boolean(r.overflow),
  };
}

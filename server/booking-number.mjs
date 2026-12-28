// Immutable ChatDaddy booking numbers. The report subject uses the billing-cycle
// position ("ChatDaddy booking #N in Dec 15 – Jan 14"), so booking_number is
// assigned per Arizona billing cycle and never reused after a cancel, tester
// flag, or exclusion. Week and year positions are stored with it so those
// email figures stay equally stable.

import { phoenixDate } from "../shared/domain.mjs";
import { billingPeriod } from "./billing-statement.mjs";

const TZ = "America/Phoenix";
const DEFAULT_CYCLE_START_DAY = 15;
const NUMBERED_STATUSES = new Set(["confirmed", "in_progress", "completed", "cancelled"]);

export const BOOKING_NUMBER_SCHEMA_SQL = [
  "alter table bob.appointments add column if not exists booking_number integer",
  "alter table bob.appointments add column if not exists booking_cycle_start text",
  `create unique index if not exists appointments_cycle_booking_number
     on bob.appointments (booking_cycle_start, booking_number)
     where booking_number is not null`,
  `create table if not exists bob.booking_counters (
     scope text primary key,
     last_number integer not null
   )`,
  `create or replace function bob.protect_appointment_booking_number()
   returns trigger
   language plpgsql
   as $fn$
   begin
     if old.booking_number is not null then
       new.booking_number := old.booking_number;
       new.booking_cycle_start := old.booking_cycle_start;
       if old.data ? 'bookingNumber' then
         new.data := jsonb_set(coalesce(new.data, '{}'::jsonb), '{bookingNumber}', old.data->'bookingNumber', true);
       end if;
       if old.data ? 'bookingWeekNumber' then
         new.data := jsonb_set(new.data, '{bookingWeekNumber}', old.data->'bookingWeekNumber', true);
       end if;
       if old.data ? 'bookingYearNumber' then
         new.data := jsonb_set(new.data, '{bookingYearNumber}', old.data->'bookingYearNumber', true);
       end if;
       if old.data ? 'bookingCycleStart' then
         new.data := jsonb_set(new.data, '{bookingCycleStart}', old.data->'bookingCycleStart', true);
       end if;
     end if;
     return new;
   end
   $fn$`,
  "drop trigger if exists appointments_protect_booking_number on bob.appointments",
  `create trigger appointments_protect_booking_number
     before update on bob.appointments
     for each row execute function bob.protect_appointment_booking_number()`,
];

const cycleStartDayOf = (value) => Number.isInteger(value) && value >= 1 && value <= 28 ? value : DEFAULT_CYCLE_START_DAY;
const positiveInt = (value) => Number.isSafeInteger(value) && value > 0 ? value : null;

export function arizonaPeriods(createdAt, cycleStartDay = DEFAULT_CYCLE_START_DAY) {
  const ms = typeof createdAt === "number" ? createdAt : Date.parse(createdAt);
  const [y, m, d] = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(ms).split("-").map(Number);
  const day = new Date(Date.UTC(y, m - 1, d));
  const monday = new Date(day.getTime() - ((day.getUTCDay() + 6) % 7) * 86_400_000);
  return {
    week: monday.toISOString().slice(0, 10),
    cycle: billingPeriod(ms, cycleStartDayOf(cycleStartDay)),
    year: String(y),
    date: phoenixDate(new Date(ms)),
  };
}

export function shouldAssignBookingNumber(appt, status = appt?.status) {
  return appt?.source === "ai_bot" && NUMBERED_STATUSES.has(status);
}

export function applyStoredBookingNumber(appt, row = {}) {
  if (!appt) return appt;
  const number = positiveInt(row.booking_number) ?? positiveInt(appt.bookingNumber) ?? positiveInt(row.data?.bookingNumber);
  if (!number) return appt;
  appt.bookingNumber = number;
  const cycle = row.booking_cycle_start || appt.bookingCycleStart || row.data?.bookingCycleStart || null;
  if (cycle) appt.bookingCycleStart = cycle;
  const week = positiveInt(appt.bookingWeekNumber) ?? positiveInt(row.data?.bookingWeekNumber);
  const year = positiveInt(appt.bookingYearNumber) ?? positiveInt(row.data?.bookingYearNumber);
  if (week) appt.bookingWeekNumber = week;
  if (year) appt.bookingYearNumber = year;
  return appt;
}

async function cycleStartDay(store) {
  const day = (await store.kvGet("billing:cycle"))?.cycleStartDay;
  return cycleStartDayOf(day);
}

async function nextCounter(db, scope) {
  const rows = await db.query(
    `insert into bob.booking_counters(scope, last_number) values($1, 1)
     on conflict (scope) do update set last_number = bob.booking_counters.last_number + 1
     returning last_number`,
    [scope],
  );
  return Number(rows[0].last_number);
}

async function raiseCounter(db, scope, value) {
  if (!positiveInt(value)) return;
  await db.query(
    `insert into bob.booking_counters(scope, last_number) values($1, $2)
     on conflict (scope) do update set last_number = greatest(bob.booking_counters.last_number, excluded.last_number)`,
    [scope, value],
  );
}

function numberedPayload(appt, assigned) {
  return {
    ...appt,
    bookingNumber: assigned.bookingNumber,
    bookingWeekNumber: assigned.bookingWeekNumber,
    bookingYearNumber: assigned.bookingYearNumber,
    bookingCycleStart: assigned.bookingCycleStart,
  };
}

export async function assignBookingNumber(store, appt, { status = appt?.status } = {}) {
  if (!appt?.id || positiveInt(appt.bookingNumber) || !shouldAssignBookingNumber(appt, status)) return appt;
  const existing = await store.db.query(
    "select booking_number, booking_cycle_start, data, status, created from bob.appointments where id=$1",
    [appt.id],
  );
  if (!existing.length) return appt;
  if (positiveInt(existing[0].booking_number)) return applyStoredBookingNumber(appt, existing[0]);
  if (!shouldAssignBookingNumber({ ...appt, source: appt.source || existing[0].data?.source }, status || existing[0].status)) return appt;

  const createdAt = appt.createdAt || existing[0].data?.createdAt || Number(existing[0].created) || store.clock();
  const periods = arizonaPeriods(createdAt, await cycleStartDay(store));
  for (let attempt = 0; attempt < 5; attempt++) {
    const assigned = {
      bookingNumber: await nextCounter(store.db, `cycle:${periods.cycle}`),
      bookingWeekNumber: await nextCounter(store.db, `week:${periods.week}`),
      bookingYearNumber: await nextCounter(store.db, `year:${periods.year}`),
      bookingCycleStart: periods.cycle,
    };
    const data = numberedPayload({ ...(existing[0].data || {}), ...appt }, assigned);
    try {
      const updated = await store.db.query(
        `update bob.appointments
         set booking_number=$2, booking_cycle_start=$3, data=$4::jsonb
         where id=$1 and booking_number is null
         returning booking_number, booking_cycle_start, data`,
        [appt.id, assigned.bookingNumber, assigned.bookingCycleStart, JSON.stringify(data)],
      );
      if (updated.length) return applyStoredBookingNumber(appt, updated[0]);
      const raced = await store.db.query(
        "select booking_number, booking_cycle_start, data from bob.appointments where id=$1",
        [appt.id],
      );
      if (positiveInt(raced[0]?.booking_number)) return applyStoredBookingNumber(appt, raced[0]);
    } catch (error) {
      if (!/appointments_cycle_booking_number|duplicate|unique/i.test(String(error?.message || error))) throw error;
    }
  }
  throw new Error("Could not assign a unique booking number.");
}

export async function bookingNumberColumnsReady(db) {
  try {
    await db.query("select booking_number, booking_cycle_start from bob.appointments limit 0");
    await db.query("select scope, last_number from bob.booking_counters limit 0");
    return true;
  } catch {
    return false;
  }
}

export async function backfillBookingNumbers(store) {
  if (!await bookingNumberColumnsReady(store.db)) return;
  const day = await cycleStartDay(store);
  const rows = await store.db.query(
    `select id, status, created, data, booking_number, booking_cycle_start
     from bob.appointments
     order by created asc, id asc`,
  );
  for (const row of rows) {
    const appt = { ...(row.data || {}), id: row.id, status: row.status };
    applyStoredBookingNumber(appt, row);
    if (positiveInt(row.booking_number)) {
      const periods = arizonaPeriods(appt.createdAt || Number(row.created), day);
      await raiseCounter(store.db, `cycle:${row.booking_cycle_start || periods.cycle}`, row.booking_number);
      await raiseCounter(store.db, `week:${periods.week}`, appt.bookingWeekNumber);
      await raiseCounter(store.db, `year:${periods.year}`, appt.bookingYearNumber);
    }
  }
  const pending = rows
    .filter((row) => !positiveInt(row.booking_number) && shouldAssignBookingNumber({ ...(row.data || {}), source: row.data?.source }, row.status))
    .sort((a, b) => Number(a.created) - Number(b.created) || String(a.id).localeCompare(String(b.id)));
  for (const row of pending) {
    const appt = { ...(row.data || {}), id: row.id, status: row.status, createdAt: row.data?.createdAt || new Date(Number(row.created)).toISOString() };
    await assignBookingNumber(store, appt, { status: row.status });
  }
}

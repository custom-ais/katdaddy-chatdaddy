// Immutable booking_number assignment, race-safe counters, and idempotent backfill.

import test from "node:test";
import assert from "node:assert/strict";
import { createPgliteDb } from "../server/db.mjs";
import { createStore } from "../server/store.mjs";
import { backfillBookingNumbers } from "../server/booking-number.mjs";
import { bookingTotals } from "../server/booking-report.mjs";
import { restDb } from "./helpers.mjs";

const appointment = (id, createdAt, extra = {}) => ({
  id, createdAt, source: "ai_bot", status: "confirmed", customerName: "Synthetic " + id,
  price: 179, package: "Cleaning", technicianId: "tech-ryan",
  scheduledAt: "2026-09-23T16:00:00Z", durationMins: 60, revision: 1, ...extra,
});

async function fixture(t, { rest = false, init = true } = {}) {
  const pg = await createPgliteDb();
  t.after(() => pg.close());
  const db = rest ? await restDb(pg) : pg;
  let now = Date.parse("2026-09-21T20:00:00Z");
  const store = createStore(db, { clock: () => now });
  if (init) await store.init();
  return { pg, db, store, advance: (ms) => { now += ms; }, now: () => now };
}

test("confirmed ChatDaddy bookings get sequential billing-cycle numbers that updates cannot change", async (t) => {
  const { store } = await fixture(t);
  await store.insertAppointment(appointment("A", "2026-09-21T20:00:00Z"));
  await store.insertAppointment(appointment("B", "2026-09-21T20:05:00Z"));
  await store.insertAppointment(appointment("office", "2026-09-21T20:06:00Z", { source: "phone_dispatch" }));
  await store.insertAppointment(appointment("pending", "2026-09-21T20:07:00Z", { status: "confirming" }), { status: "confirming" });
  assert.equal((await store.appointment("A")).bookingNumber, 1);
  assert.equal((await store.appointment("B")).bookingNumber, 2);
  assert.equal((await store.appointment("office")).bookingNumber, undefined);
  assert.equal((await store.appointment("pending")).bookingNumber, undefined);

  const pending = await store.appointment("pending");
  pending.status = "confirmed";
  pending.revision = 2;
  await store.updateAppointment(pending, 1);
  assert.equal((await store.appointment("pending")).bookingNumber, 3);

  const first = await store.appointment("A");
  first.bookingNumber = 99;
  first.status = "cancelled";
  first.scheduledAt = "2026-09-24T16:00:00Z";
  first.revision = 2;
  await store.updateAppointment(first, 1);
  const kept = await store.appointment("A");
  assert.equal(kept.bookingNumber, 1);
  assert.equal(kept.status, "cancelled");
  assert.equal((await store.appointment("B")).bookingNumber, 2);
});

test("concurrent confirmed bookings never share a booking number", async (t) => {
  const { store } = await fixture(t);
  await Promise.all(["C1", "C2", "C3", "C4"].map((id, i) =>
    store.insertAppointment(appointment(id, `2026-09-21T20:0${i}:00Z`))));
  const numbers = (await Promise.all(["C1", "C2", "C3", "C4"].map((id) => store.appointment(id)))).map((a) => a.bookingNumber).sort((a, b) => a - b);
  assert.deepEqual(numbers, [1, 2, 3, 4]);
});

test("backfill numbers unnumbered historical rows in created_at, id order", async (t) => {
  const { pg, store } = await fixture(t, { init: false });
  const insert = (id, created, createdAt) => pg.query(
    `insert into bob.appointments(id,tech,start_ms,end_ms,status,data,created)
     values($1,'tech-ryan',1,2,'confirmed',$2::jsonb,$3)`,
    [id, JSON.stringify({ id, source: "ai_bot", status: "confirmed", createdAt, price: 179 }), created],
  );
  await insert("B", 200, "2026-09-21T20:05:00Z");
  await insert("A", 100, "2026-09-21T20:00:00Z");
  await insert("C", 200, "2026-09-21T20:05:00Z");
  await store.init();
  assert.equal((await store.appointment("A")).bookingNumber, 1);
  assert.equal((await store.appointment("B")).bookingNumber, 2);
  assert.equal((await store.appointment("C")).bookingNumber, 3);
});

test("backfill numbers existing rows chronologically and stays identical on a second run", async (t) => {
  const { pg, store } = await fixture(t, { init: false });
  const insert = (id, created, source, status, createdAt) => pg.query(
    `insert into bob.appointments(id,tech,start_ms,end_ms,status,data,created)
     values($1,'tech-ryan',1,2,$2,$3::jsonb,$4)`,
    [id, status, JSON.stringify({ id, source, status, createdAt, price: 179 }), created],
  );
  await insert("late", 300, "ai_bot", "confirmed", "2026-09-21T20:10:00Z");
  await insert("early", 100, "ai_bot", "cancelled", "2026-09-21T20:00:00Z");
  await insert("mid", 200, "ai_bot", "confirmed", "2026-09-21T20:05:00Z");
  await insert("office", 150, "phone_dispatch", "confirmed", "2026-09-21T20:02:00Z");
  await insert("failed", 175, "ai_bot", "failed", "2026-09-21T20:03:00Z");
  await pg.query("update bob.appointments set booking_number=8, booking_cycle_start='2026-09-15', data=data||'{\"bookingNumber\":8,\"bookingCycleStart\":\"2026-09-15\"}'::jsonb where id='mid'");

  await store.init();
  const first = Object.fromEntries((await store.appointments()).map((a) => [a.id, a.bookingNumber ?? null]));
  assert.equal(first.mid, 8, "backfill never overwrites a row that already has a booking_number");
  assert.equal(first.early, 9);
  assert.equal(first.late, 10);
  assert.equal(first.office, null);
  assert.equal(first.failed, null);

  await backfillBookingNumbers(store);
  const second = Object.fromEntries((await store.appointments()).map((a) => [a.id, a.bookingNumber ?? null]));
  assert.deepEqual(second, first);
});

test("booking report uses the persisted cycle number after earlier rows are cancelled, excluded, or marked testers", () => {
  const list = [
    appointment("A", "2026-09-21T20:00:00Z", { bookingNumber: 1, bookingWeekNumber: 1, bookingYearNumber: 1, status: "cancelled" }),
    appointment("B", "2026-09-21T20:05:00Z", { bookingNumber: 2, bookingWeekNumber: 2, bookingYearNumber: 2 }),
    appointment("C", "2026-09-21T20:10:00Z", { bookingNumber: 3, bookingWeekNumber: 3, bookingYearNumber: 3 }),
  ];
  const visible = list.filter((a) => a.id !== "A");
  const totals = bookingTotals(visible, list[2]);
  assert.equal(totals.month.number, 3);
  assert.equal(totals.week.number, 3);
  assert.equal(totals.year.number, 3);
  assert.equal(totals.monthActiveCount, 2);
  assert.equal(totals.month.revenueCents, 35800);
});

test("a booking_number assignment failure stays non-fatal and leaves the number empty", async (t) => {
  const { pg, store } = await fixture(t);
  await store.insertAppointment(appointment("pending", "2026-09-21T20:00:00Z", { status: "confirming" }), { status: "confirming" });
  await pg.query("drop table bob.booking_counters");
  const pending = await store.appointment("pending");
  pending.status = "confirmed";
  pending.revision = 2;
  await store.updateAppointment(pending, 1);
  const saved = await store.appointment("pending");
  assert.equal(saved.status, "confirmed");
  assert.equal(saved.bookingNumber, undefined);
});

test("booking numbers assign over the Supabase REST adapter", async (t) => {
  const { store } = await fixture(t, { rest: true });
  await store.insertAppointment(appointment("R1", "2026-09-21T20:00:00Z"));
  await store.insertAppointment(appointment("R2", "2026-09-21T20:05:00Z"));
  assert.equal((await store.appointment("R1")).bookingNumber, 1);
  assert.equal((await store.appointment("R2")).bookingNumber, 2);
});

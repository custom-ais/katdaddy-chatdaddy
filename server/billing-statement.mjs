import { phoenixDate } from "../shared/domain.mjs";
import { COMMISSION_CENTS, bookingCommissionCents, bookingValueCents, isBillableBooking } from "./booking-report.mjs";

const DATE = /^\d{4}-\d{2}-\d{2}$/;
function calendarDate(value) {
  const date = new Date(`${value}T00:00:00Z`);
  if (typeof value !== "string" || !DATE.test(value) || !Number.isFinite(+date) || date.toISOString().slice(0, 10) !== value) {
    throw new RangeError("Expected a valid billing date (YYYY-MM-DD).");
  }
  return value;
}

function occurrence(date, day, monthOffset) {
  if (!Number.isInteger(day) || day < 1 || day > 28) throw new RangeError("Choose a cycle start day from 1 through 28.");
  const [year, month] = date.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1 + monthOffset, day)).toISOString().slice(0, 10);
}

/** Inclusive Arizona start of the billing period containing the supplied instant or local date. */
export function billingPeriod(at = Date.now(), cycleStartDay = 15) {
  const date = typeof at === "string" && DATE.test(at) ? calendarDate(at) : phoenixDate(new Date(at));
  const thisMonth = occurrence(date, cycleStartDay, 0);
  return thisMonth <= date ? thisMonth : occurrence(date, cycleStartDay, -1);
}

/** First occurrence strictly after startDate, including a short transition after a day change. */
export function nextBillingBoundary(startDate, cycleStartDay = 15) {
  const date = calendarDate(startDate);
  const thisMonth = occurrence(date, cycleStartDay, 0);
  return thisMonth > date ? thisMonth : occurrence(date, cycleStartDay, 1);
}

const inPeriod = (date, statement) => date >= statement.startDate && date < statement.endDateExclusive;
const iso = (value) => {
  if (value == null || value === "") return null;
  const d = new Date(value);
  return Number.isFinite(+d) ? d.toISOString() : null;
};

/** Keep the effective time only when an edit changes how this appointment appears on an invoice. */
export function setBookingStatus(appointment, status, at) {
  const previous = appointment.status;
  if (status === previous) return;
  const changedAt = new Date(at).toISOString();
  if (appointment.source === "ai_bot" && (previous === "cancelled" || status === "cancelled" ||
      isBillableBooking(appointment) !== isBillableBooking({ ...appointment, status }))) {
    const history = appointment.billingStatusChanges ??= [];
    // A cancellation recorded before history was introduced still has a known effective date.
    if (previous === "cancelled" && !history.length && iso(appointment.cancelledAt)) {
      history.push({ at: iso(appointment.cancelledAt), from: appointment.statusBeforeCancellation || "confirmed", to: previous });
    }
    history.push({ at: changedAt, from: previous, to: status });
  }
  if (status === "cancelled") {
    appointment.cancelledAt = changedAt;
    appointment.statusBeforeCancellation = previous;
  } else if (previous === "cancelled") {
    delete appointment.cancelledAt;
    delete appointment.statusBeforeCancellation;
  }
  appointment.status = status;
}

function statusAtCutoff(appointment, cutoff) {
  const cancelledAt = iso(appointment.cancelledAt);
  // Jobber can report a cancellation after it happened. Its effective time takes precedence.
  if (appointment.status === "cancelled" && (!cancelledAt || cancelledAt <= cutoff)) {
    return { status: "cancelled", cancelledAt };
  }
  const history = appointment.billingStatusChanges || [];
  const later = history.find(change => change.at > cutoff);
  if (later) {
    const priorCancellation = later.from === "cancelled" && history.findLast(change => change.to === "cancelled" && change.at <= cutoff);
    return { status: later.from, cancelledAt: priorCancellation?.at || null };
  }
  const status = appointment.status === "cancelled" ? appointment.statusBeforeCancellation || "confirmed" : appointment.status;
  return { status, cancelledAt: null };
}

export function buildBillingStatement({
  period, cycleStartDay = 15, endDateExclusive = nextBillingBoundary(period, cycleStartDay),
  appointments = [], closedStatements = [], commissionCents = COMMISSION_CENTS, asOf = Date.now(),
}) {
  const saved = closedStatements.find(statement => statement.period === period);
  if (saved) return saved;
  const startDate = calendarDate(period);
  if (calendarDate(endDateExclusive) <= startDate) throw new RangeError("The end of a billing period must follow its start.");
  if (!Number.isSafeInteger(commissionCents) || commissionCents < 0) throw new RangeError("The commission must be nonnegative whole cents.");
  const requestedCutoff = iso(asOf);
  if (!requestedCutoff) throw new RangeError("Invalid statement cutoff.");
  const periodEnd = iso(Date.parse(`${endDateExclusive}T00:00:00-07:00`) - 1);
  const cutoff = requestedCutoff < periodEnd ? requestedCutoff : periodEnd;
  const statement = { period, startDate, endDateExclusive, timezone: "America/Phoenix", asOf: cutoff, commissionCents, lines: [] };
  const previous = closedStatements.filter(s => s.endDateExclusive <= startDate).sort((a, b) => a.startDate.localeCompare(b.startDate));

  // Replay frozen lines: only an actual, outstanding charge can be credited. In particular,
  // a missing Jobber record or a never-confirmed booking is not evidence of a billable event.
  const outstanding = new Map();
  const originalFee = new Map();
  const previouslyListed = new Set();
  for (const s of previous) {
    for (const line of s.lines) {
      previouslyListed.add(line.appointmentId);
      if (line.type === "booking") {
        outstanding.set(line.appointmentId, { line, period: s.period });
        originalFee.set(line.appointmentId, line.commissionCents);
      }
      if (line.type === "credit") outstanding.delete(line.appointmentId);
    }
  }

  for (const a of new Map(appointments.filter(a => a?.id).map(a => [a.id, a])).values()) {
    const bookedAt = iso(a.createdAt);
    if (!bookedAt || bookedAt > cutoff || a.source !== "ai_bot") continue;
    const bookedOn = phoenixDate(new Date(bookedAt));
    if (bookedOn >= endDateExclusive) continue;
    const priorCharge = outstanding.get(a.id);
    const { status, cancelledAt } = statusAtCutoff(a, cutoff);
    const cancelledOn = cancelledAt && phoenixDate(new Date(cancelledAt));
    const base = {
      appointmentId: a.id, bookedAt, scheduledAt: iso(a.scheduledAt), customerName: a.customerName || "",
      service: a.package || "", jobberJobNumber: a.jobber?.jobNumber ?? null, cancelledAt, originalPeriod: period,
    };
    if (status === "cancelled") {
      if (priorCharge) {
        // Use exactly what that closed invoice charged, even after price, rate or customer edits.
        const line = priorCharge.line;
        statement.lines.push({ ...line, type: "credit", cancelledAt, originalPeriod: priorCharge.period,
          revenueCents: -line.revenueCents || 0, commissionCents: -line.commissionCents || 0 });
      } else if (!previouslyListed.has(a.id) && (inPeriod(bookedOn, statement) || (cancelledAt && inPeriod(cancelledOn, statement)))) {
        statement.lines.push({ ...base, type: "cancelled", revenueCents: 0, commissionCents: 0 });
      }
    } else if (isBillableBooking({ ...a, status }) && !priorCharge) {
      // Also pick up a previously unresolved or reinstated visit once its original cycle is closed.
      if (!inPeriod(bookedOn, statement) && !previous.some(s => inPeriod(bookedOn, s))) continue;
      statement.lines.push({ ...base, type: "booking", revenueCents: bookingValueCents(a),
        commissionCents: originalFee.get(a.id) ?? bookingCommissionCents(a, commissionCents) });
    }
  }

  statement.lines.sort((a, b) => a.bookedAt.localeCompare(b.bookedAt) || a.appointmentId.localeCompare(b.appointmentId));
  const totals = { bookingCount: 0, cancelledCount: 0, creditCount: 0, bookedRevenueCents: 0, creditedRevenueCents: 0,
    netRevenueCents: 0, commissionCents: 0, creditCents: 0, amountDueCents: 0 };
  for (const line of statement.lines) {
    if (line.type === "booking") {
      totals.bookingCount++;
      totals.bookedRevenueCents += line.revenueCents;
      totals.commissionCents += line.commissionCents;
    } else if (line.type === "credit") {
      totals.creditCount++;
      totals.creditedRevenueCents -= line.revenueCents;
      totals.creditCents -= line.commissionCents;
    } else totals.cancelledCount++;
  }
  totals.netRevenueCents = totals.bookedRevenueCents - totals.creditedRevenueCents;
  totals.amountDueCents = totals.commissionCents - totals.creditCents;
  return { ...statement, totals };
}

// Spreadsheet applications can execute formulas even in quoted fields. Treat references and
// customer-entered text as text; the signed amounts are trusted numeric decimal values.
function csvText(value) {
  let text = String(value ?? "");
  if (/^\s*[=+@-]|^[\t\r\n]/u.test(text)) text = "'" + text;
  return '"' + text.replaceAll('"', '""') + '"';
}

export function billingStatementCsv(statement) {
  const dollars = cents => (cents / 100).toFixed(2);
  const rows = [["Cycle start", "Cycle end (exclusive)", "Item", "Booking reference", "Jobber job number",
    "Customer", "Service", "Booked at", "Scheduled at", "Cancelled at", "Original invoice cycle", "Job value (USD)", "Commission (USD)"].map(csvText).join(",")];
  for (const line of statement.lines) {
    const fields = [statement.startDate, statement.endDateExclusive, line.type, line.appointmentId, line.jobberJobNumber,
      line.customerName, line.service, line.bookedAt, line.scheduledAt, line.cancelledAt, line.originalPeriod];
    rows.push([...fields.map(csvText), dollars(line.revenueCents), dollars(line.commissionCents)].join(","));
  }
  const summary = [statement.startDate, statement.endDateExclusive, "Total", "", "", "", "", "", "", "", ""];
  rows.push([...summary.map(csvText), dollars(statement.totals.netRevenueCents), dollars(statement.totals.amountDueCents)].join(","));
  return rows.join("\r\n") + "\r\n";
}

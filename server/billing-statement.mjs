import { phoenixDate } from "../shared/domain.mjs";
import { COMMISSION_CENTS, bookingCommissionCents, isActiveBooking } from "./booking-report.mjs";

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

/** Both reports and statements stop at the last Arizona millisecond before the boundary. */
export function billingCutoff(endDateExclusive, asOf) {
  const requested = iso(asOf);
  if (!requested) throw new RangeError("Invalid statement cutoff.");
  const periodEnd = iso(Date.parse(calendarDate(endDateExclusive) + "T00:00:00-07:00") - 1);
  return requested < periodEnd ? requested : periodEnd;
}

/** Only Jobber completion evidence can supply the date. A later live visit
 * delays eligibility without substituting its scheduled date for completion. */
export function completionAtCutoff(check, bookedAt, cutoff) {
  if (check?.status !== "completed") return { status: check?.status || "unverified", completedAt: null };
  const completedAt = iso(check.completedAt);
  if (!completedAt || completedAt < bookedAt) return { status: "unverified", completedAt: null };
  const billableAt = iso(check.billableAt) || completedAt;
  const status = completedAt > cutoff ? "completed_later" : billableAt > cutoff ? "upcoming" : "completed";
  return { status, completedAt, billableAt };
}

/** Keep the effective time only when an edit changes how this appointment appears on an invoice. */
export function setBookingStatus(appointment, status, at) {
  const previous = appointment.status;
  if (status === previous) return;
  const changedAt = new Date(at).toISOString();
  if (appointment.source === "ai_bot" && (previous === "cancelled" || status === "cancelled" ||
      isActiveBooking(appointment) !== isActiveBooking({ ...appointment, status }))) {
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

export function statusAtCutoff(appointment, cutoff) {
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

// A first-time report may start after a job was booked. Recheck older jobs
// without requiring the operator to have generated a report last month.
export function belongsInWindow(completion, startDate, bookedOn, previous) {
  if (completion.status !== "completed") return false;
  if (phoenixDate(new Date(completion.billableAt)) >= startDate) return true;
  // Recover a fee once when the ledger closed with an unresolved job or a
  // booking was reinstated. A saved report alone never authorizes catch-up.
  return previous.at(-1)?.endDateExclusive === startDate && previous.some(s => inPeriod(bookedOn, s));
}

// Replay in issue order. A pending line is neither a charge nor a cancellation.
export function billingHistory(previous) {
  const outstanding = new Map(), originalFee = new Map(), cancellations = new Set();
  for (const s of previous) {
    for (const line of s.lines) {
      if (line.type === "booking") {
        outstanding.set(line.appointmentId, { line, period: s.period, legacy: !s.billingBasis });
        originalFee.set(line.appointmentId, line.commissionCents);
      }
      if (line.type === "credit") outstanding.delete(line.appointmentId);
      if (line.type === "cancelled" || line.type === "credit") cancellations.add(line.appointmentId);
    }
  }
  // Older frozen statements carry the human-readable number only.
  const jobs = new Set(), legacyNumbers = new Set();
  for (const { line } of outstanding.values()) {
    if (line.jobberJobId) jobs.add(line.jobberJobId);
    else if (line.jobberJobNumber != null) legacyNumbers.add(String(line.jobberJobNumber));
  }
  return { outstanding, originalFee, cancellations, jobs, legacyNumbers };
}

/** Only recheck unresolved charges, including earlier cycles that closed before completion. */
export function verificationCandidates(appointments, closed, startDate) {
  const { outstanding } = billingHistory(closed);
  const boundary = iso(startDate + "T00:00:00-07:00");
  return appointments.filter(a => {
    if (!isActiveBooking(a)) return false;
    // When maintenance missed multiple closes, an old charge may still need
    // a credit followed by a verified reinstatement in a later cycle.
    // Legacy statements counted bookings. A later completion still belongs
    // on screen in its own cycle, but cannot create a second charge.
    if (outstanding.has(a.id) && !outstanding.get(a.id).legacy && !a.billingStatusChanges?.some(c => c.to === "cancelled" && c.at >= boundary)) return false;
    return Boolean(iso(a.createdAt));
  });
}

export function buildBillingStatement({
  period, cycleStartDay = 15, endDateExclusive = nextBillingBoundary(period, cycleStartDay),
  appointments = [], closedStatements = [], verification = new Map(), jobberAccountId = null, commissionCents = COMMISSION_CENTS, asOf = Date.now(),
}) {
  const saved = closedStatements.find(statement => statement.period === period);
  if (saved) return saved;
  const startDate = calendarDate(period);
  if (calendarDate(endDateExclusive) <= startDate) throw new RangeError("The end of a billing period must follow its start.");
  if (!Number.isSafeInteger(commissionCents) || commissionCents < 0) throw new RangeError("The commission must be nonnegative whole cents.");
  const cutoff = billingCutoff(endDateExclusive, asOf);
  const statement = { period, startDate, endDateExclusive, timezone: "America/Phoenix", asOf: cutoff, jobberAccountId,
    billingBasis: "jobber_completion", cutoffVersion: 1, commissionCents, lines: [] };
  const previous = closedStatements.filter(s => s.endDateExclusive <= startDate).sort((a, b) => a.startDate.localeCompare(b.startDate));

  const { outstanding, originalFee, cancellations, jobs, legacyNumbers } = billingHistory(previous);

  // Choose a consistent booking if more than one appointment points to the same job.
  const unique = new Map(appointments.filter(a => a?.id).map(a => [a.id, a]));
  const ordered = [...unique.values()].sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt) || a.id.localeCompare(b.id));
  for (const a of ordered) {
    const bookedAt = iso(a.createdAt);
    if (!bookedAt || bookedAt > cutoff || a.source !== "ai_bot") continue;
    const bookedOn = phoenixDate(new Date(bookedAt));
    if (bookedOn >= endDateExclusive) continue;
    const priorCharge = outstanding.get(a.id);
    const { status, cancelledAt } = statusAtCutoff(a, cutoff);
    const cancelledOn = cancelledAt && phoenixDate(new Date(cancelledAt));
    const base = {
      appointmentId: a.id, bookedAt, scheduledAt: iso(a.scheduledAt), customerName: a.customerName || "",
      service: a.package || "", jobberJobNumber: a.jobber?.jobNumber ?? null, jobberJobId: a.jobber?.jobId ?? null,
      cancelledAt, originalPeriod: period,
    };
    if (status === "cancelled") {
      if (priorCharge) {
        // Use exactly what that closed invoice charged, even after price, rate or customer edits.
        const line = priorCharge.line;
        statement.lines.push({ ...line, type: "credit", verificationStatus: "cancelled", cancelledAt, originalPeriod: priorCharge.period,
          revenueCents: -line.revenueCents || 0, commissionCents: -line.commissionCents || 0 });
      } else if (!cancellations.has(a.id) && (inPeriod(bookedOn, statement) || (cancelledAt && inPeriod(cancelledOn, statement)))) {
        statement.lines.push({ ...base, type: "cancelled", revenueCents: 0, commissionCents: 0 });
      }
    } else if (priorCharge?.legacy && isActiveBooking({ ...a, status })) {
      const check = verification.get(a.id);
      const completion = completionAtCutoff(check, bookedAt, cutoff);
      if (belongsInWindow(completion, startDate, bookedOn, [])) {
        statement.lines.push({ ...base, type: "pending", verificationStatus: "previously_listed",
          completedAt: completion.completedAt, originalPeriod: priorCharge.period,
          invoiceNumber: check.invoiceNumber ?? null, invoicedOn: check.invoicedOn ?? null,
          reason: "Already listed on an earlier booking statement. No additional fee.", revenueCents: 0, commissionCents: 0 });
      }
    } else if ((isActiveBooking({ ...a, status }) || status === "action_needed") && !priorCharge) {
      const check = status === "action_needed" ? null : verification.get(a.id);
      const completion = completionAtCutoff(check, bookedAt, cutoff);
      const { completedAt } = completion;
      let verificationStatus = completion.status;
      base.jobberJobNumber = check?.jobNumber ?? base.jobberJobNumber;
      if (verificationStatus === "completed") {
        if (!belongsInWindow(completion, startDate, bookedOn, previous)) continue;
        if (!base.jobberJobId) verificationStatus = "unverified";
        else if (jobs.has(base.jobberJobId) || legacyNumbers.has(String(base.jobberJobNumber))) verificationStatus = "duplicate";
      }
      if (verificationStatus === "completed") {
        jobs.add(base.jobberJobId);
        statement.lines.push({ ...base, type: "booking", verificationStatus, completedAt, reason: check.reason ?? null,
          invoiceNumber: check.invoiceNumber ?? null, invoicedOn: check.invoicedOn ?? null,
          revenueCents: Number.isSafeInteger(check.revenueCents) && check.revenueCents >= 0 ? check.revenueCents : 0,
          commissionCents: originalFee.get(a.id) ?? bookingCommissionCents(a, commissionCents) });
      } else if (inPeriod(bookedOn, statement)) {
        statement.lines.push({ ...base, type: "pending", verificationStatus,
          ...(completedAt ? { completedAt } : {}), reason: check?.reason ?? null, revenueCents: 0, commissionCents: 0 });
      }
    }
  }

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
    } else if (line.type === "cancelled") totals.cancelledCount++;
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
  // Retain the exact CSV layout on archived statements issued before verification.
  const verified = statement.billingBasis === "jobber_completion";
  const completionColumn = verified && statement.cutoffVersion === 1;
  const header = ["Cycle start", "Cycle end (exclusive)", "Item", "Booking reference", "Jobber job number",
    "Customer", "Service", "Booked at", "Scheduled at", "Cancelled at", "Original invoice cycle",
    ...(verified ? ["Verification", "Completed at", ...(completionColumn ? ["Date Completed"] : []), "Invoice #", "Date Invoiced", "Revenue (USD)"] : ["Job value (USD)"]), "Commission (USD)"];
  const rows = [header.map(csvText).join(",")];
  for (const line of statement.lines) {
    const fields = [statement.startDate, statement.endDateExclusive, line.type, line.appointmentId, line.jobberJobNumber,
      line.customerName, line.service, line.bookedAt, line.scheduledAt, line.cancelledAt, line.originalPeriod];
    if (verified) {
      fields.push(line.verificationStatus, line.completedAt);
      if (completionColumn) fields.push(line.completedAt ? phoenixDate(new Date(line.completedAt)) : "");
      fields.push(line.invoiceNumber, line.invoicedOn);
    }
    rows.push([...fields.map(csvText), dollars(line.revenueCents), dollars(line.commissionCents)].join(","));
  }
  const summary = [statement.startDate, statement.endDateExclusive, "Total", ...Array(header.length - 5).fill("")];
  rows.push([...summary.map(csvText), dollars(statement.totals.netRevenueCents), dollars(statement.totals.amountDueCents)].join(","));
  return rows.join("\r\n") + "\r\n";
}

import { phoenixDate } from "../shared/domain.mjs";

const validId = value => typeof value === "string" && /^\S{1,512}$/.test(value) && value !== "confirmed-by-office";
// Jobber uses lower-case status enums in some versions. Limit matching
// to known spellings, irrespective of case.
const status = value => typeof value === "string" ? value.toUpperCase() : "";
const closed = new Set(["ARCHIVED", "REQUIRES_INVOICING"]);
const accepted = new Set(["confirmed", "in_progress", "completed"]);
const issued = new Set(["PAID", "AWAITING_PAYMENT", "PAST_DUE", "SENT_NOT_DUE", "BAD_DEBT"]);
const completeList = data => data?.pageInfo?.hasNextPage === false && Array.isArray(data.nodes);
const validDay = date => typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(Date.parse(date)) &&
  new Date(date).toISOString().slice(0, 10) === date;
const instant = value => typeof value === "string" && validDay(value.slice(0, 10)) &&
  /^.{10}T\d\d:\d\d.*(?:Z|[+-]\d\d:\d\d)$/.test(value) ? Date.parse(value) : NaN;
const issueDay = value => validDay(value) ? value : Number.isFinite(instant(value)) ? phoenixDate(new Date(value)) : null;

function invoiceDetails(job) {
  const invalid = { reason: "Check invoice details and invoice read access in Jobber." };
  if (!completeList(job.invoices)) return invalid;
  const numbers = [], dates = [], seen = new Set();
  let total = 0, shared = false;
  for (const invoice of job.invoices.nodes) {
    if (["DRAFT", "VOIDED"].includes(status(invoice?.invoiceStatus))) continue;
    const date = issueDay(invoice?.issuedDate);
    if (!date || !issued.has(status(invoice?.invoiceStatus)) || !validId(invoice.id) || seen.has(invoice.id) ||
        typeof invoice.invoiceNumber !== "string" || !invoice.invoiceNumber.trim()) return invalid;
    seen.add(invoice.id);
    numbers.push(invoice.invoiceNumber);
    dates.push(date);
    // An invoice covering multiple jobs cannot be attributed in full to this one.
    if (!completeList(invoice.jobs) || invoice.jobs.nodes.length !== 1) shared = true;
    else if (invoice.jobs.nodes[0]?.id !== job.id) return invalid;
    const amount = invoice.amounts?.total;
    if (!Number.isFinite(amount) || amount < 0) return invalid;
    total += Math.round(amount * 100);
    if (!Number.isSafeInteger(total)) return invalid;
  }
  if (!numbers.length) return {};
  return {
    invoiceNumber: numbers.join(", "), invoicedOn: dates.sort().at(-1),
    ...(shared ? { reason: "Check how this invoice is split across jobs in Jobber." } : { revenueCents: total }),
  };
}

function verify(appointment, record, now) {
  const link = appointment.jobber, job = record?.job;
  const cancelled = appointment.status === "cancelled";
  const base = {
    status: cancelled ? "cancelled" : "unverified", jobNumber: link?.jobNumber == null ? null : String(link.jobNumber),
    invoiceNumber: null, invoicedOn: null, revenueCents: null, completedAt: null,
  };
  if (!validId(link?.accountId) || !validId(link.jobId) || !validId(link.visitId)) {
    return cancelled ? base : { ...base, reason: "Missing a verified Jobber account, job or visit link." };
  }
  if (record?.accountId !== link.accountId || job?.id !== link.jobId || !Number.isSafeInteger(job.jobNumber) ||
      (base.jobNumber && String(job.jobNumber) !== base.jobNumber)) {
    return cancelled ? base : { ...base, reason: "Could not verify this job in the linked Jobber account." };
  }
  const invoice = invoiceDetails(job);
  const detail = { ...base, jobNumber: String(job.jobNumber), ...invoice, revenueCents: null };
  if (cancelled) return detail;
  if (!accepted.has(appointment.status) || job.visitGenerationInProgress || job.visitReschedulingInProgress ||
      !completeList(job.visits)) return { ...detail, reason: "The booking or visit schedule needs review." };

  const visits = job.visits.nodes;
  const jobClosed = closed.has(status(job.jobStatus));
  // A removed schedule can leave the job open. Only report this known
  // Jobber state when neither a visit nor an invoice remains to reconcile.
  if (status(job.jobStatus) === "ACTION_REQUIRED" && job.completedAt === null &&
      visits.length === 0 && completeList(job.invoices) && job.invoices.nodes.length === 0) {
    return { ...detail, status: "action_required", reason: "No visits or invoices in Jobber." };
  }
  // A reschedule can replace the original visit. A future visit on the same
  // job establishes upcoming work but cannot prove the original was completed.
  if (!jobClosed && job.completedAt == null && visits.some(v => v?.isComplete === false && validId(v.id) &&
      v.completedAt == null && ["UPCOMING", "TODAY"].includes(status(v.visitStatus)) && instant(v.startAt) > now)) {
    return { ...detail, status: "upcoming" };
  }
  const matches = visits.filter(v => v?.id === link.visitId);
  if (matches.length !== 1) return { ...detail, reason: "The original Jobber visit could not be matched." };
  const [visit] = matches;
  const visitStatus = status(visit.visitStatus);
  if (visit.isComplete === true && visitStatus === "COMPLETED") {
    // Jobber can close a cancelled job and can also leave a completed visit's
    // job open. Both the job and every visit must actually be complete.
    if (!jobClosed) return { ...detail, status: "incomplete", reason: "The visit is complete but the job remains open." };
    const booked = typeof appointment.createdAt === "number" ? appointment.createdAt : instant(appointment.createdAt);
    const times = [instant(job.completedAt), ...visits.map(v =>
      validId(v?.id) && v.isComplete === true && status(v.visitStatus) === "COMPLETED" ? instant(v.completedAt) : NaN)];
    if (!times.every(t => t >= booked && t <= now)) {
      return { ...detail, reason: "Check job and visit completion times in Jobber." };
    }
    const completedAt = Math.max(...times);
    // Use the live schedule, since rescheduling can make the original date stale.
    // An early close cannot pull a future visit into an earlier billing cycle.
    const serviceAt = Math.max(...visits.map(v => instant(v.startAt)).filter(Number.isFinite));
    return { ...detail, ...invoice, status: "completed", completedAt: new Date(completedAt).toISOString(),
      ...(serviceAt > completedAt ? { billableAt: new Date(serviceAt).toISOString() } : {}) };
  }
  if (jobClosed || visit.isComplete !== false || visit.completedAt != null || job.completedAt != null) {
    return { ...detail, reason: "Jobber has not confirmed both job and visit completion." };
  }
  if (visitStatus === "UNSCHEDULED" && visit.startAt === null) return { ...detail, status: "unscheduled" };
  if (visitStatus === "ACTIVE") return { ...detail, status: "in_progress" };
  const start = instant(visit.startAt);
  if (["UPCOMING", "TODAY", "LATE"].includes(visitStatus) && Number.isFinite(start)) {
    return { ...detail, status: "incomplete" };
  }
  return { ...detail, reason: "Check the visit status in Jobber." };
}

// A retryable failure must keep every row visible without turning a local
// confirmation, elapsed appointment or issued invoice into a billable job.
export async function verifyReportAppointments({ appointments, jobber, now = Date.now(), signal = AbortSignal.timeout(15_000) }) {
  signal ??= AbortSignal.timeout(15_000);
  const results = new Map(), groups = new Map();
  for (const appointment of appointments) {
    results.set(appointment.id, verify(appointment, null, now));
    const link = appointment.jobber;
    if (!validId(link?.accountId) || !validId(link.jobId) || !validId(link.visitId)) continue;
    if (!groups.has(link.jobId)) groups.set(link.jobId, []);
    groups.get(link.jobId).push(appointment);
  }
  if (!jobber?.readReportJobs || !groups.size || signal.aborted) return results;
  const ids = [...groups.keys()];
  let stop;
  const timeout = new Promise(resolve => { stop = () => resolve(null); });
  signal.addEventListener("abort", stop, { once: true });
  try {
    for (let i = 0; i < ids.length && !signal.aborted; i += 8) {
      const batch = ids.slice(i, i + 8);
      let records;
      try { records = await Promise.race([jobber.readReportJobs(batch, { signal }), timeout]); }
      catch (error) {
        if (signal.aborted || ["JOBBER_NOT_CONNECTED", "INTEGRATION_DISABLED"].includes(error?.code)) break;
        continue;
      }
      if (!(records instanceof Map)) break;
      for (const id of batch) {
        for (const appointment of groups.get(id)) results.set(appointment.id, verify(appointment, records.get(id), now));
      }
    }
  } finally { signal.removeEventListener("abort", stop); }
  return results;
}

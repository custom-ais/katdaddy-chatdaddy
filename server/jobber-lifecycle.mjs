import { cancellationTopics, lifecycleTopics } from "./jobber-cancellations.mjs";
import { verifyReportAppointments } from "./report-verification.mjs";
import { deliverEmailOnce, releaseUnsentEmailClaim } from "./email-notification.mjs";
import { currentMaintenanceDeadline } from "./maintenance.mjs";

const active = new Set(["confirmed", "in_progress", "completed"]);
const issued = new Set(["PAID", "AWAITING_PAYMENT", "PAST_DUE", "SENT_NOT_DUE", "BAD_DEBT"]);
const cancellationTopicSet = new Set(cancellationTopics);
const lifecycleTopicSet = new Set(lifecycleTopics);
const validId = value => typeof value === "string" && value.length <= 512 && /^\S+$/.test(value);
const instant = value => {
  const time = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? time : NaN;
};
const arizona = value => new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Phoenix", dateStyle: "medium", timeStyle: "short",
}).format(new Date(value));
const money = cents => `$${(cents / 100).toFixed(2)}`;

export function handlesLifecycleTopic(topic) {
  return lifecycleTopicSet.has(topic) || topic === "VISIT_UPDATE" || topic === "JOB_CLOSED";
}

function eligible(appointment) {
  const link = appointment?.jobber;
  return appointment?.source === "ai_bot" && active.has(appointment.status) &&
    validId(link?.accountId) && validId(link.jobId) && validId(link.visitId);
}

function snapshotInvoice(job) {
  const invoices = Array.isArray(job?.invoices?.nodes) ? job.invoices.nodes : [];
  const issuedInvoices = invoices.filter(invoice => issued.has(String(invoice?.invoiceStatus || "").toUpperCase()));
  const latest = [...issuedInvoices].sort((a, b) => String(a.issuedDate || "").localeCompare(String(b.issuedDate || ""))).at(-1);
  return {
    invoiceId: latest?.id ?? null,
    invoiceIds: issuedInvoices.map(invoice => invoice.id).filter(validId),
    invoiceStatus: latest?.invoiceStatus ?? null,
  };
}

export function jobberStatusSnapshot(appointment, check, job, extras = {}) {
  const invoice = snapshotInvoice(job);
  const previous = appointment?.jobberStatus || {};
  return {
    state: check?.status || "unverified",
    rescheduledFrom: extras.rescheduledFrom ?? previous.rescheduledFrom ?? null,
    rescheduledTo: extras.rescheduledTo ?? previous.rescheduledTo ?? null,
    completedAt: check?.completedAt ?? null,
    invoicedOn: check?.invoicedOn ?? null,
    invoiceNumber: check?.invoiceNumber ?? null,
    invoiceTotalCents: Number.isSafeInteger(check?.revenueCents) ? check.revenueCents : null,
    invoiceStatus: invoice.invoiceStatus,
    checkedAt: extras.checkedAt,
    invoiceId: invoice.invoiceId,
    invoiceIds: invoice.invoiceIds,
  };
}

function currentVisit(job, appointment) {
  const visits = job?.visits;
  if (visits?.pageInfo?.hasNextPage !== false || !Array.isArray(visits.nodes)) return null;
  const exact = visits.nodes.filter(visit => visit?.id === appointment.jobber.visitId);
  if (exact.length === 1) return exact[0];
  // A regenerated visit ID leaves one replacement visit on a ChatDaddy job.
  if (exact.length === 0 && visits.nodes.length === 1) return visits.nodes[0];
  return null;
}

function scheduleChange(appointment, visit) {
  const start = instant(visit?.startAt), end = instant(visit?.endAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
  const previousStart = Date.parse(appointment.scheduledAt);
  const previousEnd = previousStart + (appointment.durationMins || 0) * 60_000;
  const visitChanged = validId(visit.id) && visit.id !== appointment.jobber.visitId;
  if (start === previousStart && end === previousEnd && !visitChanged) return null;
  return {
    start, end, visitId: visit.id,
    previousStart, previousEnd,
    rescheduled: start !== previousStart,
    rescheduledFrom: appointment.scheduledAt,
    rescheduledTo: new Date(start).toISOString(),
    durationMins: Math.round((end - start) / 60_000),
  };
}

async function appointmentsBy(store, column, value) {
  return (await store.db.query(
    `select data, status from bob.appointments where ${column}=$1 and data->>'source'='ai_bot'
      and status in ('confirmed','in_progress','completed')`,
    [value],
  )).map(row => ({ ...row.data, status: row.status })).filter(eligible);
}

async function appointmentsByJobs(store, jobIds) {
  const found = [];
  for (const jobId of [...new Set(jobIds.filter(validId))]) found.push(...await appointmentsBy(store, "jobber_job_id", jobId));
  return found;
}

async function appointmentsByInvoiceSnapshot(store, invoiceId) {
  const rows = await store.db.query(
    `select data, status from bob.appointments where data->>'source'='ai_bot'
      and status in ('confirmed','in_progress','completed')
      and (
        data->'jobberStatus'->>'invoiceId'=$1
        or exists (
          select 1 from jsonb_array_elements_text(coalesce(data->'jobberStatus'->'invoiceIds','[]'::jsonb)) as invoice(id)
          where invoice.id=$1
        )
      )`,
    [invoiceId],
  );
  return rows.map(row => ({ ...row.data, status: row.status })).filter(eligible);
}

/** Match ChatDaddy bookings for a signed lifecycle webhook. */
export async function matchLifecycleAppointments({ store, jobber, event }) {
  if (!event?.topic || !validId(event.itemId) || !validId(event.accountId)) return [];
  if (event.topic.startsWith("JOB_")) {
    return (await appointmentsBy(store, "jobber_job_id", event.itemId))
      .filter(appointment => appointment.jobber.accountId === event.accountId);
  }
  if (event.topic.startsWith("VISIT_")) {
    const byVisit = (await appointmentsBy(store, "jobber_visit_id", event.itemId))
      .filter(appointment => appointment.jobber.accountId === event.accountId);
    if (byVisit.length) return byVisit;
    if (!jobber?.readVisitJob) return [];
    const current = await jobber.readVisitJob(event.itemId);
    if (current?.accountId && current.accountId !== event.accountId) return [];
    if (!current?.jobId) return [];
    return (await appointmentsByJobs(store, [current.jobId]))
      .filter(appointment => appointment.jobber.accountId === event.accountId);
  }
  if (event.topic.startsWith("INVOICE_")) {
    let jobIds = [];
    if (jobber?.readInvoiceJobs) {
      const current = await jobber.readInvoiceJobs(event.itemId);
      if (current?.accountId && current.accountId !== event.accountId) return [];
      jobIds = current?.jobIds || [];
    }
    const matched = jobIds.length ? await appointmentsByJobs(store, jobIds) : [];
    if (matched.length || event.topic !== "INVOICE_DESTROY") {
      return matched.filter(appointment => appointment.jobber.accountId === event.accountId);
    }
    return (await appointmentsByInvoiceSnapshot(store, event.itemId))
      .filter(appointment => appointment.jobber.accountId === event.accountId);
  }
  return [];
}

function jobLink(appointment) {
  return appointment.jobber?.webUri || (appointment.jobber?.jobNumber != null
    ? `https://secure.getjobber.com/work_orders/${appointment.jobber.jobNumber}` : null);
}

async function ownerEmailDelivery(store, sendgrid, env) {
  const [master] = await store.db.query("select email from bob.auth_users where role='master' and status='active' limit 1");
  const config = await store.config();
  return {
    to: master?.email,
    enabled: Boolean(master?.email) && config.integrations?.email !== false,
    configured: ["sendgrid", "gmail"].includes(String(env.BOOKING_EMAIL_PROVIDER || "").trim().toLowerCase()) && Boolean(sendgrid?.configured),
  };
}

async function notify(store, sendgrid, env, clock, appointment, kind, id, message) {
  currentMaintenanceDeadline()?.throwIfExpired();
  const delivery = await ownerEmailDelivery(store, sendgrid, env);
  const key = `email-notification:${kind}:${id}`;
  const result = await deliverEmailOnce({
    store, kind, id, ...delivery, clock, message,
    provider: String(env.BOOKING_EMAIL_PROVIDER || "").trim().toLowerCase() === "gmail" ? "Gmail" : "SendGrid",
    sendEmail: ({ to, ...body }) => sendgrid.sendEmail(to, { ...body, signal: currentMaintenanceDeadline()?.signal }),
  });
  if (result.reason === "claim_failed") throw new Error("Lifecycle email claim failed.");
  if (result.reason === "deadline_before_send") {
    await releaseUnsentEmailClaim(store, key, result.owner);
    currentMaintenanceDeadline()?.throwIfExpired();
  }
  if (currentMaintenanceDeadline()?.expired() && result.status !== "accepted") {
    currentMaintenanceDeadline()?.throwIfExpired();
  }
  return result;
}

async function persist(store, appointment, next) {
  const revision = appointment.revision ?? 0;
  const rows = await store.db.query(
    `update bob.appointments set start_ms=$2, end_ms=$3, jobber_visit_id=$4,
      data=$5::jsonb
      where id=$1 and status in ('confirmed','in_progress','completed') and data->>'source'='ai_bot'
        and jobber_job_id is not distinct from $6
        and coalesce((data->>'revision')::int,0)=$7
        and data->>'cancellationSource' is distinct from 'jobber'
      returning data`,
    [appointment.id, next.startMs, next.endMs, next.visitId, JSON.stringify(next.data), appointment.jobber.jobId, revision],
  );
  if (!rows.length) {
    const latest = await store.appointment(appointment.id);
    if (latest && active.has(latest.status) && latest.cancellationSource !== "jobber") {
      throw new Error("Appointment changed during lifecycle check.");
    }
    return latest;
  }
  return rows[0].data;
}

/** Re-read Jobber, persist lifecycle state, and notify the Master Admin once. */
export async function applyLifecycleEvent({ store, jobber, sendgrid, env, clock = Date.now, appointment, event }) {
  if (!eligible(appointment) || !jobber?.readReportJobs) return appointment;
  if (event?.accountId && event.accountId !== appointment.jobber.accountId) return appointment;
  const records = await jobber.readReportJobs([appointment.jobber.jobId]);
  const record = records instanceof Map ? records.get(appointment.jobber.jobId) : null;
  const job = record?.job;
  if (record?.accountId && record.accountId !== appointment.jobber.accountId) return appointment;
  if (job?.visitGenerationInProgress || job?.visitReschedulingInProgress) {
    throw new Error("Jobber is updating this visit schedule. Retry the lifecycle check.");
  }

  let current = appointment;
  let change = null;
  if (job) {
    const visit = currentVisit(job, appointment);
    change = visit ? scheduleChange(appointment, visit) : null;
  }

  const classifiedAppointment = change ? {
    ...appointment,
    scheduledAt: change.rescheduledTo,
    durationMins: change.durationMins,
    jobber: { ...appointment.jobber, visitId: change.visitId },
  } : appointment;
  const checks = await verifyReportAppointments({ appointments: [classifiedAppointment], jobber: {
    readReportJobs: async () => records,
  }, now: clock() });
  const check = checks.get(appointment.id);
  const checkedAt = new Date(clock()).toISOString();
  const startMs = change ? change.start : Date.parse(appointment.scheduledAt);
  const endMs = change ? change.end : startMs + (appointment.durationMins || 0) * 60_000;
  const visitId = change?.visitId || appointment.jobber.visitId;
  const status = jobberStatusSnapshot(classifiedAppointment, check, job, {
    checkedAt,
    ...(change?.rescheduled ? { rescheduledFrom: change.rescheduledFrom, rescheduledTo: change.rescheduledTo } : {}),
  });
  const data = {
    ...classifiedAppointment,
    scheduledAt: change ? change.rescheduledTo : appointment.scheduledAt,
    durationMins: change ? change.durationMins : appointment.durationMins,
    jobber: { ...appointment.jobber, visitId },
    jobberStatus: status,
    revision: change ? (appointment.revision ?? 0) + 1 : (appointment.revision ?? 0),
  };
  current = await persist(store, appointment, { startMs, endMs, visitId, data }) || data;

  const customer = current.customerName || "Customer";
  const jobNumber = current.jobber?.jobNumber ?? check?.jobNumber ?? "unknown";
  const link = jobLink(current);
  const linkLine = link ? `Jobber: ${link}` : null;

  if (change?.rescheduled) {
    await notify(store, sendgrid, env, clock, current, "booking_rescheduled",
      `${current.id}:${change.start}`, {
        subject: "ChatDaddy booking rescheduled in Jobber",
        text: [
          `Jobber rescheduled ChatDaddy booking ${current.id}.`,
          `Customer: ${customer}`,
          `Job number: ${jobNumber}`,
          `Previous appointment: ${arizona(change.previousStart)} – ${arizona(change.previousEnd)} (Arizona time).`,
          `New appointment: ${arizona(change.start)} – ${arizona(change.end)} (Arizona time).`,
          linkLine,
        ].filter(Boolean).join("\n"),
      });
  }
  if (check?.status === "completed") {
    await notify(store, sendgrid, env, clock, current, "booking_completed", current.id, {
      subject: "ChatDaddy booking completed in Jobber",
      text: [
        `Jobber completed ChatDaddy booking ${current.id}.`,
        `Customer: ${customer}`,
        `Job number: ${jobNumber}`,
        check.completedAt ? `Completed: ${arizona(check.completedAt)} (Arizona time).` : null,
        linkLine,
      ].filter(Boolean).join("\n"),
    });
  }
  if (check?.invoiceNumber && check?.invoicedOn) {
    await notify(store, sendgrid, env, clock, current, "booking_invoiced",
      `${current.id}:${check.invoiceNumber}`, {
        subject: "ChatDaddy booking invoiced in Jobber",
        text: [
          `Jobber invoiced ChatDaddy booking ${current.id}.`,
          `Customer: ${customer}`,
          `Job number: ${jobNumber}`,
          `Invoice: ${check.invoiceNumber}`,
          `Invoiced on: ${check.invoicedOn} (Arizona date).`,
          Number.isSafeInteger(check.revenueCents) ? `Amount: ${money(check.revenueCents)}.` : "Amount: check the invoice split in Jobber.",
          status.invoiceStatus ? `Invoice status: ${status.invoiceStatus}.` : null,
          linkLine,
        ].filter(Boolean).join("\n"),
      });
  }
  return current;
}

export function isCancellationTopic(topic) {
  return cancellationTopicSet.has(topic);
}

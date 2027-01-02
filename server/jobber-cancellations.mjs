import { createHmac, timingSafeEqual } from "node:crypto";

export const cancellationTopics = Object.freeze(["JOB_DESTROY", "VISIT_DESTROY", "JOB_CLOSED", "VISIT_UPDATE"]);
export const lifecycleTopics = Object.freeze(["VISIT_COMPLETE", "JOB_UPDATE", "INVOICE_CREATE", "INVOICE_UPDATE", "INVOICE_DESTROY"]);
export const disconnectTopics = Object.freeze(["APP_DISCONNECT"]);
export const jobberWebhookTopics = Object.freeze([...cancellationTopics, ...lifecycleTopics, ...disconnectTopics]);
const topics = new Set(jobberWebhookTopics);
const cancellationTopicSet = new Set(cancellationTopics);
const badRequest = (status, message) => Object.assign(new Error(message), { status });
const validId = value => typeof value === "string" && value.length <= 512 && /^\S+$/.test(value);
const isoTime = value => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T.+(?:Z|[+-]\d\d:\d\d)$/.test(value)) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
};

/** Authenticate the original bytes, before JSON parsing. An unrelated signed topic is ignored. */
export function verifyJobberWebhook(rawBuffer, headers, env) {
  const secret = env?.JOBBER_CLIENT_SECRET;
  if (!secret) throw badRequest(503, "Jobber webhook verification is unavailable.");
  if (!Buffer.isBuffer(rawBuffer)) throw badRequest(400, "Raw Jobber webhook data is required.");
  const signature = headers?.get?.("X-Jobber-Hmac-SHA256") ?? headers?.["x-jobber-hmac-sha256"];
  const expected = createHmac("sha256", secret).update(rawBuffer).digest("base64");
  if (typeof signature !== "string" || signature.length !== expected.length || !/^[A-Za-z0-9+/]{43}=$/.test(signature) ||
      !timingSafeEqual(Buffer.from(expected), Buffer.from(signature))) {
    throw badRequest(401, "Invalid Jobber webhook signature.");
  }
  let event;
  try { event = JSON.parse(rawBuffer.toString("utf8"))?.data?.webHookEvent; } catch { /* Invalid JSON. */ }
  if (!event || !validId(event.topic)) throw badRequest(400, "Invalid Jobber webhook event.");
  if (!topics.has(event.topic)) return null;
  const occurredAt = isoTime(event.occurredAt ?? event.occuredAt);
  // APP_DISCONNECT identifies the Jobber account; itemId is unused and may be absent.
  const ids = event.topic === "APP_DISCONNECT" ? [event.accountId, event.appId] : [event.accountId, event.itemId, event.appId];
  if (!ids.every(validId) || !occurredAt) throw badRequest(400, "Incomplete Jobber webhook event.");
  return { topic: event.topic, appId: event.appId, accountId: event.accountId, itemId: event.itemId ?? null, occurredAt };
}

function eligible(appointment) {
  const link = appointment?.jobber;
  return appointment?.source === "ai_bot" && appointment.status === "confirmed" &&
    validId(link?.accountId) && validId(link.jobId) && validId(link.visitId);
}

function deletion(reason, at, appointment, explicitlyIncomplete = false) {
  const occurredAt = isoTime(at);
  const time = occurredAt && Date.parse(occurredAt);
  const created = typeof appointment.createdAt === "number" ? appointment.createdAt : Date.parse(appointment.createdAt);
  const start = Date.parse(appointment.scheduledAt);
  if (!occurredAt || !Number.isFinite(created) || !Number.isFinite(start) || time < created) return null;
  // A post-service cleanup can remove a completed record too.
  if (time >= start && !explicitlyIncomplete) return null;
  return { reason, occurredAt };
}

// An exact DELETE audit row is mandatory for recovery. A deleted visit's before-value
// can explicitly establish that it was incomplete. Unrecognized change formats are
// insufficient to classify a deletion after the scheduled start.
function auditDecision(row, appointment, jobExists) {
  if (row?.eventType !== "DELETE") return null;
  const link = appointment.jobber;
  if (!jobExists && row.targetType === "WorkOrder" && row.targetId === link.jobId) {
    return deletion("Jobber deleted the booked job", row.performedAt, appointment);
  }
  if (jobExists && row.targetType === "ToDo" && row.targetId === link.visitId) {
    const change = row.targetChanges?.isComplete ?? row.targetChanges?.is_complete;
    const incomplete = Array.isArray(change) && change.length === 2 && change[0] === false && change[1] === null;
    return deletion("Jobber deleted the booked visit", row.performedAt, appointment, incomplete);
  }
  return null;
}

async function checkVisit(jobber, appointment, event, current) {
  const link = appointment.jobber;
  current ??= await jobber.readCancellationJob(link.jobId);
  if (current.accountId !== link.accountId) return null;
  const job = current.job;
  if (job) {
    // Editing a job schedule can delete its visits and generate replacements.
    if (job.visitGenerationInProgress || job.visitReschedulingInProgress) throw new Error("Jobber is updating this visit schedule. Retry the cancellation check.");
    if (job.id !== link.jobId || job.visits.nodes.length || job.visits.pageInfo.hasNextPage) return null;
    if (event?.topic === "VISIT_DESTROY") {
      const decision = deletion("Jobber deleted the booked visit", event.occurredAt, appointment);
      if (decision) return decision;
    }
  }
  return (await readAuditEvidence(jobber, appointment, Boolean(job)))?.decision ?? null;
}

async function readAuditEvidence(jobber, appointment, jobExists) {
  const link = appointment.jobber;
  let cursor = null;
  for (let page = 0; page < 5; page++) {
    const result = await jobber.readDeletionAudit(link.jobId, cursor);
    if (result.accountId !== link.accountId) return null;
    for (const row of result.audit.nodes) {
      const change = row?.targetChanges?.isComplete ?? row?.targetChanges?.is_complete;
      if (row?.eventType === "DELETE" && row.targetType === "ToDo" && row.targetId === link.visitId &&
          Array.isArray(change) && change.length === 2 && change[0] === true && change[1] === null) return { completed: true };
      const decision = auditDecision(row, appointment, jobExists);
      if (decision) return { decision };
    }
    if (!result.audit.pageInfo.hasNextPage) return {};
    const next = result.audit.pageInfo.endCursor;
    if (!next || cursor === next) throw new Error("Jobber did not return the next deletion history cursor.");
    cursor = next;
  }
  throw new Error("The Jobber deletion history exceeds the automatic review limit.");
}

/** Resolve only the exact object in the account the booking belongs to. Provider errors are retryable. */
export async function cancellationDecision(jobber, event, appointment) {
  if (!eligible(appointment) || !cancellationTopicSet.has(event?.topic) || event.topic === "VISIT_UPDATE" || event.accountId !== appointment.jobber.accountId) return null;
  const expected = event.topic === "VISIT_DESTROY" ? appointment.jobber.visitId : appointment.jobber.jobId;
  if (event.itemId !== expected) return null;
  if (event.topic === "JOB_DESTROY") {
    const decision = deletion("Jobber deleted the booked job", event.occurredAt, appointment);
    if (!decision) return null;
    const account = await jobber.accountIdentity();
    return account.id === event.accountId ? decision : null;
  }
  return checkVisit(jobber, appointment, event);
}

export async function recoverJobberCancellation(jobber, appointment) {
  return eligible(appointment) ? checkVisit(jobber, appointment, null) : null;
}

function originalVisitUnscheduled(appointment, { accountId, job }) {
  if (accountId !== appointment.jobber.accountId || job?.id !== appointment.jobber.jobId ||
      job.visitGenerationInProgress !== false || job.visitReschedulingInProgress !== false ||
      job.visits?.pageInfo?.hasNextPage !== false || job.visits.nodes.length !== 1) return false;
  const [visit] = job.visits.nodes;
  return visit?.id === appointment.jobber.visitId && visit.visitStatus === "UNSCHEDULED" && visit.isComplete === false &&
    visit.startAt === null && visit.endAt === null;
}

function postStartDeletionMarker(event, appointment) {
  const { accountId, jobId, visitId } = appointment.jobber;
  const target = event?.topic === "JOB_DESTROY" ? jobId : event?.topic === "VISIT_DESTROY" ? visitId : null;
  if (!target || event.itemId !== target || event.accountId !== accountId) return null;
  const occurredAt = isoTime(event.occurredAt);
  const created = typeof appointment.createdAt === "number" ? appointment.createdAt : Date.parse(appointment.createdAt);
  if (!occurredAt || !(Date.parse(occurredAt) >= Math.max(created, Date.parse(appointment.scheduledAt)))) return null;
  return { accountId, jobId, visitId, reason: "deleted", topic: event.topic, occurredAt };
}

function boundDeletionMarker(marker, appointment) {
  if (marker?.reason !== "deleted" || marker.jobId !== appointment.jobber.jobId || marker.visitId !== appointment.jobber.visitId) return null;
  return postStartDeletionMarker({ ...marker, itemId: marker.topic === "JOB_DESTROY" ? marker.jobId : marker.visitId }, appointment);
}

function deletionStillVisible(marker, { accountId, job }) {
  if (accountId !== marker.accountId) return false;
  if (marker.topic === "JOB_DESTROY") return job === null;
  return job?.id === marker.jobId && job.visitGenerationInProgress === false && job.visitReschedulingInProgress === false &&
    job.visits?.pageInfo?.hasNextPage === false && job.visits.nodes.length === 0;
}

async function inspectDeletedVisitOrJob(jobber, appointment, marker) {
  if (marker.topic === "VISIT_DESTROY") {
    // Jobber may no longer expose the deleted item's history. The verified event and
    // fresh empty schedule can prompt a human check, even if an automatic ruling is impossible.
    let evidence;
    try { evidence = await readAuditEvidence(jobber, appointment, true); }
    catch { return { review: marker }; }
    if (!evidence) return null;
    if (evidence.completed || evidence.decision) return { review: null, decision: evidence.decision };
  }
  return { review: marker };
}

/** A Master must recheck the exact Jobber record when accepting an office review. */
export async function reviewableJobberCancellation(jobber, appointment, marker) {
  if (!eligible(appointment)) return false;
  const { accountId, jobId, visitId } = appointment.jobber;
  if (marker && (marker.accountId !== accountId || marker.jobId !== jobId || marker.visitId !== visitId)) return false;
  const current = await jobber.readCancellationJob(jobId);
  if (marker?.reason !== "deleted") return originalVisitUnscheduled(appointment, current);
  const bound = boundDeletionMarker(marker, appointment);
  if (!bound || !deletionStillVisible(bound, current)) return false;
  const evidence = await inspectDeletedVisitOrJob(jobber, appointment, bound);
  return Boolean(evidence?.review || evidence?.decision);
}

// Only a signed deletion delivery can create a deletion review. Later checks can retain or clear one.
export async function inspectCancellationSchedule(jobber, appointment, event, priorReview) {
  if (!eligible(appointment)) return null;
  const { accountId, jobId, visitId } = appointment.jobber;
  if (event && (event.accountId !== accountId || event.itemId !== (event.topic.startsWith("VISIT_") ? visitId : jobId))) return null;
  const incoming = postStartDeletionMarker(event, appointment);
  if (event && event.topic !== "VISIT_UPDATE" && !incoming) return { decision: await cancellationDecision(jobber, event, appointment) };
  const current = await jobber.readCancellationJob(appointment.jobber.jobId);
  if (current.accountId !== appointment.jobber.accountId) return null;
  if (current.job?.visitGenerationInProgress || current.job?.visitReschedulingInProgress) {
    throw new Error("Jobber is updating this visit schedule.");
  }
  const marker = [incoming, boundDeletionMarker(priorReview, appointment)].find(m => m && deletionStillVisible(m, current));
  if (marker) {
    const observed = await inspectDeletedVisitOrJob(jobber, appointment, marker);
    return event?.topic === "VISIT_UPDATE" && observed?.decision ? { review: marker } : observed;
  }
  if (originalVisitUnscheduled(appointment, current)) return { review: { accountId, jobId, visitId, reason: "unscheduled" } };
  return { review: null, decision: !event ? await checkVisit(jobber, appointment, null, current) : null };
}

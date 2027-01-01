import { createHash } from 'node:crypto';
const KINDS = new Set(['appointment_confirmed', 'approval_pending', 'booking_report', 'client_report', 'booking_cancelled', 'booking_rescheduled', 'booking_completed', 'booking_invoiced', 'after_hours_request', 'commercial_request']);
const normalizeRecipient = value => {
  const address = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return address.length <= 254 && /^[^\s<>@,;]+@[^\s<>@,;]+\.[^\s<>@,;]+$/.test(address) ? address : null;
};
const providerDetail = (source) => {
  const status = Number.isInteger(source?.httpStatus) ? source.httpStatus
    : Number.isInteger(source?.statusCode) ? source.statusCode
    : Number.isInteger(source?.providerStatus) ? source.providerStatus
    : null;
  const scrub = (value) => String(value).replace(/\s+/g, ' ').trim().replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/g, '[address]').slice(0, 300);
  const body = typeof source?.bodySummary === 'string' ? scrub(source.bodySummary)
    : typeof source?.providerError === 'string' ? scrub(source.providerError)
    : '';
  return {
    ...(status != null ? { providerStatus: status } : {}),
    ...(body ? { providerError: body } : {}),
  };
};

/** Durable at-most-once attempt, NOT guaranteed delivery. A permanent unique claim
 * precedes the provider call. Neither changed recipients nor ambiguous timeouts
 * allow automatic resend. Missing capability does not consume an attempt.
 * Caller supplies a stable ID for the notification, including a saved report run.
 */
export async function deliverEmailOnce({ store, kind, id, to, enabled, configured, sendEmail, message = {}, clock = Date.now, provider = 'SendGrid' }) {
  if (!enabled || !configured || typeof sendEmail !== 'function') return { status: 'skipped', reason: 'disabled_or_not_configured' };
  const recipient = normalizeRecipient(to);
  if (!KINDS.has(kind) || typeof id !== 'string' || !id.trim() || id.length > 200 || !recipient) return { status: 'rejected', reason: 'invalid_notification' };
  const key = `email-notification:${kind}:${id}`;
  const record = { status: 'attempting', kind, recordId: id, recipientHash: createHash('sha256').update(recipient).digest('hex'), provider, at: clock(), delivery: 'not_confirmed' };
  try {
    const rows = await store.db.query('insert into bob.kv(key,value,expires) values($1,$2::jsonb,null) on conflict (key) do nothing returning key', [key, JSON.stringify(record)]);
    if (!rows.length) {
      let prior = null;
      try { prior = await store.kvGet(key); } catch {}
      return { status: 'already_attempted', prior };
    }
  } catch { return { status: 'failed_or_uncertain', reason: 'claim_failed', delivery: 'not_confirmed' }; }
  let result;
  try {
    const response = await sendEmail({ ...message, to: recipient });
    result = response?.rejected === true
      ? { ...record, status: 'rejected', reason: 'provider_rejected', ...providerDetail(response) }
      : response?.status === 'accepted'
        ? { ...record, status: 'accepted', messageId: response?.messageId || response?.id || null, ...providerDetail(response) }
        : { ...record, status: 'failed_or_uncertain', reason: 'invalid_provider_response', ...providerDetail(response) };
  } catch (error) {
    result = { ...record, status: (error?.rejected === true || (error?.code === 'SENDGRID_REJECTED' || error?.code === 'GMAIL_REJECTED') && error?.uncertain === false) ? 'rejected' : 'failed_or_uncertain', reason: (error?.rejected === true || (error?.code === 'SENDGRID_REJECTED' || error?.code === 'GMAIL_REJECTED') && error?.uncertain === false) ? 'provider_rejected' : 'provider_request_failed', ...providerDetail(error) };
  }
  // Never clear the permanent claim or roll back booking. Provider HTTP status and a
  // short error-body summary are stored so a rejected send can be diagnosed.
  try { await store.kvSet(key, result); } catch {}
  try { await store.log(`email_notification.${result.status}`, { kind, recordId: id, provider, status: result.status, delivery: result.delivery, ...(result.providerStatus != null ? { providerStatus: result.providerStatus } : {}), ...(result.providerError ? { providerError: result.providerError } : {}) }, { level: result.status === 'accepted' ? 'info' : 'warning' }); } catch {}
  return result;
}

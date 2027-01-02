import { createHash, randomUUID } from 'node:crypto';
import { inOtherAccount } from './jobber-account.mjs';
import { sanitizeDiagnostic } from './integration-status.mjs';

/** Attempting claims older than this are treated as unconfirmed and listed for admin review. */
export const UNCONFIRMED_EMAIL_STALE_MS = 15 * 60_000;

export const UNCONFIRMED_EMAIL_KINDS = Object.freeze([
  'booking_cancelled',
  'booking_rescheduled',
  'booking_completed',
  'booking_invoiced',
]);

const KIND_SET = new Set(UNCONFIRMED_EMAIL_KINDS);
const BLOCKED_RECIPIENTS = new Set(['sethandcasey@outlook.com']);
const KEY_PREFIX = 'email-notification:';

const httpError = (status, message, extra) => Object.assign(new Error(message), { status, extra });
const alreadyHandled = () => httpError(409, 'This email was already handled.', { code: 'ALREADY_HANDLED' });
const missing = () => httpError(404, 'Unconfirmed email not found.');

export function maskRecipient(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return '***';
  if (text.includes('@')) {
    const [local, domain = ''] = text.toLowerCase().split('@');
    const domainParts = domain.split('.');
    const tld = domainParts.length > 1 ? domainParts.pop() : '';
    const host = domainParts.join('.') || domain;
    const maskedLocal = `${local.slice(0, 1) || '*'}***`;
    const maskedHost = `${host.slice(0, 1) || '*'}***`;
    return tld ? `${maskedLocal}@${maskedHost}.${tld}` : `${maskedLocal}@${maskedHost}`;
  }
  const digits = text.replace(/\D/g, '');
  if (digits.length >= 4) return `***-***-${digits.slice(-4)}`;
  return '***';
}

const SECRET_KEY = '(?:api[_-]?key|apikey|password|passwd|pass|secret|token|key|[A-Za-z][A-Za-z0-9_]*_(?:PASS|PASSWORD|SECRET|TOKEN|KEY))';
const AUTH_SCHEME = '(?:Basic|Bearer|Digest|Token|NTLM|Negotiate|[A-Za-z][A-Za-z0-9._-]*)';

function redactCredentials(text) {
  const quoted = (quote) => `${quote}(?:\\\\.|[^${quote}\\\\])*${quote}`;
  return text
    .replace(new RegExp(`\\b(Authorization)\\s*:\\s*(${AUTH_SCHEME})\\s+([^\\r\\n]+)`, 'gi'), '$1: $2 [redacted]')
    .replace(/\b(Basic|Bearer|Digest|Token|NTLM|Negotiate)\s+[A-Za-z0-9+/=._~-]+/gi, '$1 [redacted]')
    .replace(new RegExp(`"(${SECRET_KEY})"\\s*:\\s*${quoted('"')}`, 'gi'), '"$1":"[redacted]"')
    .replace(new RegExp(`'(${SECRET_KEY})'\\s*:\\s*${quoted("'")}`, 'gi'), "'$1':'[redacted]'")
    .replace(new RegExp(`\\b(${SECRET_KEY})\\s*=\\s*${quoted('"')}`, 'gi'), '$1="[redacted]"')
    .replace(new RegExp(`\\b(${SECRET_KEY})\\s*=\\s*${quoted("'")}`, 'gi'), "$1='[redacted]'")
    .replace(new RegExp(`\\b(${SECRET_KEY})\\s*=\\s*(?!["'])[^\\r\\n]+`, 'gi'), '$1=[redacted]')
    .replace(new RegExp(`\\b(${SECRET_KEY})\\s*:\\s*(?:${quoted('"')}|${quoted("'")})`, 'gi'), '$1: [redacted]')
    .replace(new RegExp(`\\b(${SECRET_KEY})\\s*:\\s*(?!["'])[^\\r\\n]+`, 'gi'), '$1: [redacted]');
}

export function sanitizeEmailError(value) {
  let text = sanitizeDiagnostic(value);
  text = text.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[address]');
  text = text.split(/\r?\n/).map((line) => redactCredentials(line)).join('\n');
  text = text.replace(/"[^"\r\n]*"@[^\s,;]+/g, '[email]');
  text = text.replace(/\b[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@\[[^\]\s]+\]/gi, '[email]');
  text = text.replace(/[\p{L}\p{N}._%+-]+%40[\p{L}\p{N}.-]+\.[\p{L}]{2,}/giu, '[email]');
  text = text.replace(/[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.[\p{L}]{2,}/giu, '[email]');
  text = text.replace(/\b(?:SG|sk|rk|pk)[._-][A-Za-z0-9._-]{8,}\b/g, '[redacted]');
  text = text.replace(/(?:\+?1[\s.-]?)?(?:\(?\d{3}\)?[\s.-]?)\d{3}[\s.-]?\d{4}\b/g, (match) => {
    const digits = match.replace(/\D/g, '');
    return digits.length >= 10 ? `***-***-${digits.slice(-4)}` : match;
  });
  return text.replace(/\s+/g, ' ').trim().slice(0, 300);
}

function recordedAccountId(appointment) {
  return typeof appointment?.jobber?.accountId === 'string' ? appointment.jobber.accountId.trim() : '';
}

function notInAccounts(appointment) {
  const list = appointment?.jobber?.notInAccounts;
  return Array.isArray(list) ? list.filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim()) : [];
}

/** One tenant rule for list, resend, and handle. Connected accounts hide other Jobber accounts
 * and rows marked not in the connected account. Disconnected, last-bound and unmarked rows stay in scope. */
export function unconfirmedEmailInScope(appointment, scope) {
  const recorded = recordedAccountId(appointment);
  const excluded = notInAccounts(appointment);
  if (scope?.id) {
    if (excluded.includes(scope.id)) return false;
    return !inOtherAccount(appointment, scope);
  }
  const lastBoundId = typeof scope?.lastBoundId === 'string' ? scope.lastBoundId.trim() : '';
  if (lastBoundId) {
    if (recorded) return recorded === lastBoundId;
    return !excluded.includes(lastBoundId);
  }
  return !recorded && excluded.length === 0;
}

function parseClaimKey(key) {
  if (typeof key !== 'string' || !key.startsWith(KEY_PREFIX) || key.length > 280) return null;
  const rest = key.slice(KEY_PREFIX.length);
  const split = rest.indexOf(':');
  if (split < 1) return null;
  const kind = rest.slice(0, split);
  const recordId = rest.slice(split + 1);
  if (!KIND_SET.has(kind) || !recordId) return null;
  return { kind, recordId, key };
}

function appointmentIdFromRecord(kind, recordId) {
  if (kind === 'booking_cancelled' || kind === 'booking_completed') return recordId;
  const cut = recordId.indexOf(':');
  return cut > 0 ? recordId.slice(0, cut) : recordId;
}

function claimTime(claim) {
  const first = Number(claim?.firstAttemptAt);
  if (Number.isFinite(first)) return first;
  const at = Number(claim?.at);
  return Number.isFinite(at) ? at : null;
}

function isHandled(claim) {
  return Boolean(claim?.handled_at) || claim?.status === 'handled';
}

export function isUnconfirmedClaim(claim, now, staleMs = UNCONFIRMED_EMAIL_STALE_MS) {
  if (!claim || isHandled(claim) || claim.status === 'accepted') return false;
  if (claim.status === 'failed_or_uncertain') return true;
  if (claim.status !== 'attempting') return false;
  const at = Number(claim.at);
  return Number.isFinite(at) && now - at > staleMs;
}

function lastError(claim) {
  const raw = claim?.lastError || claim?.providerError || claim?.reason || '';
  return raw ? sanitizeEmailError(raw) : '';
}

function arizona(value) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Phoenix', dateStyle: 'medium', timeStyle: 'short',
  }).format(new Date(value));
}

function jobLink(appointment) {
  return appointment?.jobber?.webUri || (appointment?.jobber?.jobNumber != null
    ? `https://secure.getjobber.com/work_orders/${appointment.jobber.jobNumber}` : null);
}

function rebuildMessage(kind, appointment) {
  const customer = appointment.customerName || 'Customer';
  const jobNumber = appointment.jobber?.jobNumber ?? 'unknown';
  const link = jobLink(appointment);
  const linkLine = link ? `Jobber: ${link}` : null;
  if (kind === 'booking_cancelled') {
    const date = arizona(appointment.scheduledAt);
    return {
      subject: 'ChatDaddy booking cancelled in Jobber',
      text: [
        `Jobber cancelled ChatDaddy booking ${appointment.id}.`,
        `Customer: ${customer}`,
        `Service: ${appointment.package || ''}`,
        `Original appointment: ${date} (Arizona time).`,
        'You can see the cancellation and commission adjustment in the Billing tab.',
      ].join('\n'),
    };
  }
  if (kind === 'booking_rescheduled') {
    const start = Date.parse(appointment.jobberStatus?.rescheduledTo || appointment.scheduledAt);
    const end = start + (appointment.durationMins || 0) * 60_000;
    const previousStart = Date.parse(appointment.jobberStatus?.rescheduledFrom || appointment.scheduledAt);
    const previousEnd = previousStart + (appointment.durationMins || 0) * 60_000;
    return {
      subject: 'ChatDaddy booking rescheduled in Jobber',
      text: [
        `Jobber rescheduled ChatDaddy booking ${appointment.id}.`,
        `Customer: ${customer}`,
        `Job number: ${jobNumber}`,
        Number.isFinite(previousStart) ? `Previous appointment: ${arizona(previousStart)} – ${arizona(previousEnd)} (Arizona time).` : null,
        Number.isFinite(start) ? `New appointment: ${arizona(start)} – ${arizona(end)} (Arizona time).` : null,
        linkLine,
      ].filter(Boolean).join('\n'),
    };
  }
  if (kind === 'booking_completed') {
    return {
      subject: 'ChatDaddy booking completed in Jobber',
      text: [
        `Jobber completed ChatDaddy booking ${appointment.id}.`,
        `Customer: ${customer}`,
        `Job number: ${jobNumber}`,
        appointment.jobberStatus?.completedAt ? `Completed: ${arizona(appointment.jobberStatus.completedAt)} (Arizona time).` : null,
        linkLine,
      ].filter(Boolean).join('\n'),
    };
  }
  return {
    subject: 'ChatDaddy booking invoiced in Jobber',
    text: [
      `Jobber invoiced ChatDaddy booking ${appointment.id}.`,
      `Customer: ${customer}`,
      `Job number: ${jobNumber}`,
      appointment.jobberStatus?.invoiceNumber ? `Invoice: ${appointment.jobberStatus.invoiceNumber}` : null,
      appointment.jobberStatus?.invoicedOn ? `Invoiced on: ${appointment.jobberStatus.invoicedOn} (Arizona date).` : null,
      Number.isSafeInteger(appointment.jobberStatus?.invoiceTotalCents)
        ? `Amount: $${(appointment.jobberStatus.invoiceTotalCents / 100).toFixed(2)}.`
        : 'Amount: check the invoice split in Jobber.',
      appointment.jobberStatus?.invoiceStatus ? `Invoice status: ${appointment.jobberStatus.invoiceStatus}.` : null,
      linkLine,
    ].filter(Boolean).join('\n'),
  };
}

export function createUnconfirmedEmails({
  store,
  jobber,
  sendgrid,
  env = process.env,
  clock = Date.now,
  staleMs = UNCONFIRMED_EMAIL_STALE_MS,
} = {}) {
  const providerName = () => String(env.BOOKING_EMAIL_PROVIDER || '').trim().toLowerCase() === 'gmail' ? 'Gmail' : 'SendGrid';

  async function currentAccount() {
    try { return (await jobber?.connectedAccount?.()) || null; } catch { return null; }
  }

  async function scopeAccount() {
    const connected = await currentAccount();
    if (connected?.id) return { id: connected.id };
    try {
      const saved = await store.kvGet('jobber:account');
      const lastBoundId = typeof saved?.id === 'string' ? saved.id.trim() : '';
      return { id: null, lastBoundId: lastBoundId || null };
    } catch {
      return { id: null, lastBoundId: null };
    }
  }

  async function ownerRecipient() {
    const [master] = await store.db.query("select email from bob.auth_users where role='master' and status='active' limit 1");
    const email = typeof master?.email === 'string' ? master.email.trim().toLowerCase() : '';
    if (!email || BLOCKED_RECIPIENTS.has(email)) return null;
    return email;
  }

  async function loadScopedClaim(key) {
    const parsed = parseClaimKey(key);
    if (!parsed) throw missing();
    const claim = await store.kvGet(parsed.key);
    if (!claim) throw missing();
    const appointmentId = appointmentIdFromRecord(parsed.kind, claim.recordId || parsed.recordId);
    const appointment = await store.appointment(appointmentId);
    if (!appointment || appointment.source !== 'ai_bot') throw missing();
    const account = await scopeAccount();
    if (!unconfirmedEmailInScope(appointment, account)) throw missing();
    return { parsed, claim, appointment, appointmentId };
  }

  function publicRow(key, claim, appointment, recipient) {
    const parsed = parseClaimKey(key);
    const jobNumber = appointment?.jobber?.jobNumber;
    return {
      id: key,
      recipient: maskRecipient(recipient),
      emailType: parsed?.kind || claim.kind,
      jobReference: [appointment?.id, jobNumber != null ? `Job ${jobNumber}` : null].filter(Boolean).join(' · '),
      provider: claim.provider === 'Gmail' ? 'Gmail' : 'SendGrid',
      firstAttemptAt: claimTime(claim),
      lastError: lastError(claim),
      status: claim.status,
    };
  }

  async function list() {
    const now = clock();
    const account = await scopeAccount();
    const recipient = await ownerRecipient();
    const rows = await store.db.query(
      `select key, value from bob.kv
        where key like 'email-notification:booking_cancelled:%'
           or key like 'email-notification:booking_rescheduled:%'
           or key like 'email-notification:booking_completed:%'
           or key like 'email-notification:booking_invoiced:%'`,
    );
    const items = [];
    for (const row of rows) {
      const claim = row.value;
      if (!isUnconfirmedClaim(claim, now, staleMs)) continue;
      const parsed = parseClaimKey(row.key);
      if (!parsed) continue;
      const appointmentId = appointmentIdFromRecord(parsed.kind, claim.recordId || parsed.recordId);
      const appointment = await store.appointment(appointmentId);
      if (!appointment || appointment.source !== 'ai_bot' || !unconfirmedEmailInScope(appointment, account)) continue;
      items.push(publicRow(row.key, claim, appointment, recipient));
    }
    items.sort((a, b) => (a.firstAttemptAt || 0) - (b.firstAttemptAt || 0) || a.id.localeCompare(b.id));
    return { items, staleMs };
  }

  async function claimForAction(key, nextValue) {
    const staleBefore = clock() - staleMs;
    const updated = await store.db.query(
      `update bob.kv
          set value = $2::jsonb
        where key = $1
          and coalesce(value->>'handled_at','') = ''
          and coalesce(value->>'status','') <> 'accepted'
          and coalesce(value->>'status','') <> 'handled'
          and (
            value->>'status' = 'failed_or_uncertain'
            or (
              value->>'status' = 'attempting'
              and coalesce((value->>'at')::bigint, 0) <= $3
            )
          )
        returning value`,
      [key, JSON.stringify(nextValue), staleBefore],
    );
    return updated[0]?.value || null;
  }

  async function resend(key, actorId) {
    const { parsed, claim, appointment } = await loadScopedClaim(key);
    if (isHandled(claim) || claim.status === 'accepted' || !isUnconfirmedClaim(claim, clock(), staleMs)) throw alreadyHandled();
    const recipient = await ownerRecipient();
    if (!recipient) throw httpError(503, 'The owner email recipient is not available.');
    const config = await store.config();
    const providerReady = ['sendgrid', 'gmail'].includes(String(env.BOOKING_EMAIL_PROVIDER || '').trim().toLowerCase())
      && Boolean(sendgrid?.configured) && config.integrations?.email !== false;
    if (!providerReady) throw httpError(503, 'Email is disabled or not configured.');

    const owner = randomUUID();
    const startedAt = clock();
    const next = {
      ...claim,
      status: 'attempting',
      owner,
      sendStarted: true,
      at: startedAt,
      firstAttemptAt: claimTime(claim) ?? startedAt,
      provider: providerName(),
      recipientHash: createHash('sha256').update(recipient).digest('hex'),
      delivery: 'not_confirmed',
      resend: true,
    };
    const won = await claimForAction(parsed.key, next);
    if (!won) throw alreadyHandled();

    let result;
    try {
      const response = await sendgrid.sendEmail(recipient, rebuildMessage(parsed.kind, appointment));
      result = response?.status === 'accepted'
        ? { ...next, status: 'accepted', messageId: response?.messageId || response?.id || null, resent_by: actorId, resent_at: clock() }
        : { ...next, status: 'failed_or_uncertain', reason: 'invalid_provider_response', lastError: sanitizeEmailError('Provider did not accept the email.') };
    } catch (error) {
      result = {
        ...next,
        status: 'failed_or_uncertain',
        reason: 'provider_request_failed',
        lastError: sanitizeEmailError(error?.message || 'Provider request failed.'),
        providerError: sanitizeEmailError(error?.message || 'Provider request failed.'),
      };
    }

    const saved = await store.db.query(
      `update bob.kv set value = $2::jsonb
        where key = $1 and value->>'owner' = $3 and coalesce(value->>'handled_at','') = ''
        returning value`,
      [parsed.key, JSON.stringify(result), owner],
    );
    if (!saved.length) throw alreadyHandled();

    if (result.status === 'accepted') {
      await store.audit('unconfirmed_email.resent', parsed.key);
      try {
        await store.log('email_notification.accepted', {
          kind: parsed.kind, recordId: parsed.recordId, provider: result.provider, status: 'accepted', delivery: 'not_confirmed', resent: true,
        });
      } catch {}
      if (parsed.kind === 'booking_cancelled') {
        await store.db.query(
          `update bob.appointments set data=jsonb_set(data,'{cancellationEmailStatus}',to_jsonb($2::text))
            where id=$1 and data->>'cancellationSource'='jobber'`,
          [appointment.id, 'accepted'],
        );
      }
      return { id: parsed.key, resent: true, status: 'accepted' };
    }

    try {
      await store.log('email_notification.failed_or_uncertain', {
        kind: parsed.kind, recordId: parsed.recordId, provider: result.provider, status: 'failed_or_uncertain',
        delivery: 'not_confirmed', resent: true, providerError: result.lastError,
      }, { level: 'warning' });
    } catch {}
    return { id: parsed.key, resent: false, status: 'failed_or_uncertain', error: result.lastError };
  }

  async function handle(key, actorId) {
    const { parsed, claim } = await loadScopedClaim(key);
    if (isHandled(claim)) return { id: parsed.key, handled: true, already: true };
    if (claim.status === 'accepted' || !isUnconfirmedClaim(claim, clock(), staleMs)) throw alreadyHandled();
    const next = {
      ...claim,
      status: 'handled',
      handled_by: actorId,
      handled_at: clock(),
    };
    const won = await claimForAction(parsed.key, next);
    if (!won) {
      const latest = await store.kvGet(parsed.key);
      if (isHandled(latest)) return { id: parsed.key, handled: true, already: true };
      throw alreadyHandled();
    }
    await store.audit('unconfirmed_email.handled', parsed.key);
    return { id: parsed.key, handled: true, already: false };
  }

  return { list, resend, handle };
}

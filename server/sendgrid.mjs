// Server-only ordinary appointment email. Twilio Verify's OTP template is separate.
// Provider selection and current tenant switches belong to app/runtime.
import { reportProviderUsage } from './provider-usage.mjs';
import { currentMaintenanceDeadline } from './maintenance.mjs';
export const mailbox = value => typeof value === 'string' && value.length <= 254 && /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?\.[a-zA-Z]{2,}$/.test(value);
const failure = (code, message, uncertain = false) => Object.assign(new Error(message), { code, uncertain });
const summarizeProviderBody = (text, key) => {
  let summary = String(text || '').replace(/\s+/g, ' ').trim();
  if (key) summary = summary.split(key).join('[redacted]');
  summary = summary
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/\bSG\.[A-Za-z0-9._-]{10,}\b/g, '[redacted]')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/g, '[address]')
    .replace(/[A-Za-z0-9_.-]{32,}/g, '[hidden]');
  return summary.slice(0, 300);
};

export function createSendGrid({ env = process.env, fetchImpl = fetch, recordUsage } = {}) {
  const key = String(env.SENDGRID_API_KEY || '').trim();
  const from = String(env.SENDGRID_FROM_EMAIL || '').trim();
  const name = String(env.SENDGRID_FROM_NAME || '').trim();
  // This flag is operator attestation, not proof obtained from SendGrid.
  const configured = Boolean(key && !/[\r\n]/.test(key) && mailbox(from) && name.length <= 200 && !/[\x00-\x1f\x7f]/.test(name) && env.SENDGRID_SENDER_VERIFIED === 'true');

  async function sendEmail(to, { subject, html, text, reportCsv, signal } = {}) {
    if (!configured) throw failure('SENDGRID_NOT_CONFIGURED', 'A verified email sender is not configured.');
    const content = [];
    if (typeof text === 'string' && text.trim()) content.push({ type: 'text/plain', value: text });
    if (typeof html === 'string' && html.trim()) content.push({ type: 'text/html', value: html });
    if (!mailbox(to) || typeof subject !== 'string' || !subject.trim() || subject.length > 998 || /[\x00-\x1f\x7f]/.test(subject) || !content.length || content.some(c => c.value.length > 200_000) || (html != null && typeof html !== 'string') || (text != null && typeof text !== 'string')) {
      throw failure('INVALID_EMAIL', 'A valid recipient, subject and email body are required.');
    }
    let attachments;
    if (reportCsv !== undefined) {
      if (!/^ChatDaddy-\d{4}-\d\d-\d\d-to-\d{4}-\d\d-\d\d\.csv$/.test(reportCsv?.filename) ||
          typeof reportCsv.content !== 'string' || !reportCsv.content || Buffer.byteLength(reportCsv.content) > 5_000_000) {
        throw failure('INVALID_EMAIL', 'Invalid report attachment.');
      }
      attachments = [{ filename: reportCsv.filename, type: 'text/csv', disposition: 'attachment',
        content: Buffer.from(reportCsv.content, 'utf8').toString('base64') }];
    }
    let response;
    try {
      response = await fetchImpl('https://api.sendgrid.com/v3/mail/send', {
        method: 'POST', redirect: 'error',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ personalizations: [{ to: [{ email: to }] }], from: { email: from, ...(name ? { name } : {}) }, subject, content, attachments }),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000),
      });
    } catch {
      // A timeout or interrupted response may have occurred after acceptance.
      throw failure('SENDGRID_UNCERTAIN', 'Email acceptance could not be confirmed. Do not automatically retry.', true);
    }
    if (response?.status !== 202) {
      let bodySummary = '';
      try { bodySummary = summarizeProviderBody(await response.text(), key); } catch { /* HTTP status is enough if the body cannot be read. */ }
      const error = response?.status >= 400 && response.status < 500
        ? failure('SENDGRID_REJECTED', 'The email provider rejected this request.')
        : failure('SENDGRID_UNCERTAIN', 'Email acceptance could not be confirmed. Do not automatically retry.', true);
      error.httpStatus = Number.isInteger(response?.status) ? response.status : null;
      if (bodySummary) error.bodySummary = bodySummary;
      throw error;
    }
    // Do not parse error bodies or expose provider-echoed credentials/payload.
    let messageId = null;
    try {
      const candidate = response.headers?.get('x-message-id');
      if (typeof candidate === 'string' && /^[A-Za-z0-9._-]{1,256}$/.test(candidate) && !candidate.includes(key)) messageId = candidate;
    } catch { /* Accepted delivery is not undone by missing tracking metadata. */ }
    // The API accepts one recipient per request here. Subscription and overage
    // charges are determined by the account's plan and are absent from this response.
    const accepted = { messageId, status: 'accepted', httpStatus: 202 };
    const usage = reportProviderUsage(recordUsage, 'sendgrid', 'email', { requests: 1, emails: 1 });
    const deadline = currentMaintenanceDeadline();
    if (deadline) {
      await Promise.race([usage, new Promise(resolve => {
        if (deadline.expired()) resolve();
        else deadline.signal.addEventListener('abort', resolve, { once: true });
      })]);
    } else await usage;
    return accepted;
  }
  return { configured, sendEmail };
}

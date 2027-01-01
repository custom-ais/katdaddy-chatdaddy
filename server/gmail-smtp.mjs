// Server-only Gmail SMTP sender. Same sendEmail contract as SendGrid so booking
// reports, lifecycle alerts, and client reports do not need per-caller changes.
import nodemailer from 'nodemailer';
import { reportProviderUsage } from './provider-usage.mjs';
import { mailbox } from './sendgrid.mjs';
import { currentMaintenanceDeadline } from './maintenance.mjs';

const failure = (code, message, uncertain = false) => Object.assign(new Error(message), { code, uncertain });
const appPassword = (value) => String(value || '').replace(/\s+/g, '');
const summarizeProviderBody = (text, secrets = []) => {
  let summary = String(text || '').replace(/\s+/g, ' ').trim();
  for (const secret of secrets) {
    if (secret) summary = summary.split(secret).join('[redacted]');
  }
  summary = summary
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/g, '[address]')
    .replace(/[A-Za-z0-9_.-]{32,}/g, '[hidden]');
  return summary.slice(0, 300);
};

export function createGmailSmtp({ env = process.env, recordUsage, createTransport, timeoutMs = 10_000 } = {}) {
  const user = String(env.GMAIL_SMTP_USER || '').trim();
  const pass = appPassword(env.GMAIL_SMTP_APP_PASSWORD);
  const from = String(env.GMAIL_FROM_EMAIL || user).trim();
  const name = String(env.GMAIL_FROM_NAME || '').trim();
  const configured = Boolean(
    mailbox(user) && /^[A-Za-z0-9]{16}$/.test(pass) && mailbox(from)
    && name.length <= 200 && !/[\x00-\x1f\x7f]/.test(name),
  );

  const transportFactory = createTransport || ((options) => nodemailer.createTransport(options));

  async function sendEmail(to, { subject, html, text, reportCsv, signal } = {}) {
    if (!configured) throw failure('GMAIL_NOT_CONFIGURED', 'A Gmail SMTP sender is not configured.');
    const content = [];
    if (typeof text === 'string' && text.trim()) content.push(text);
    if (typeof html === 'string' && html.trim()) content.push(html);
    if (!mailbox(to) || typeof subject !== 'string' || !subject.trim() || subject.length > 998 || /[\x00-\x1f\x7f]/.test(subject) || !content.length || content.some(c => c.length > 200_000) || (html != null && typeof html !== 'string') || (text != null && typeof text !== 'string')) {
      throw failure('INVALID_EMAIL', 'A valid recipient, subject and email body are required.');
    }
    let attachments;
    if (reportCsv !== undefined) {
      if (!/^ChatDaddy-\d{4}-\d\d-\d\d-to-\d{4}-\d\d-\d\d\.csv$/.test(reportCsv?.filename) ||
          typeof reportCsv.content !== 'string' || !reportCsv.content || Buffer.byteLength(reportCsv.content) > 5_000_000) {
        throw failure('INVALID_EMAIL', 'Invalid report attachment.');
      }
      attachments = [{ filename: reportCsv.filename, content: reportCsv.content, contentType: 'text/csv' }];
    }

    const transporter = transportFactory({
      host: 'smtp.gmail.com',
      port: 465,
      secure: true,
      auth: { user, pass },
      connectionTimeout: timeoutMs,
      greetingTimeout: timeoutMs,
      socketTimeout: timeoutMs,
    });

    let info;
    try {
      const sending = transporter.sendMail({
        from: name ? { name, address: from } : from,
        to,
        subject,
        text: typeof text === 'string' ? text : undefined,
        html: typeof html === 'string' ? html : undefined,
        attachments,
      });
      info = signal
        ? await Promise.race([
          sending,
          new Promise((_, reject) => {
            const fail = () => reject(Object.assign(new Error('Maintenance deadline reached.'), { code: 'MAINTENANCE_DEADLINE' }));
            if (signal.aborted) fail();
            else signal.addEventListener('abort', fail, { once: true });
          }),
        ])
        : await sending;
    } catch (cause) {
      const code = Number(cause?.responseCode);
      const summary = summarizeProviderBody(cause?.response || cause?.message || '', [pass, user]);
      const authFailed = code === 535 || code === 534 || code === 530 || cause?.code === 'EAUTH';
      const rejected = authFailed || (Number.isInteger(code) && code >= 500 && code < 600);
      const error = rejected
        ? failure('GMAIL_REJECTED', authFailed ? 'Gmail rejected the SMTP authorization grant.' : 'The email provider rejected this request.')
        : failure('GMAIL_UNCERTAIN', 'Email acceptance could not be confirmed. Do not automatically retry.', true);
      error.httpStatus = Number.isInteger(code) ? code : (authFailed ? 535 : null);
      error.rejected = rejected;
      if (summary) error.bodySummary = summary;
      throw error;
    } finally {
      try { transporter.close?.(); } catch { /* Closing the SMTP session must not undo a send. */ }
    }

    const accepted = Array.isArray(info?.accepted) ? info.accepted.length > 0 : Boolean(info?.messageId || info?.response);
    if (!accepted && info?.rejected?.length) {
      const error = failure('GMAIL_REJECTED', 'The email provider rejected this request.');
      error.httpStatus = 550;
      error.rejected = true;
      const summary = summarizeProviderBody(info.response || '', [pass, user]);
      if (summary) error.bodySummary = summary;
      throw error;
    }

    let messageId = null;
    const candidate = typeof info?.messageId === 'string' ? info.messageId.replace(/^<|>$/g, '') : '';
    if (/^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]{1,200}$/.test(candidate) && !candidate.includes(pass)) messageId = candidate;
    const acceptedResult = { messageId, status: 'accepted', httpStatus: 250 };
    const usage = reportProviderUsage(recordUsage, 'gmail', 'email', { requests: 1, emails: 1 });
    const deadline = currentMaintenanceDeadline();
    if (deadline) {
      await Promise.race([usage, new Promise(resolve => {
        if (deadline.expired()) resolve();
        else deadline.signal.addEventListener('abort', resolve, { once: true });
      })]);
    } else await usage;
    return acceptedResult;
  }

  return { configured, sendEmail, provider: 'Gmail' };
}

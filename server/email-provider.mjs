// Selects the ChatDaddy appointment-email transport. Callers keep using sendEmail;
// BOOKING_EMAIL_PROVIDER chooses SendGrid or Gmail SMTP.
import { createSendGrid } from './sendgrid.mjs';
import { createGmailSmtp } from './gmail-smtp.mjs';

export function selectedEmailProvider(env = process.env) {
  const value = String(env?.BOOKING_EMAIL_PROVIDER || '').trim().toLowerCase();
  return value === 'gmail' || value === 'sendgrid' ? value : '';
}

export function emailProviderLabel(env = process.env) {
  const selected = selectedEmailProvider(env);
  return selected === 'gmail' ? 'Gmail' : selected === 'sendgrid' ? 'SendGrid' : 'Email';
}

export function createEmailProvider({ env = process.env, recordUsage, fetchImpl, createTransport } = {}) {
  return selectedEmailProvider(env) === 'gmail'
    ? createGmailSmtp({ env, recordUsage, createTransport })
    : createSendGrid({ env, recordUsage, fetchImpl });
}

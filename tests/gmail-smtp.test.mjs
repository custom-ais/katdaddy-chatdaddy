import test from 'node:test';
import assert from 'node:assert/strict';
import { createGmailSmtp } from '../server/gmail-smtp.mjs';
import { createEmailProvider, selectedEmailProvider } from '../server/email-provider.mjs';
import { harness, contact } from './helpers.mjs';

const env = {
  GMAIL_SMTP_USER: 'bookings@example.com',
  GMAIL_SMTP_APP_PASSWORD: 'abcd efgh ijkl mnop',
  GMAIL_FROM_EMAIL: 'office@example.com',
  GMAIL_FROM_NAME: 'Test Office',
};
const message = { subject: 'Appointment confirmation', text: 'Confirmed details', html: '<p>Confirmed details</p>' };

function transport(sendMail) {
  const calls = [];
  return {
    calls,
    createTransport(options) {
      calls.push(options);
      return { sendMail, close() {} };
    },
  };
}

test('BOOKING_EMAIL_PROVIDER selects Gmail or SendGrid and ignores unknown values', () => {
  assert.equal(selectedEmailProvider({ BOOKING_EMAIL_PROVIDER: 'gmail' }), 'gmail');
  assert.equal(selectedEmailProvider({ BOOKING_EMAIL_PROVIDER: 'sendgrid' }), 'sendgrid');
  assert.equal(selectedEmailProvider({ BOOKING_EMAIL_PROVIDER: '' }), '');
  const gmail = createEmailProvider({ env: { ...env, BOOKING_EMAIL_PROVIDER: 'gmail' }, createTransport: () => ({ sendMail: async () => ({}) }) });
  const sendgrid = createEmailProvider({ env: { BOOKING_EMAIL_PROVIDER: 'sendgrid', SENDGRID_API_KEY: 'k', SENDGRID_FROM_EMAIL: 'office@example.com', SENDGRID_FROM_NAME: 'Office', SENDGRID_SENDER_VERIFIED: 'true' } });
  assert.equal(gmail.configured, true);
  assert.equal(gmail.provider, 'Gmail');
  assert.equal(sendgrid.configured, true);
});

test('strips app-password spaces and sends through smtp.gmail.com:465 with implicit TLS', async () => {
  const fake = transport(async (mail) => {
    assert.equal(mail.to, 'customer@example.com');
    assert.deepEqual(mail.from, { name: 'Test Office', address: 'office@example.com' });
    return { accepted: ['customer@example.com'], messageId: '<msg-1@example.com>', response: '250 2.0.0 OK' };
  });
  const usage = [];
  const p = createGmailSmtp({ env, recordUsage: event => usage.push(event), createTransport: fake.createTransport });
  assert.equal(p.configured, true);
  assert.deepEqual(await p.sendEmail('customer@example.com', message), { messageId: 'msg-1@example.com', status: 'accepted', httpStatus: 250 });
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.calls[0].host, 'smtp.gmail.com');
  assert.equal(fake.calls[0].port, 465);
  assert.equal(fake.calls[0].secure, true);
  assert.equal(fake.calls[0].auth.user, 'bookings@example.com');
  assert.equal(fake.calls[0].auth.pass, 'abcdefghijklmnop');
  assert.deepEqual(usage, [{ provider: 'gmail', operation: 'email', units: { requests: 1, emails: 1 }, estimatedUsd: null }]);
  assert.equal(JSON.stringify(p).includes('abcdefghijklmnop'), false);
});

test('missing Gmail vars leave the sender unconfigured and never open SMTP', async () => {
  for (const change of [{ GMAIL_SMTP_USER: '' }, { GMAIL_SMTP_APP_PASSWORD: '' }, { GMAIL_SMTP_APP_PASSWORD: 'short' }, { GMAIL_FROM_EMAIL: 'bad' }]) {
    const p = createGmailSmtp({ env: { ...env, ...change }, createTransport: () => { throw Error('must not connect'); } });
    assert.equal(p.configured, false);
    await assert.rejects(p.sendEmail('customer@example.com', message), { code: 'GMAIL_NOT_CONFIGURED', uncertain: false });
  }
});

test('SMTP 535 auth failure is a rejected result and scrubs the app password and URLs', async () => {
  let calls = 0;
  const secret = 'abcdefghijklmnop';
  const p = createGmailSmtp({
    env,
    createTransport: () => ({
      async sendMail() {
        calls++;
        throw Object.assign(new Error(`Invalid login ${secret} https://accounts.google.com/`), { code: 'EAUTH', responseCode: 535, response: `535-5.7.8 Username and Password not accepted. ${secret} https://support.google.com/mail/?p=BadCredentials` });
      },
      close() {},
    }),
  });
  await assert.rejects(p.sendEmail('customer@example.com', message), e => e.code === 'GMAIL_REJECTED' && e.uncertain === false && e.httpStatus === 535 && e.rejected === true && !String(e.bodySummary || '').includes(secret) && !String(e.bodySummary || '').includes('://') && !e.message.includes(secret));
  assert.equal(calls, 1);
});

test('SMTP timeouts stay uncertain, are not retried, and do not leak secrets', async () => {
  let calls = 0;
  const p = createGmailSmtp({
    env,
    createTransport: () => ({
      async sendMail() { calls++; throw Object.assign(new Error('abcdefghijklmnop timed out'), { code: 'ETIMEDOUT' }); },
      close() {},
    }),
  });
  await assert.rejects(p.sendEmail('customer@example.com', message), e => e.code === 'GMAIL_UNCERTAIN' && e.uncertain === true && !e.message.includes('abcdefghijklmnop') && !String(e.bodySummary || '').includes('abcdefghijklmnop'));
  assert.equal(calls, 1);
});

test('Gmail booking reports skip as sender_unconfigured when SMTP vars are missing', async (t) => {
  const sendgrid = createGmailSmtp({ env: { GMAIL_SMTP_USER: '', GMAIL_SMTP_APP_PASSWORD: '' }, createTransport: () => { throw Error('must not connect'); } });
  const h = await harness(t, { sendgrid, env: { BOOKING_EMAIL_PROVIDER: 'gmail', BOOKING_REPORT_EMAIL: undefined } });
  const booked = await h.book('cleaning', contact);
  assert.equal(booked.status, 201, JSON.stringify(booked.data));
  const logs = (await h.store.activity({ limit: 100 })).items.filter((item) => item.kind === 'booking_report.result' && item.details?.appointmentId === booked.data.receipt.id);
  assert.equal(logs[0].details.reason, 'sender_unconfigured');
});

test('a configured Gmail provider sends the booking report through the injected mailer', async (t) => {
  const calls = [];
  const sendgrid = {
    configured: true,
    provider: 'Gmail',
    async sendEmail(to, body) { calls.push({ to, ...body }); return { status: 'accepted', messageId: 'gmail-1', httpStatus: 250 }; },
  };
  const h = await harness(t, { sendgrid, env: { BOOKING_EMAIL_PROVIDER: 'gmail', BOOKING_REPORT_EMAIL: undefined } });
  const booked = await h.book('cleaning', { ...contact, email: 'gmail-report@example.test' });
  assert.equal(booked.status, 201, JSON.stringify(booked.data));
  assert.equal(calls.filter((c) => c.to === 'bookings@custom-ais.com').length, 1);
  const kv = await h.store.kvGet(`email-notification:booking_report:${booked.data.receipt.id}`);
  assert.equal(kv.status, 'accepted');
  assert.equal(kv.provider, 'Gmail');
});

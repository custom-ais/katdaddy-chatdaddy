import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createAdminAuth } from '../server/admin-auth.mjs';
import { harness } from './helpers.mjs';
import {
  UNCONFIRMED_EMAIL_STALE_MS,
  maskRecipient,
  sanitizeEmailError,
} from '../server/unconfirmed-emails.mjs';

const password = 'Synthetic-local-account-password-2026';
const ownerEmail = 'owner@example.test';
const kinds = ['booking_cancelled', 'booking_rescheduled', 'booking_completed', 'booking_invoiced'];

function mailer({ fail = false } = {}) {
  const messages = [];
  return {
    configured: true,
    messages,
    async sendEmail(to, message) {
      messages.push({ to, subject: message?.subject, text: message?.text });
      if (fail) {
        const error = new Error('provider timeout https://api.sendgrid.com/v3/mail/send?api_key=SG.secret-token Bearer abc.def.ghi');
        error.code = 'SENDGRID_UNCERTAIN';
        error.uncertain = true;
        throw error;
      }
      return { status: 'accepted', messageId: 'mail-' + messages.length };
    },
  };
}

async function masterSession(h) {
  await h.login();
  const auth = createAdminAuth({ store: h.store, clock: h.store.clock });
  const claim = await auth.prepareOwnerBootstrap({ email: ownerEmail, name: 'Synthetic Owner' });
  assert.equal((await h.call('/api/admin/owner-bootstrap/accept', { method: 'POST', body: { token: claim.token, password } })).status, 200);
  const login = await h.call('/api/admin/login', { method: 'POST', body: { email: ownerEmail, password } });
  await auth.activateNamedMode({ ownerId: claim.user.id });
  const invite = await h.call('/api/admin/users/invite', {
    method: 'POST', cookie: login.cookie,
    body: { email: 'staff@example.test', name: 'Synthetic Staff', permissions: ['appointments.view', 'finance.view'] },
  });
  assert.equal(invite.status, 201);
  assert.equal((await h.call('/api/admin/invite/accept', { method: 'POST', body: { token: invite.data.token, password } })).status, 200);
  const member = await h.call('/api/admin/login', { method: 'POST', body: { email: 'staff@example.test', password } });
  return { master: login.cookie, member: member.cookie, ownerId: claim.user.id };
}

async function seedAppointment(h, { id, accountId = 'ACCOUNT-A', notInAccounts, status = 'cancelled' } = {}) {
  await h.store.insertAppointment({
    id,
    source: 'ai_bot',
    status,
    customerName: 'Household Customer',
    phone: '+16235550199',
    email: 'household@example.test',
    address: '100 Private St',
    city: 'Buckeye',
    zip: '85326',
    technicianId: 'tech-ryan',
    technicianName: 'Ryan',
    scheduledAt: '2026-09-23T18:00:00Z',
    durationMins: 60,
    createdAt: '2026-09-21T20:00:00Z',
    package: 'Premium 1-2-3',
    cancellationSource: status === 'cancelled' ? 'jobber' : undefined,
    cancellationEmailStatus: status === 'cancelled' ? 'failed_or_uncertain' : undefined,
    jobber: {
      ...(accountId ? { accountId } : {}),
      ...(notInAccounts ? { notInAccounts } : {}),
      jobId: 'JOB-' + id,
      jobNumber: 4411,
      visitId: 'VIS-' + id,
    },
    revision: 1,
  });
}

function claimKey(kind, recordId) {
  return `email-notification:${kind}:${recordId}`;
}

async function putClaim(h, { kind, recordId, status, at, extra = {} }) {
  const value = {
    status,
    owner: 'worker-1',
    sendStarted: true,
    kind,
    recordId,
    recipientHash: createHash('sha256').update(ownerEmail).digest('hex'),
    provider: extra.provider || 'SendGrid',
    at,
    firstAttemptAt: extra.firstAttemptAt ?? at,
    delivery: 'not_confirmed',
    ...extra,
  };
  await h.store.kvSet(claimKey(kind, recordId), value);
  return value;
}

async function setup(t, { fail = false } = {}) {
  const sendgrid = mailer({ fail });
  const h = await harness(t, {
    sendgrid,
    env: { BOOKING_EMAIL_PROVIDER: 'sendgrid', SENDGRID_API_KEY: 'fake', SENDGRID_FROM_EMAIL: 'office@example.test', SENDGRID_SENDER_VERIFIED: 'true' },
  });
  const session = await masterSession(h);
  return { ...h, sendgrid, ...session };
}

function listedIds(data) {
  return (data.items || []).map((row) => row.id);
}

test('stale threshold is one named 15-minute constant', () => {
  assert.equal(UNCONFIRMED_EMAIL_STALE_MS, 15 * 60_000);
});

test('recipient masking and error sanitizing hide secrets and full addresses', () => {
  assert.equal(maskRecipient('jordan@dryervent.example'), 'j***@d***.example');
  assert.equal(maskRecipient('+16235551234'), '***-***-1234');
  const cleaned = sanitizeEmailError('timeout https://user:pass@api.sendgrid.com/v3/mail/send?api_key=SG.secret Bearer tok_live_abc owner@example.test');
  assert.doesNotMatch(cleaned, /SG\.secret|tok_live_abc|user:pass|owner@example\.test|api_key=/);
  assert.doesNotMatch(cleaned, /https:\/\//);
});

test('error sanitizer masks phone numbers', () => {
  for (const sample of ['+1 602-555-1234', '(602) 555-1234', '6025551234']) {
    const cleaned = sanitizeEmailError(`provider failed for ${sample}`);
    assert.match(cleaned, /\*\*\*-\*\*\*-1234/);
    assert.doesNotMatch(cleaned, /602/);
  }
});

test('failed_or_uncertain lifecycle and cancellation claims are listed with masked columns', async (t) => {
  const h = await setup(t);
  await seedAppointment(h, { id: 'DVS-FAIL-1' });
  await putClaim(h, {
    kind: 'booking_cancelled',
    recordId: 'DVS-FAIL-1',
    status: 'failed_or_uncertain',
    at: h.now() - 60_000,
    extra: { providerError: 'SendGrid 503 https://api.sendgrid.com/v3/mail/send?api_key=SG.leaked', providerStatus: 503 },
  });
  const listed = await h.call('/api/admin/unconfirmed-emails', { cookie: h.master });
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  assert.equal(listed.data.items.length, 1);
  const row = listed.data.items[0];
  assert.equal(row.recipient, 'o***@e***.test');
  assert.equal(row.emailType, 'booking_cancelled');
  assert.match(row.jobReference, /DVS-FAIL-1/);
  assert.equal(row.provider, 'SendGrid');
  assert.equal(row.firstAttemptAt, h.now() - 60_000);
  assert.match(row.lastError, /503|SendGrid|provider/i);
  const blob = JSON.stringify(listed.data);
  assert.doesNotMatch(blob, /owner@example\.test|household@example\.test|Household Customer|100 Private St|6235550199|SG\.leaked|sethandcasey@outlook\.com/);
});

test('attempting under 15 minutes is not listed; over 15 minutes is listed', async (t) => {
  const h = await setup(t);
  await seedAppointment(h, { id: 'DVS-FRESH', status: 'confirmed' });
  await seedAppointment(h, { id: 'DVS-STALE', status: 'confirmed' });
  await putClaim(h, { kind: 'booking_completed', recordId: 'DVS-FRESH', status: 'attempting', at: h.now() - (UNCONFIRMED_EMAIL_STALE_MS - 1) });
  await putClaim(h, { kind: 'booking_completed', recordId: 'DVS-STALE', status: 'attempting', at: h.now() - (UNCONFIRMED_EMAIL_STALE_MS + 1) });
  const listed = await h.call('/api/admin/unconfirmed-emails', { cookie: h.master });
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  assert.deepEqual(listedIds(listed.data), [claimKey('booking_completed', 'DVS-STALE')]);
});

test('accepted and handled claims are not listed', async (t) => {
  const h = await setup(t);
  await seedAppointment(h, { id: 'DVS-ACC', status: 'confirmed' });
  await seedAppointment(h, { id: 'DVS-HANDLED', status: 'confirmed' });
  await putClaim(h, { kind: 'booking_invoiced', recordId: 'DVS-ACC:99', status: 'accepted', at: h.now() - 60_000 });
  await putClaim(h, {
    kind: 'booking_rescheduled',
    recordId: 'DVS-HANDLED:1',
    status: 'failed_or_uncertain',
    at: h.now() - 60_000,
    extra: { handled_by: 'owner', handled_at: h.now() },
  });
  const listed = await h.call('/api/admin/unconfirmed-emails', { cookie: h.master });
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.data.items, []);
});

test('resend success marks accepted, records resent_by/resent_at, and writes one audit row', async (t) => {
  const h = await setup(t);
  await seedAppointment(h, { id: 'DVS-RESEND' });
  const key = claimKey('booking_cancelled', 'DVS-RESEND');
  await putClaim(h, { kind: 'booking_cancelled', recordId: 'DVS-RESEND', status: 'failed_or_uncertain', at: h.now() - 120_000 });
  const before = await h.count('audit');
  const resent = await h.call('/api/admin/unconfirmed-emails/resend', { method: 'POST', cookie: h.master, body: { id: key } });
  assert.equal(resent.status, 200, JSON.stringify(resent.data));
  assert.equal(h.sendgrid.messages.length, 1);
  assert.equal(h.sendgrid.messages[0].to, ownerEmail);
  const stored = await h.store.kvGet(key);
  assert.equal(stored.status, 'accepted');
  assert.equal(stored.resent_by, h.ownerId);
  assert.equal(stored.resent_at, h.now());
  const audits = await h.db.query("select action, target from bob.audit where action='unconfirmed_email.resent'");
  assert.equal(audits.length, 1);
  assert.equal(audits[0].target, key);
  assert.equal(await h.count('audit'), before + 1);
  const listed = await h.call('/api/admin/unconfirmed-emails', { cookie: h.master });
  assert.deepEqual(listed.data.items, []);
  assert.doesNotMatch(JSON.stringify(resent.data), /owner@example\.test/);
});

test('resend provider failure leaves the claim resendable and records a sanitized error', async (t) => {
  const h = await setup(t, { fail: true });
  await seedAppointment(h, { id: 'DVS-FAILSEND' });
  const key = claimKey('booking_cancelled', 'DVS-FAILSEND');
  await putClaim(h, { kind: 'booking_cancelled', recordId: 'DVS-FAILSEND', status: 'failed_or_uncertain', at: h.now() - 120_000 });
  const resent = await h.call('/api/admin/unconfirmed-emails/resend', { method: 'POST', cookie: h.master, body: { id: key } });
  assert.equal(resent.status, 200, JSON.stringify(resent.data));
  assert.equal(resent.data.resent, false);
  const stored = await h.store.kvGet(key);
  assert.equal(stored.status, 'failed_or_uncertain');
  assert.equal(stored.resent_by, undefined);
  assert.ok(stored.providerError || stored.lastError);
  const listed = await h.call('/api/admin/unconfirmed-emails', { cookie: h.master });
  assert.equal(listed.data.items.length, 1);
  const blob = JSON.stringify({ resent: resent.data, listed: listed.data, stored });
  assert.doesNotMatch(blob, /SG\.secret-token|Bearer abc|api\.sendgrid\.com|owner@example\.test/);
  const retry = await h.call('/api/admin/unconfirmed-emails/resend', { method: 'POST', cookie: h.master, body: { id: key } });
  assert.equal(retry.status, 200);
  assert.equal(h.sendgrid.messages.length, 2);
});

test('mark as handled is admin-only, idempotent, writes one audit row, and leaves the list', async (t) => {
  const h = await setup(t);
  await seedAppointment(h, { id: 'DVS-HANDLE' });
  const key = claimKey('booking_cancelled', 'DVS-HANDLE');
  await putClaim(h, { kind: 'booking_cancelled', recordId: 'DVS-HANDLE', status: 'failed_or_uncertain', at: h.now() - 120_000 });
  const first = await h.call('/api/admin/unconfirmed-emails/handle', { method: 'POST', cookie: h.master, body: { id: key } });
  assert.equal(first.status, 200, JSON.stringify(first.data));
  const stored = await h.store.kvGet(key);
  assert.equal(stored.handled_by, h.ownerId);
  assert.equal(stored.handled_at, h.now());
  const second = await h.call('/api/admin/unconfirmed-emails/handle', { method: 'POST', cookie: h.master, body: { id: key } });
  assert.equal(second.status, 200);
  const audits = await h.db.query("select action from bob.audit where action='unconfirmed_email.handled'");
  assert.equal(audits.length, 1);
  const listed = await h.call('/api/admin/unconfirmed-emails', { cookie: h.master });
  assert.deepEqual(listed.data.items, []);
  assert.equal(h.sendgrid.messages.length, 0);
});

test('non-admin and unauthenticated callers are rejected', async (t) => {
  const h = await setup(t);
  await seedAppointment(h, { id: 'DVS-AUTH' });
  const key = claimKey('booking_cancelled', 'DVS-AUTH');
  await putClaim(h, { kind: 'booking_cancelled', recordId: 'DVS-AUTH', status: 'failed_or_uncertain', at: h.now() - 120_000 });
  assert.equal((await h.call('/api/admin/unconfirmed-emails')).status, 401);
  assert.equal((await h.call('/api/admin/unconfirmed-emails', { cookie: h.member })).status, 403);
  assert.equal((await h.call('/api/admin/unconfirmed-emails/resend', { method: 'POST', cookie: h.member, body: { id: key } })).status, 403);
  assert.equal((await h.call('/api/admin/unconfirmed-emails/handle', { method: 'POST', cookie: h.member, body: { id: key } })).status, 403);
  assert.equal(h.sendgrid.messages.length, 0);
});

test('cross-tenant claims are hidden and cannot be resent or handled', async (t) => {
  const h = await setup(t);
  await seedAppointment(h, { id: 'DVS-OTHER', accountId: 'ACCOUNT-B' });
  const key = claimKey('booking_cancelled', 'DVS-OTHER');
  await putClaim(h, { kind: 'booking_cancelled', recordId: 'DVS-OTHER', status: 'failed_or_uncertain', at: h.now() - 120_000 });
  const listed = await h.call('/api/admin/unconfirmed-emails', { cookie: h.master });
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.data.items, []);
  const resent = await h.call('/api/admin/unconfirmed-emails/resend', { method: 'POST', cookie: h.master, body: { id: key } });
  assert.equal(resent.status, 404);
  assert.equal(resent.data.error, 'Unconfirmed email not found.');
  assert.doesNotMatch(JSON.stringify(resent.data), /claim/i);
  const handled = await h.call('/api/admin/unconfirmed-emails/handle', { method: 'POST', cookie: h.master, body: { id: key } });
  assert.equal(handled.status, 404);
  assert.equal(h.sendgrid.messages.length, 0);
  assert.equal((await h.store.kvGet(key)).status, 'failed_or_uncertain');
});

test('concurrent resend produces exactly one provider send and one audit row', async (t) => {
  const h = await setup(t);
  await seedAppointment(h, { id: 'DVS-RACE' });
  const key = claimKey('booking_cancelled', 'DVS-RACE');
  await putClaim(h, { kind: 'booking_cancelled', recordId: 'DVS-RACE', status: 'failed_or_uncertain', at: h.now() - 120_000 });
  const [a, b] = await Promise.all([
    h.call('/api/admin/unconfirmed-emails/resend', { method: 'POST', cookie: h.master, body: { id: key } }),
    h.call('/api/admin/unconfirmed-emails/resend', { method: 'POST', cookie: h.master, body: { id: key } }),
  ]);
  const statuses = [a.status, b.status].sort();
  assert.deepEqual(statuses, [200, 409]);
  const loser = a.status === 409 ? a : b;
  assert.match(String(loser.data.error || ''), /already handled/i);
  assert.equal(h.sendgrid.messages.length, 1);
  const audits = await h.db.query("select action from bob.audit where action='unconfirmed_email.resent'");
  assert.equal(audits.length, 1);
  assert.equal((await h.store.kvGet(key)).status, 'accepted');
});

test('concurrent handle versus resend produces one outcome and one audit row', async (t) => {
  const h = await setup(t);
  await seedAppointment(h, { id: 'DVS-MIX' });
  const key = claimKey('booking_cancelled', 'DVS-MIX');
  await putClaim(h, { kind: 'booking_cancelled', recordId: 'DVS-MIX', status: 'failed_or_uncertain', at: h.now() - 120_000 });
  const [resend, handle] = await Promise.all([
    h.call('/api/admin/unconfirmed-emails/resend', { method: 'POST', cookie: h.master, body: { id: key } }),
    h.call('/api/admin/unconfirmed-emails/handle', { method: 'POST', cookie: h.master, body: { id: key } }),
  ]);
  const ok = [resend, handle].filter((row) => row.status === 200);
  const conflict = [resend, handle].filter((row) => row.status === 409);
  assert.equal(ok.length, 1);
  assert.equal(conflict.length, 1);
  assert.match(String(conflict[0].data.error || ''), /already handled/i);
  const stored = await h.store.kvGet(key);
  if (resend.status === 200) {
    assert.equal(h.sendgrid.messages.length, 1);
    assert.equal(stored.status, 'accepted');
    assert.equal((await h.db.query("select action from bob.audit where action like 'unconfirmed_email.%'")).length, 1);
  } else {
    assert.equal(h.sendgrid.messages.length, 0);
    assert.ok(stored.handled_at);
    assert.equal((await h.db.query("select action from bob.audit where action like 'unconfirmed_email.%'")).length, 1);
  }
});

test('no cron or maintenance path calls resend', async (t) => {
  const files = [
    'server/maintenance.mjs',
    'server/cancellation-sync.mjs',
    'server/jobber-lifecycle.mjs',
    'server/email-notification.mjs',
    'api/maintenance/handler.mjs',
    'api/maintenance/billing-report.mjs',
    'api/maintenance/jobber-maintain.mjs',
    'api/maintenance/jobber-subscriptions.mjs',
    'vercel.json',
  ];
  for (const file of files) {
    const text = await readFile(new URL('../' + file, import.meta.url), 'utf8');
    assert.doesNotMatch(text, /unconfirmed-emails\/resend|resendUnconfirmedEmail|unconfirmed_email\.resent/);
  }
  const h = await setup(t);
  await seedAppointment(h, { id: 'DVS-CRON' });
  const key = claimKey('booking_cancelled', 'DVS-CRON');
  await putClaim(h, { kind: 'booking_cancelled', recordId: 'DVS-CRON', status: 'failed_or_uncertain', at: h.now() - UNCONFIRMED_EMAIL_STALE_MS - 1 });
  for (const path of ['/api/maintenance/billing', '/api/maintenance/billing-report', '/api/maintenance/jobber-maintain', '/api/maintenance/jobber-subscriptions']) {
    await h.call(path, { headers: { authorization: 'Bearer test-cron' } });
  }
  assert.equal(h.sendgrid.messages.length, 0);
  assert.equal((await h.store.kvGet(key)).status, 'failed_or_uncertain');
});

test('admin UI source includes the exact resend warning and never says claim', async () => {
  const page = await readFile(new URL('../src/admin/UnconfirmedEmailsPage.tsx', import.meta.url), 'utf8');
  assert.match(page, /The original email may already have been delivered\. Resending may send a duplicate to/);
  assert.match(page, /askConfirm/);
  assert.match(page, /Mark as handled/);
  assert.match(page, /Resend/);
  assert.doesNotMatch(page, /claim/i);
});

test('lifecycle email kinds stay in the unconfirmed set', () => {
  assert.deepEqual(kinds, ['booking_cancelled', 'booking_rescheduled', 'booking_completed', 'booking_invoiced']);
});

const leaked = [
  '"quoted"@example.test',
  'user@[127.0.0.1]',
  'pass=letmein',
  'SMTP_PASS=letmein2',
  'password: hunter2',
];

function assertNoLeak(cleaned, secrets) {
  for (const secret of secrets) assert.equal(cleaned.includes(secret), false, `${secret} leaked in ${cleaned}`);
}

test('sanitizer removes QA leaked addresses and secrets and keeps earlier masks', () => {
  for (const sample of leaked) {
    const cleaned = sanitizeEmailError(`provider rejected the send for ${sample} after timeout`);
    assertNoLeak(cleaned, [sample, 'example.test', '127.0.0.1', 'letmein', 'letmein2', 'hunter2']);
  }
  assert.match(sanitizeEmailError('login failed password: hunter2'), /password: \[redacted\]/);
  assert.match(sanitizeEmailError('smtp SMTP_PASS=letmein2'), /SMTP_PASS=\[redacted\]/);
  assert.match(sanitizeEmailError('auth pass=letmein'), /pass=\[redacted\]/);

  const regressions = [
    ['plus address', 'bounce for jane+tag@example.test', ['jane+tag@example.test', 'jane+tag']],
    ['uppercase address', 'bounce for JANE@EXAMPLE.TEST', ['JANE@EXAMPLE.TEST', 'EXAMPLE.TEST']],
    ['plus one phone', 'call +1 (602) 555-0199', ['602', '555-0199', '5550199']],
    ['dotted phone', 'call 602.555.0142', ['602.555.0142', '6025550142']],
    ['compact phone', 'call (602)555-0177', ['555-0177', '6025550177']],
    ['bare phone', 'call 6025550123', ['6025550123']],
    ['bearer', 'Authorization Bearer tok_live_abc123', ['tok_live_abc123']],
    ['sendgrid key', 'key SG.abcdefghijklmnopqrstuvwxyz', ['SG.abcdefghijklmnopqrstuvwxyz']],
    ['smtp url', 'dial smtp://mailer:s3cret@smtp.example.test:587 failed', ['s3cret', 'smtp://', 'mailer:s3cret']],
    ['password equals', 'login password=opensesame', ['opensesame']],
  ];
  for (const [name, input, secrets] of regressions) {
    const cleaned = sanitizeEmailError(input);
    assertNoLeak(cleaned, secrets);
    if (name.includes('phone')) assert.match(cleaned, /\*\*\*-\*\*\*-\d{4}/);
  }
  assert.match(sanitizeEmailError('quoted local "Jane Doe"@example.test bounced'), /\[email\]/);
  assert.match(sanitizeEmailError('peer user@[IPv6:::1] refused'), /\[email\]/);
  assert.doesNotMatch(sanitizeEmailError('peer user@[IPv6:::1] refused'), /IPv6|::1/);

  const basic = sanitizeEmailError('provider said Authorization: Basic dXNlcjpwYXNz');
  assert.equal(basic.includes('dXNlcjpwYXNz'), false);
  assert.match(basic, /Authorization: Basic \[redacted\]/);
  const appPassword = sanitizeEmailError('login GMAIL_SMTP_APP_PASSWORD=abcd efgh ijkl mnop\nprovider timeout');
  assert.equal(appPassword.includes('abcd'), false);
  assert.equal(appPassword.includes('efgh'), false);
  assert.equal(appPassword.includes('mnop'), false);
  assert.match(appPassword, /GMAIL_SMTP_APP_PASSWORD=\[redacted\]/);
  assert.match(appPassword, /provider timeout/);
  const quotedPassword = sanitizeEmailError('login password="abcd efgh" leftover');
  assert.equal(quotedPassword.includes('abcd'), false);
  assert.match(quotedPassword, /password="\[redacted\]"/);
  assert.match(quotedPassword, /leftover/);
  const encoded = sanitizeEmailError('bounce user%40example.com and jane%2Btag%40example.com');
  assert.equal(encoded.includes('user%40example.com'), false);
  assert.equal(encoded.includes('jane%2Btag%40example.com'), false);
  assert.equal(encoded.includes('example.com'), false);
  const idn = sanitizeEmailError('bounce josé@exämple.com');
  assert.equal(idn.includes('josé@exämple.com'), false);
  assert.equal(idn.includes('exämple.com'), false);
  assert.match(idn, /\[email\]/);
});

test('list and resend responses sanitize stored and provider errors', async (t) => {
  const dirty = 'SendGrid failed "quoted"@example.test user@[127.0.0.1] pass=letmein SMTP_PASS=letmein2 password: hunter2 jane+tag@example.test JANE@EXAMPLE.TEST +1 (602) 555-0199 Bearer tok_live_abc123 SG.abcdefghijklmnopqrstuvwxyz smtp://mailer:s3cret@smtp.example.test password=opensesame';
  const h = await setup(t);
  await seedAppointment(h, { id: 'DVS-DIRTY' });
  const key = claimKey('booking_cancelled', 'DVS-DIRTY');
  await putClaim(h, {
    kind: 'booking_cancelled',
    recordId: 'DVS-DIRTY',
    status: 'failed_or_uncertain',
    at: h.now() - 60_000,
    extra: { lastError: dirty, providerError: dirty },
  });
  const listed = await h.call('/api/admin/unconfirmed-emails', { cookie: h.master });
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  assert.equal(listed.data.items.length, 1);
  assertNoLeak(listed.data.items[0].lastError, ['"quoted"@example.test', 'example.test', '127.0.0.1', 'letmein', 'letmein2', 'hunter2', 'jane+tag', 'JANE@EXAMPLE', '555-0199', 'tok_live_abc123', 'SG.abcdefghijklmnopqrstuvwxyz', 's3cret', 'opensesame']);

  h.sendgrid.sendEmail = async () => {
    const error = new Error(dirty);
    error.code = 'SENDGRID_UNCERTAIN';
    error.uncertain = true;
    throw error;
  };
  const resent = await h.call('/api/admin/unconfirmed-emails/resend', { method: 'POST', cookie: h.master, body: { id: key } });
  assert.equal(resent.status, 200, JSON.stringify(resent.data));
  assert.equal(resent.data.resent, false);
  const stored = await h.store.kvGet(key);
  const blob = JSON.stringify({ listed: listed.data, resent: resent.data, stored });
  assertNoLeak(blob, ['"quoted"@example.test', 'letmein', 'letmein2', 'hunter2', 'jane+tag@example.test', 'tok_live_abc123', 'SG.abcdefghijklmnopqrstuvwxyz', 's3cret', 'opensesame', '555-0199']);
  assert.match(String(resent.data.error || ''), /\[email\]|\[redacted\]|\[address\]|\*\*\*-\*\*\*-0199/);
});

test('disconnected Jobber fails closed except no-account and last-bound rows', async (t) => {
  const h = await setup(t);
  await seedAppointment(h, { id: 'DVS-BOUND', accountId: 'ACCOUNT-A' });
  await seedAppointment(h, { id: 'DVS-OTHER', accountId: 'ACCOUNT-B' });
  await seedAppointment(h, { id: 'DVS-NONE', accountId: null });
  const bound = claimKey('booking_cancelled', 'DVS-BOUND');
  const other = claimKey('booking_cancelled', 'DVS-OTHER');
  const none = claimKey('booking_cancelled', 'DVS-NONE');
  await putClaim(h, { kind: 'booking_cancelled', recordId: 'DVS-BOUND', status: 'failed_or_uncertain', at: h.now() - 60_000 });
  await putClaim(h, { kind: 'booking_cancelled', recordId: 'DVS-OTHER', status: 'failed_or_uncertain', at: h.now() - 50_000 });
  await putClaim(h, { kind: 'booking_cancelled', recordId: 'DVS-NONE', status: 'failed_or_uncertain', at: h.now() - 40_000 });
  await h.store.kvSet('jobber:account', { id: 'ACCOUNT-A', name: 'Test Vent Co' });
  h.jobber.isConnected = false;

  const listed = await h.call('/api/admin/unconfirmed-emails', { cookie: h.master });
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  assert.deepEqual(listedIds(listed.data).sort(), [bound, none].sort());

  const before = await h.count('audit');
  const blocked = await h.call('/api/admin/unconfirmed-emails/resend', { method: 'POST', cookie: h.master, body: { id: other } });
  assert.equal(blocked.status, 404);
  assert.equal(blocked.data.error, 'Unconfirmed email not found.');
  assert.equal(h.sendgrid.messages.length, 0);
  assert.equal(await h.count('audit'), before);
  const blockedHandle = await h.call('/api/admin/unconfirmed-emails/handle', { method: 'POST', cookie: h.master, body: { id: other } });
  assert.equal(blockedHandle.status, 404);
  assert.equal((await h.store.kvGet(other)).status, 'failed_or_uncertain');

  const resent = await h.call('/api/admin/unconfirmed-emails/resend', { method: 'POST', cookie: h.master, body: { id: bound } });
  assert.equal(resent.status, 200, JSON.stringify(resent.data));
  assert.equal(resent.data.resent, true);
  const handled = await h.call('/api/admin/unconfirmed-emails/handle', { method: 'POST', cookie: h.master, body: { id: none } });
  assert.equal(handled.status, 200, JSON.stringify(handled.data));
});

test('disconnected Jobber with no last bound account lists only no-account rows', async (t) => {
  const h = await setup(t);
  await seedAppointment(h, { id: 'DVS-BOUND', accountId: 'ACCOUNT-A' });
  await seedAppointment(h, { id: 'DVS-NONE', accountId: null });
  await putClaim(h, { kind: 'booking_cancelled', recordId: 'DVS-BOUND', status: 'failed_or_uncertain', at: h.now() - 60_000 });
  await putClaim(h, { kind: 'booking_cancelled', recordId: 'DVS-NONE', status: 'failed_or_uncertain', at: h.now() - 40_000 });
  h.jobber.isConnected = false;
  const listed = await h.call('/api/admin/unconfirmed-emails', { cookie: h.master });
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  assert.deepEqual(listedIds(listed.data), [claimKey('booking_cancelled', 'DVS-NONE')]);
  const blocked = await h.call('/api/admin/unconfirmed-emails/resend', { method: 'POST', cookie: h.master, body: { id: claimKey('booking_cancelled', 'DVS-BOUND') } });
  assert.equal(blocked.status, 404);
  assert.equal(h.sendgrid.messages.length, 0);
});

async function assertOutOfScope(h, key) {
  const listed = await h.call('/api/admin/unconfirmed-emails', { cookie: h.master });
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  assert.equal(listedIds(listed.data).includes(key), false);
  const before = await h.count('audit');
  const resent = await h.call('/api/admin/unconfirmed-emails/resend', { method: 'POST', cookie: h.master, body: { id: key } });
  assert.equal(resent.status, 404);
  assert.equal(resent.data.error, 'Unconfirmed email not found.');
  const handled = await h.call('/api/admin/unconfirmed-emails/handle', { method: 'POST', cookie: h.master, body: { id: key } });
  assert.equal(handled.status, 404);
  assert.equal(h.sendgrid.messages.length, 0);
  assert.equal(await h.count('audit'), before);
  assert.equal((await h.store.kvGet(key)).status, 'failed_or_uncertain');
}

test('disconnected last-bound account excludes a notInAccounts row for that account', async (t) => {
  const h = await setup(t);
  await seedAppointment(h, { id: 'DVS-NOTIN', accountId: null, notInAccounts: ['ACCOUNT-A'] });
  const key = claimKey('booking_cancelled', 'DVS-NOTIN');
  await putClaim(h, { kind: 'booking_cancelled', recordId: 'DVS-NOTIN', status: 'failed_or_uncertain', at: h.now() - 60_000 });
  await h.store.kvSet('jobber:account', { id: 'ACCOUNT-A', name: 'Test Vent Co' });
  h.jobber.isConnected = false;
  await assertOutOfScope(h, key);
});

test('disconnected with no last-bound account excludes any notInAccounts row', async (t) => {
  const h = await setup(t);
  await seedAppointment(h, { id: 'DVS-NOTIN', accountId: null, notInAccounts: ['ACCOUNT-A'] });
  const key = claimKey('booking_cancelled', 'DVS-NOTIN');
  await putClaim(h, { kind: 'booking_cancelled', recordId: 'DVS-NOTIN', status: 'failed_or_uncertain', at: h.now() - 60_000 });
  h.jobber.isConnected = false;
  await assertOutOfScope(h, key);
});

test('disconnected last-bound account keeps a notInAccounts row for a different account', async (t) => {
  const h = await setup(t);
  await seedAppointment(h, { id: 'DVS-OTHERNOTE', accountId: null, notInAccounts: ['ACCOUNT-A'] });
  const key = claimKey('booking_cancelled', 'DVS-OTHERNOTE');
  await putClaim(h, { kind: 'booking_cancelled', recordId: 'DVS-OTHERNOTE', status: 'failed_or_uncertain', at: h.now() - 60_000 });
  await h.store.kvSet('jobber:account', { id: 'ACCOUNT-B', name: 'Other Vent Co' });
  h.jobber.isConnected = false;
  const listed = await h.call('/api/admin/unconfirmed-emails', { cookie: h.master });
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  assert.deepEqual(listedIds(listed.data), [key]);
  const handled = await h.call('/api/admin/unconfirmed-emails/handle', { method: 'POST', cookie: h.master, body: { id: key } });
  assert.equal(handled.status, 200, JSON.stringify(handled.data));
  assert.equal((await h.store.kvGet(key)).handled_by, h.ownerId);
});

test('connected account excludes a row whose notInAccounts includes it', async (t) => {
  const h = await setup(t);
  await seedAppointment(h, { id: 'DVS-NOTIN', accountId: null, notInAccounts: ['ACCOUNT-A'] });
  const key = claimKey('booking_cancelled', 'DVS-NOTIN');
  await putClaim(h, { kind: 'booking_cancelled', recordId: 'DVS-NOTIN', status: 'failed_or_uncertain', at: h.now() - 60_000 });
  await assertOutOfScope(h, key);
});

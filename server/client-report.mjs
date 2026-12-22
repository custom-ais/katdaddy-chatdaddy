import { phoenixDate } from '../shared/domain.mjs';
import { bookingCommissionCents, isActiveBooking } from './booking-report.mjs';
import { inOtherAccount } from './jobber-account.mjs';
import { verifyReportAppointments } from './report-verification.mjs';

const headings = ['Name', 'Date Booked', 'Date Invoiced', 'Status', 'Job #', 'Invoice #', 'Revenue'];
const labels = {
  completed: 'Completed', upcoming: 'Upcoming', cancelled: 'Cancelled', unverified: 'Unverified',
  in_progress: 'In progress', unscheduled: 'Unscheduled', incomplete: 'Incomplete', action_required: 'Action required',
};
const date = key => key ? key.slice(5, 7) + '/' + key.slice(8) + '/' + key.slice(0, 4) : '';
const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const money = cents => dollars.format(cents / 100);
const escape = value => String(value ?? '').replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// Only the listed columns and presentation metadata leave the server. The carry list
// belongs to this monthly schedule, never to a one-off report or the billing ledger.
export async function buildClientReport({ appointments, account, jobber, now, startDate, endDate, commissionCents, carry = [], checkCurrent }) {
  const pending = new Set(carry);
  const selected = [];
  for (const a of appointments) {
    if (a.source !== 'ai_bot' || inOtherAccount(a, account) ||
        !(isActiveBooking(a) || a.status === 'cancelled' || a.status === 'action_needed')) continue;
    const at = new Date(a.createdAt);
    if (!Number.isFinite(+at) || +at > now) continue;
    const bookedOn = phoenixDate(at);
    if (bookedOn > endDate || (bookedOn < startDate && !pending.has(a.id))) continue;
    selected.push({ a, bookedOn });
  }
  selected.sort((x, y) => new Date(x.a.createdAt) - new Date(y.a.createdAt) || x.a.id.localeCompare(y.a.id));
  const verified = jobber && account?.id
    ? await verifyReportAppointments({ appointments: selected.map(item => item.a), jobber, now }) : new Map();
  // A cancellation, account relink or correction can arrive while Jobber is responding.
  // A stale snapshot must never be saved or passed to a scheduled recipient.
  if (selected.length) await checkCurrent(selected.map(({ a }) => a));
  const totals = { listed: selected.length, billableCount: 0, revenueCents: 0, commissionCents: 0, unverifiedCount: 0 };
  const rows = [], unresolved = [], counted = new Set();
  let holdEmail = false;
  for (const { a, bookedOn } of selected) {
    const result = verified.get(a.id);
    const bound = Boolean(account?.id && a.jobber?.accountId === account.id);
    const link = a.jobber?.jobId;
    let status = a.status === 'cancelled' ? 'cancelled' : result?.status || 'unverified';
    let reason = result?.reason;
    if (!bound || !jobber) {
      holdEmail = true;
      if (status !== 'cancelled') status = 'unverified';
      reason = !jobber ? 'Reconnect Jobber to verify this booking.' : 'The Jobber account for this booking is unconfirmed.';
    }
    if (status === 'completed' && (!isActiveBooking(a) || !link || !a.jobber?.visitId ||
        !(Date.parse(result.completedAt) >= +new Date(a.createdAt) && Date.parse(result.completedAt) <= now))) {
      status = 'unverified';
      reason = 'Completion could not be verified for this booking.';
    }
    if (status === 'completed' && counted.has(link)) {
      status = 'unverified';
      reason = 'This Jobber job is already counted on another row.';
    }
    const billable = status === 'completed';
    const revenueCents = billable && Number.isSafeInteger(result.revenueCents) ? result.revenueCents : null;
    if (billable) {
      counted.add(link);
      totals.billableCount++;
      totals.commissionCents += bookingCommissionCents(a, commissionCents);
      totals.revenueCents += revenueCents ?? 0;
    } else {
      if (status === 'unverified') totals.unverifiedCount++;
      if (status !== 'cancelled') unresolved.push(a);
    }
    rows.push({
      name: a.customerName || '', bookedOn, invoicedOn: result?.invoicedOn ?? null, status,
      jobNumber: String(result?.jobNumber ?? a.jobber?.jobNumber ?? '') || null,
      invoiceNumber: result?.invoiceNumber ?? null, revenueCents, billable, carriedOver: bookedOn < startDate,
      ...(reason ? { reason } : {}),
    });
  }
  const nextCarry = unresolved.filter(a => !counted.has(a.jobber?.jobId)).map(a => a.id);
  return { rows, totals, nextCarry, holdEmail: holdEmail || totals.unverifiedCount > 0 };
}

function cells(row) {
  return [row.name, date(row.bookedOn), date(row.invoicedOn), labels[row.status], row.jobNumber ?? '', row.invoiceNumber ?? ''];
}

function quote(value) {
  let text = String(value);
  if (/^\s*[=+@-]|^[\t\r\n]/u.test(text)) text = "'" + text;
  return '"' + text.replaceAll('"', '""') + '"';
}

export const clientReportFilename = report => `ChatDaddy-${report.startDate}-to-${report.endDate}.csv`;
export function clientReportCsv(report) {
  // Keep dates and numeric dollars spreadsheet-friendly. Every text field is untrusted.
  return [headings.map(quote).join(','), ...report.rows.map(row => [
    ...cells(row).map(quote), row.revenueCents == null ? '' : (row.revenueCents / 100).toFixed(2),
  ].join(','))].join('\r\n') + '\r\n';
}

export function clientReportEmail(report) {
  const { businessName, totals, rows } = report;
  const period = date(report.startDate) + ' – ' + date(report.endDate);
  const subject = 'ChatDaddy booking report · ' + period;
  const missingRevenue = rows.filter(row => row.billable && row.revenueCents == null).length;
  const summary = [
    `${totals.listed} listed`, `${totals.billableCount} completed`,
    missingRevenue && missingRevenue === totals.billableCount ? 'Invoice revenue pending' : `${money(totals.revenueCents)} invoiced revenue`, `${money(totals.commissionCents)} in completion fees`,
  ].join(' · ');
  const notes = [
    'Only Jobber-verified completions count toward billing. This report does not issue a charge.',
    'Revenue comes from issued invoices. A blank means there is no verified amount for this job.',
    ...(missingRevenue ? [`The revenue total excludes ${missingRevenue} completed job${missingRevenue === 1 ? '' : 's'} without a verifiable invoice amount.`] : []),
    ...(rows.some(row => row.carriedOver) ? ['Earlier booking dates are jobs carried over from prior months.'] : []),
  ].join(' ');
  const details = rows.map(row => [...cells(row), row.revenueCents == null ? '' : money(row.revenueCents)]);
  const text = [businessName, subject, summary, notes, '', headings.join(' | '), ...details.map(r => r.join(' | '))].join('\n');
  const table = `<table cellpadding="8" cellspacing="0" width="100%" style="border-collapse:collapse;font-size:13px">
    <thead><tr style="background:#414f82;color:#fff">${headings.map(h => '<th scope="col">' + h + '</th>').join('')}</tr></thead>
    <tbody>${details.map((r, i) => '<tr bgcolor="' + (i % 2 ? '#f3f5fa' : '#ffffff') + '">' +
      r.map((v, n) => '<td align="' + (n >= 4 ? 'right' : 'left') + '">' + escape(v) + '</td>').join('') + '</tr>').join('')}</tbody></table>`;
  const intro = `<h2>${escape(businessName)}</h2><p>ChatDaddy bookings · ${period} · Arizona time</p><p><b>${escape(summary)}</b></p>`;
  const html = `<div style="font:15px Arial,sans-serif;color:#1e293b">${intro}${table.length < 190000 ? table : 'All rows are in the attached CSV.'}<p>${escape(notes)}</p></div>`;
  return { subject, html, text: text.length < 190000 ? text : [subject, summary, notes, 'See attached CSV.'].join('\n'),
    reportCsv: { filename: clientReportFilename(report), content: clientReportCsv(report) } };
}

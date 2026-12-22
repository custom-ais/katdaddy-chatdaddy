import { phoenixDate } from '../shared/domain.mjs';
import { bookingCommissionCents, isActiveBooking } from './booking-report.mjs';
import { billingCutoff, billingHistory, belongsInWindow, completionAtCutoff, statusAtCutoff } from './billing-statement.mjs';
import { inOtherAccount } from './jobber-account.mjs';
import { verifyReportAppointments } from './report-verification.mjs';

const headings = ['Name', 'Date Booked', 'Date Completed', 'Date Invoiced', 'Status', 'Job #', 'Invoice #', 'Revenue'];
const labels = {
  previously_listed: 'Completed · Prior statement',
  completed: 'Completed', completed_later: 'Completed later', upcoming: 'Upcoming', cancelled: 'Cancelled', unverified: 'Unverified',
  in_progress: 'In progress', unscheduled: 'Unscheduled', incomplete: 'Incomplete', action_required: 'Action required',
};
const date = key => key ? key.slice(5, 7) + '/' + key.slice(8) + '/' + key.slice(0, 4) : '';
const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const money = cents => dollars.format(cents / 100);
const escape = value => String(value ?? '').replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// Keep internal booking IDs on the server. Verification is based on work
// completed in the window, even on a first run or a custom range.
export async function buildClientReport({ appointments, account, jobber, now, startDate, endDate, commissionCents,
  carry = [], closedStatements = [], checkCurrent }) {
  const endExclusive = new Date(Date.parse(endDate) + 86_400_000).toISOString().slice(0, 10);
  const cutoff = billingCutoff(endExclusive, now);
  const previous = closedStatements.filter(s => s.endDateExclusive <= startDate).sort((a, b) => a.startDate.localeCompare(b.startDate));
  const { outstanding, jobs, legacyNumbers, originalFee } = billingHistory(previous);
  const pending = new Set(carry);
  const selected = [];
  for (const a of appointments) {
    if (a.source !== 'ai_bot' || inOtherAccount(a, account) || (outstanding.has(a.id) && !outstanding.get(a.id).legacy)) continue;
    const at = new Date(a.createdAt);
    if (!Number.isFinite(+at) || at.toISOString() > cutoff) continue;
    const bookedOn = phoenixDate(at);
    const status = statusAtCutoff(a, cutoff).status;
    const booking = status === a.status ? a : { ...a, status };
    if (!(isActiveBooking(booking) || status === 'cancelled' || status === 'action_needed')) continue;
    if (bookedOn < startDate && !pending.has(a.id) && !isActiveBooking(booking)) continue;
    selected.push({ a, booking, bookedOn });
  }
  selected.sort((x, y) => new Date(x.a.createdAt) - new Date(y.a.createdAt) || x.a.id.localeCompare(y.a.id));
  const verified = jobber && account?.id
    ? await verifyReportAppointments({ appointments: selected.map(item => item.booking), jobber, now }) : new Map();
  // A cancellation, account relink or correction can arrive while Jobber is responding.
  // A stale snapshot must never be saved or passed to a scheduled recipient.
  if (selected.length) await checkCurrent(selected.map(({ a }) => a));
  const totals = { listed: 0, billableCount: 0, revenueCents: 0, commissionCents: 0, unverifiedCount: 0 };
  const rows = [], unresolved = [], counted = new Set(jobs);
  let holdEmail = false;
  for (const { booking: a, bookedOn } of selected) {
    const result = verified.get(a.id);
    const bound = Boolean(account?.id && a.jobber?.accountId === account.id);
    const link = a.jobber?.jobId;
    const jobNumber = String(result?.jobNumber ?? a.jobber?.jobNumber ?? '') || null;
    const completion = completionAtCutoff(result, new Date(a.createdAt).toISOString(), cutoff);
    let status = a.status === 'cancelled' ? 'cancelled' : completion.status;
    let reason = result?.reason;
    const completedOn = completion.completedAt ? phoenixDate(new Date(completion.completedAt)) : null;
    if (outstanding.get(a.id)?.legacy) {
      if (!belongsInWindow(completion, startDate, bookedOn, [])) continue;
      status = 'previously_listed';
      reason = 'Already listed on an earlier booking statement. No additional fee.';
    } else if (bookedOn < startDate) {
      // Include older work based on verified completion, not on whether a
      // previous report was run. A stale carry ID must never repeat a fee.
      if (status === 'completed') {
        if (!belongsInWindow(completion, startDate, bookedOn, previous)) continue;
      } else if (!pending.has(a.id)) continue;
    }
    if (!bound || !jobber) {
      holdEmail = true;
      if (status !== 'cancelled') status = 'unverified';
      reason = !jobber ? 'Reconnect Jobber to verify this booking.' : 'The Jobber account for this booking is unconfirmed.';
    } else if (status === 'completed_later') {
      reason = 'Excluded from this period. Counts in the later billing cycle.';
    } else if (status === 'upcoming' && completedOn) {
      reason = 'The Jobber visit is scheduled after the cutoff.';
    }
    if (status === 'completed' && (counted.has(link) || legacyNumbers.has(jobNumber))) {
      status = 'unverified';
      reason = 'This Jobber job has already been counted.';
    }
    const billable = status === 'completed';
    const revenueCents = billable && Number.isSafeInteger(result.revenueCents) ? result.revenueCents : null;
    if (billable) {
      counted.add(link);
      totals.billableCount++;
      totals.commissionCents += originalFee.get(a.id) ?? bookingCommissionCents(a, commissionCents);
      totals.revenueCents += revenueCents ?? 0;
    } else {
      if (status === 'unverified') totals.unverifiedCount++;
      if (status !== 'cancelled' && status !== 'previously_listed') unresolved.push(a);
    }
    rows.push({
      name: a.customerName || '', bookedOn, completedOn, invoicedOn: result?.invoicedOn ?? null, status,
      jobNumber,
      invoiceNumber: result?.invoiceNumber ?? null, revenueCents, billable, carriedOver: bookedOn < startDate,
      ...(reason ? { reason } : {}),
    });
  }
  totals.listed = rows.length;
  const nextCarry = unresolved.filter(a => !counted.has(a.jobber?.jobId)).map(a => a.id);
  return { rows, totals, nextCarry, holdEmail: holdEmail || totals.unverifiedCount > 0 };
}

function cells(row) {
  return [row.name, date(row.bookedOn), date(row.completedOn), date(row.invoicedOn), labels[row.status], row.jobNumber ?? '', row.invoiceNumber ?? ''];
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
    'This period includes jobs completed through ' + date(report.endDate) + ' in Arizona, including earlier bookings. Date Completed is when both the job and all visits were complete in Jobber. Later completions carry forward. This report does not issue a charge.',
    'Revenue comes from issued invoices. A blank means there is no verified amount for this job.',
    ...(missingRevenue ? [`The revenue total excludes ${missingRevenue} completed job${missingRevenue === 1 ? '' : 's'} without a verifiable invoice amount.`] : []),
    ...(rows.some(row => row.carriedOver) ? ['Earlier booking dates are jobs carried over from prior months.'] : []),
  ].join(' ');
  const details = rows.map(row => [...cells(row), row.revenueCents == null ? '' : money(row.revenueCents)]);
  const text = [businessName, subject, summary, notes, '', headings.join(' | '), ...details.map(r => r.join(' | '))].join('\n');
  const table = `<table cellpadding="8" cellspacing="0" width="100%" style="border-collapse:collapse;font-size:13px">
    <thead><tr style="background:#414f82;color:#fff">${headings.map(h => '<th scope="col">' + h + '</th>').join('')}</tr></thead>
    <tbody>${details.map((r, i) => '<tr bgcolor="' + (i % 2 ? '#f3f5fa' : '#ffffff') + '">' +
      r.map((v, n) => '<td align="' + (n >= 5 ? 'right' : 'left') + '">' + escape(v) + '</td>').join('') + '</tr>').join('')}</tbody></table>`;
  const intro = `<h2>${escape(businessName)}</h2><p>ChatDaddy bookings · ${period} · Arizona time</p><p><b>${escape(summary)}</b></p>`;
  const html = `<div style="font:15px Arial,sans-serif;color:#1e293b">${intro}${table.length < 190000 ? table : 'All rows are in the attached CSV.'}<p>${escape(notes)}</p></div>`;
  return { subject, html, text: text.length < 190000 ? text : [subject, summary, notes, 'See attached CSV.'].join('\n'),
    reportCsv: { filename: clientReportFilename(report), content: clientReportCsv(report) } };
}

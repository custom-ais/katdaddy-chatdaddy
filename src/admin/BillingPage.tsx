import React, { useEffect, useState } from 'react';
import { Download, FileSpreadsheet, Receipt, RefreshCw } from 'lucide-react';
import { api } from '../lib/api';
import { useDashboard } from './DashboardContext';
import { AppointmentDetailModal, canReviewJobberCancellation } from './AppointmentDetailModal';
import { ErrorNote, Field, inputClass, secondaryButton } from './ui';

const ClientReports = React.lazy(() => import('./ClientReports'));
type Period = { period: string; startDate: string; endDateExclusive: string };
type BillingLine = {
  type: 'booking' | 'cancelled' | 'credit' | 'pending'; appointmentId: string; bookedAt: string; scheduledAt: string;
  verificationStatus?: string; reason?: string; completedAt?: string; invoicedOn?: string; invoiceNumber?: string;
  customerName: string; service: string; jobberJobNumber?: string | number; cancelledAt?: string; originalPeriod?: string;
  revenueCents: number; commissionCents: number;
};
type Statement = Period & {
  lines: BillingLine[];
  totals: { bookingCount: number; cancelledCount: number; creditCount: number; bookedRevenueCents: number;
    creditedRevenueCents: number; netRevenueCents: number; commissionCents: number; creditCents: number; amountDueCents: number };
};
type Notice = { id: string; customerName: string; package: string; scheduledAt: string; cancelledAt: string; emailStatus: string };
type Review = Pick<Notice, 'id' | 'customerName' | 'package' | 'scheduledAt'> & { revision: number; reason: 'unscheduled' | 'deleted' };
type Billing = { cycleStartDay: number; open: Statement; closed: Period[]; notices: Notice[];
  needsReview?: Review[];
  syncStatus?: { state: 'ready' | 'developer_center' | 'needs_attention'; checkedAt: string } | null };

const money = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const amount = (cents: number) => money.format(cents / 100);
const dates = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
const localDate = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'America/Phoenix' });
const dateText = (value: string) => localDate.format(new Date(value));
function periodLabel(period: Period) {
  const start = new Date(`${period.startDate}T00:00:00Z`);
  const lastDay = new Date(`${period.endDateExclusive}T00:00:00Z`);
  lastDay.setUTCDate(lastDay.getUTCDate() - 1);
  return dates.formatRange(start, lastDay);
}
const typeLabels = { booking: 'Booking', cancelled: 'Cancelled', credit: 'Cancellation credit', pending: 'Not billed' };
const notices: Record<string, string> = {
  pending: 'Email pending', accepted: 'Email accepted by provider', rejected: 'Email rejected',
  failed_or_uncertain: 'Email delivery unconfirmed', skipped: 'Email skipped',
};

export function BillingStatement({ statement }: { statement: Statement }) {
  const t = statement.totals;
  const pending = statement.lines.filter(line => line.type === 'pending').length;
  const metrics = [
    [t.amountDueCents < 0 ? 'Credit balance' : 'Amount due', amount(Math.abs(t.amountDueCents)), `${amount(t.commissionCents)} in commission less ${amount(t.creditCents)} in credits`],
    ['Billable bookings', String(t.bookingCount), `${t.cancelledCount} cancelled · ${pending} pending or excluded`],
    ['Cancellation credits', String(t.creditCount), `${amount(t.creditCents)} credited from earlier cycles`],
    ['Net revenue', amount(t.netRevenueCents), `${amount(t.bookedRevenueCents)} less ${amount(t.creditedRevenueCents)} reversed`],
  ];
  return <>
    <dl className="grid grid-cols-2 gap-3 lg:grid-cols-4" aria-label="Billing cycle totals">
      {metrics.map(([label, value, detail]) => <div key={label} className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-5">
        <dt className="text-sm font-bold text-slate-600">{label}</dt>
        <dd className="mt-1 break-words text-xl font-extrabold tabular-nums text-slate-900 sm:text-2xl">{value}</dd>
        <dd className="mt-1 text-xs text-slate-600">{detail}</dd>
      </div>)}
    </dl>
    <section className="rounded-2xl border border-slate-200 bg-white">
      <h2 className="border-b border-slate-200 px-4 py-3 font-extrabold text-slate-900 sm:px-5">Itemized statement</h2>
      {!statement.lines.length ? <p className="p-5 text-sm text-slate-600">No bookings or cancellation credits for this cycle.</p> :
        <ul className="divide-y divide-slate-100">{statement.lines.map(line =>
          <li key={line.type + line.appointmentId} className="grid gap-3 p-4 text-sm sm:grid-cols-[minmax(0,2fr)_minmax(0,2fr)_minmax(8rem,1fr)] sm:items-center sm:px-5">
            <div className="min-w-0">
              <p className="font-bold text-slate-900">{line.customerName}</p>
              <p className="text-slate-700">{line.service}</p>
              <p className="break-words text-xs text-slate-500">{line.appointmentId}{line.jobberJobNumber ? ` · Jobber #${line.jobberJobNumber}` : ''}</p>
            </div>
            <div className="text-xs text-slate-600">
              <p className="font-bold text-slate-800">{typeLabels[line.type]}{line.verificationStatus && ` · ${line.verificationStatus.replaceAll('_', ' ')}`}</p>
              {line.reason && <p className="text-amber-900">{line.reason}</p>}
              {line.bookedAt && <p>Booked {dateText(line.bookedAt)}</p>}
              {line.completedAt ? <p>Completed {dateText(line.completedAt)}</p> : line.scheduledAt && <p>Visit {dateText(line.scheduledAt)}</p>}
              {line.invoiceNumber && <p className="wrap-anywhere">Invoice #{line.invoiceNumber}{line.invoicedOn && ` · ${dates.format(new Date(line.invoicedOn + 'T00:00:00Z'))}`}</p>}
              {line.cancelledAt && <p>Cancelled {dateText(line.cancelledAt)}</p>}
              {line.type === 'credit' && line.originalPeriod && <p>Original cycle began {dates.format(new Date(line.originalPeriod + 'T00:00:00Z'))}</p>}
            </div>
            <dl className="grid grid-cols-[1fr_auto] gap-x-2 text-xs text-slate-600">
              <dt>Revenue</dt><dd className="text-right tabular-nums">{amount(line.revenueCents)}</dd>
              <dt>Commission</dt><dd className="text-right font-bold tabular-nums text-slate-900">{amount(line.commissionCents)}</dd>
            </dl>
          </li>)}</ul>}
    </section>
  </>;
}

export function BillingPage() {
  const [reports, setReports] = useState(() => new URLSearchParams(location.search).get('view') === 'reports');
  function selectView(showReports: boolean) {
    const url = new URL(location.href);
    if (showReports) url.searchParams.set('view', 'reports');
    else url.searchParams.delete('view');
    history.replaceState(history.state, '', url);
    setReports(showReports);
  }
  const button = (active: boolean) => `inline-flex items-center justify-center gap-2 rounded-xl px-2 py-2.5 text-sm font-extrabold sm:px-3 ${active ? 'bg-slate-900 text-white' : 'text-slate-600 hover:bg-slate-100'}`;
  return <section className="space-y-5">
    <div className="flex flex-wrap items-center justify-between gap-3 print:hidden">
      <div><h1 className="text-2xl font-black tracking-tight text-slate-900 sm:text-3xl">Billing</h1>
        <p className="mt-1 text-sm text-slate-600">Only Jobber-verified completions count. Dates use Arizona time.</p>
      </div>
      <div role="group" aria-label="Billing view" className="grid w-full grid-cols-2 rounded-2xl border border-slate-200 bg-white p-1 sm:w-auto">
        <button type="button" aria-pressed={!reports} className={button(!reports)} onClick={() => selectView(false)}><Receipt size={16} />Statements</button>
        <button type="button" aria-pressed={reports} className={button(reports)} onClick={() => selectView(true)}><FileSpreadsheet size={16} />Client reports</button>
      </div>
    </div>
    {reports ? <React.Suspense fallback={<p role="status">Loading reports…</p>}><ClientReports /></React.Suspense> : <Statements />}
  </section>;
}

function Statements() {
  const { data } = useDashboard();
  const cancelledBookingIds = JSON.stringify(data.appointments
    .filter(a => a.status === 'cancelled' && a.source === 'ai_bot' && a.jobber?.jobId)
    .map(a => a.id).sort());
  const [reviewId, setReviewId] = useState<string | null>(null);
  const [billing, setBilling] = useState<Billing | null>(null);
  const [period, setPeriod] = useState('');
  const [closedStatement, setClosedStatement] = useState<Statement | null>(null);
  const [error, setError] = useState(''), [statementError, setStatementError] = useState('');
  const [revision, setRevision] = useState(0);
  const [day, setDay] = useState(15), [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState(''), [savedDay, setSavedDay] = useState<number | null>(null);

  useEffect(() => {
    const request = new AbortController();
    setError('');
    api<Billing>('/api/admin/billing', { signal: request.signal }).then(result => {
      if (request.signal.aborted) return;
      setBilling(result);
    }, err => { if (!request.signal.aborted) setError(err.message); });
    return () => request.abort();
  }, [revision, cancelledBookingIds]);

  useEffect(() => {
    if (billing?.cycleStartDay) setDay(billing.cycleStartDay);
  }, [billing?.cycleStartDay]);

  useEffect(() => {
    const request = new AbortController();
    setClosedStatement(null);
    setStatementError('');
    if (period) {
      api<Statement>(`/api/admin/billing/statement?period=${encodeURIComponent(period)}`, { signal: request.signal }).then(result => {
        if (!request.signal.aborted) setClosedStatement(result);
      }, err => { if (!request.signal.aborted) setStatementError(err.message); });
    }
    return () => request.abort();
  }, [period, revision]);

  async function saveCycle(event: React.FormEvent) {
    event.preventDefault();
    if (saving || !billing || day === billing.cycleStartDay) return;
    setSaving(true); setSaveError(''); setSavedDay(null);
    try {
      await api('/api/admin/billing', { method: 'PATCH', body: { cycleStartDay: day } });
      setSavedDay(day);
      setRevision(r => r + 1);
    } catch (err) { setSaveError((err as Error).message); }
    finally { setSaving(false); }
  }

  const statement = period ? (closedStatement?.period === period ? closedStatement : null) : billing?.open;
  const selected = reviewId ? data.appointments.find(a => a.id === reviewId) : null;
  return <section className="space-y-5">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <p className="text-sm text-slate-600">ChatDaddy commissions and cancellation credits. Closed statements keep their original charges.</p>
      <button type="button" className={secondaryButton} onClick={() => setRevision(r => r + 1)}><RefreshCw size={15} />Refresh billing</button>
    </div>
    {error ? <ErrorNote>{error}</ErrorNote> : !billing ? <p role="status">Loading billing…</p> : <>
      {!!billing.needsReview?.length && <section className="rounded-2xl border border-amber-200 bg-white p-4 sm:p-5">
        <h2 className="font-extrabold text-slate-900">Jobber bookings to review</h2>
        <p className="mt-1 text-sm text-slate-600">Check whether the original booking was cancelled before recording a cancellation.</p>
        <ul className="mt-2 divide-y divide-slate-100">{billing.needsReview.map(item => {
          const appointment = data.appointments.find(a => a.id === item.id);
          return <li key={item.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
            <div><p className="font-bold text-slate-800">{item.customerName}</p>
              <p className="text-sm font-semibold text-amber-900">{item.reason === 'deleted' ? 'Job deleted after the scheduled start' : 'Visit left unscheduled'}</p>
              <p className="text-sm text-slate-600">{item.package}{item.scheduledAt && ` · Visit ${dateText(item.scheduledAt)}`}</p>
              <p className="text-xs text-slate-600">Booking reference {item.id}</p></div>
            {canReviewJobberCancellation(appointment) ?
              <button type="button" className={secondaryButton} aria-label={`Review cancellation for ${item.customerName}`} onClick={() => setReviewId(item.id)}>Review cancellation</button> :
              <p className="text-xs text-slate-600">Use the booking reference to check this visit in Jobber.</p>}
          </li>;
        })}</ul>
      </section>}
      <div className="flex flex-wrap items-end justify-between gap-3">
        <Field label="Billing cycle"><select className={inputClass} value={period} onChange={event => setPeriod(event.target.value)}>
          <option value="">Current · {periodLabel(billing.open)}</option>
          {billing.closed.map(c => <option key={c.period} value={c.period}>Closed · {periodLabel(c)}</option>)}
        </select></Field>
        {statement && <a className={secondaryButton} href={`/api/admin/billing/csv?period=${encodeURIComponent(statement.period)}`} download><Download size={16} />Download itemized CSV</a>}
      </div>
      {statementError ? <ErrorNote>{statementError}</ErrorNote> : statement ? <BillingStatement statement={statement} /> : <p role="status">Loading statement…</p>}
      <section className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-5">
        <h2 className="font-extrabold text-slate-900">Recent Jobber cancellations</h2>
        {billing.syncStatus?.state === 'developer_center' && <p className="mt-2 text-sm text-slate-600">Cancellation alerts are managed in Jobber’s Developer Center.</p>}
        {billing.syncStatus?.state === 'needs_attention' && <p role="alert" className="mt-3 rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">Automatic Jobber cancellation alerts need attention. Check the webhook subscriptions in Jobber’s Developer Center.</p>}
        {billing.notices.length ? <ul className="mt-3 divide-y divide-slate-100">{billing.notices.map(notice => <li key={notice.id} className="flex flex-wrap items-center justify-between gap-2 py-3 text-sm">
          <div><p className="font-bold text-slate-800">{notice.customerName}</p><p className="text-slate-600">{notice.package}{notice.scheduledAt && ` · Visit ${dateText(notice.scheduledAt)}`}</p></div>
          <div className="text-xs text-slate-600"><p>Cancelled {dateText(notice.cancelledAt)}</p><p>{notices[notice.emailStatus] || 'Email status unavailable'}</p></div>
        </li>)}</ul> : <p className="mt-2 text-sm text-slate-600">No Jobber cancellations have been recorded.</p>}
      </section>
      <details className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-5">
        <summary className="cursor-pointer font-bold text-slate-900">Billing cycle settings</summary>
        <form className="mt-4 space-y-3" onSubmit={saveCycle}>
          <p className="text-sm text-slate-600">The current cycle ends {dates.format(new Date(Date.parse(billing.open.endDateExclusive + 'T00:00:00Z') - 86_400_000))}. A change applies to future cycles.</p>
          <div className="flex flex-wrap items-end gap-3">
            <Field label="Monthly start day"><select className={inputClass} value={day} disabled={saving} onChange={event => { setDay(Number(event.target.value)); setSavedDay(null); }}>
              {Array.from({ length: 28 }, (_, index) => <option key={index + 1} value={index + 1}>{index + 1}</option>)}
            </select></Field>
            <button className={secondaryButton} disabled={saving || day === billing.cycleStartDay}>{saving ? 'Saving…' : 'Save cycle day'}</button>
          </div>
          {saveError && <ErrorNote>{saveError}</ErrorNote>}
          {savedDay !== null && <p role="status" className="text-sm text-emerald-700">Saved day {savedDay} for future cycles.</p>}
        </form>
      </details>
    </>}
    {selected && <AppointmentDetailModal key={selected.id} appointment={selected} reviewCancellation onClose={() => setReviewId(null)} />}
  </section>;
}

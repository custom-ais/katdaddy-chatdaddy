import React, { useEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, ArrowUpDown, CalendarClock, Download, FileSpreadsheet, Loader2, Printer, RefreshCw } from 'lucide-react';
import { api } from '../lib/api';
import { ErrorNote, Field, Modal, Toggle, inputClass, primaryButton, secondaryButton } from './ui';

const base = '/api/admin/billing/reports';
type Range = { startDate: string; endDate: string };
type Schedule = Range & { mode: 'once' | 'monthly'; nextRun: string; anchorDay: number; email: string };
type Summary = Range & {
  cutoffVersion?: number;
  id: string; generatedAt: string; mode: 'manual' | Schedule['mode']; emailStatus: keyof typeof emailLabels;
  totals: { listed: number; billableCount: number; revenueCents: number; commissionCents: number; unverifiedCount: number };
};
type Settings = {
  scope: string; today: string; businessName: string; jobberReady: boolean; emailReady: boolean; cronReady: boolean;
  previousCycle?: Range; nextCycleStart?: string;
  schedule: Schedule | null; history: Summary[];
};
type Row = {
  name: string; bookedOn: string; completedOn?: string | null; invoicedOn: string | null; status: keyof typeof statuses;
  jobNumber: string | null; invoiceNumber: string | null; revenueCents: number | null;
  reason?: string; billable: boolean; carriedOver: boolean;
};
type Report = Summary & { businessName: string; rows: Row[] };

const modes = { manual: 'Manual', once: 'One time', monthly: 'Monthly' };
const emailLabels = {
  off: 'Saved only', pending: 'Email pending', accepted: 'Email accepted by provider', skipped: 'Email skipped',
  rejected: 'Email rejected', failed_or_uncertain: 'Email delivery unconfirmed', held: 'Email held for review',
};
const statuses = {
  previously_listed: 'Completed · Prior statement',
  completed: 'Completed', completed_later: 'Completed later', upcoming: 'Upcoming', cancelled: 'Cancelled', in_progress: 'In progress',
  unscheduled: 'Unscheduled', incomplete: 'Incomplete', action_required: 'Action required', unverified: 'Unverified',
};
const columns = [
  ['name', 'Name'], ['bookedOn', 'Date Booked'], ['completedOn', 'Date Completed'], ['invoicedOn', 'Date Invoiced'], ['status', 'Status'],
  ['jobNumber', 'Job #'], ['invoiceNumber', 'Invoice #'], ['revenueCents', 'Revenue'],
] as const;
type SortKey = typeof columns[number][0];

const calendar = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeZone: 'UTC' });
const numericDate = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC' });
const timestamp = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Phoenix', dateStyle: 'short', timeStyle: 'short' });
const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const date = (d: string) => new Date(d + 'T00:00:00Z');
const label = (range: Range) => calendar.formatRange(date(range.startDate), date(range.endDate));
const usd = (cents: number) => dollars.format(cents / 100);
const offset = (d: string, days: number) => new Date(+date(d) + days * 86400000).toISOString().slice(0, 10);
const monthStart = (d: string) => d.slice(0, 7) + '-01';
const reportRange = ({ startDate, endDate }: Range) => ({ startDate, endDate });
const previousMonth = (today: string) => {
  const endDate = offset(monthStart(today), -1);
  return { startDate: monthStart(endDate), endDate };
};
function monthlyPeriod(nextRun: string, anchor: number) {
  const previous = previousMonth(nextRun);
  return { startDate: offset(previous.startDate, Math.min(anchor, date(previous.endDate).getUTCDate()) - 1), endDate: offset(nextRun, -1) };
}

function DateFields({ range, onChange, max }: { range: Range; onChange: (r: Range) => void; max: string }) {
  return <>
    <Field label="Period start" className="min-w-0"><input className={inputClass + ' min-w-0 max-sm:px-2'} type="date" required max={max}
      value={range.startDate} onChange={e => onChange({ ...range, startDate: e.target.value })} /></Field>
    <Field label="Period end" className="min-w-0"><input className={inputClass + ' min-w-0 max-sm:px-2'} type="date" required max={max} min={range.startDate}
      value={range.endDate} onChange={e => onChange({ ...range, endDate: e.target.value })} /></Field>
  </>;
}

function ScheduleEditor({ settings, initialRange, onClose, onSave }: {
  settings: Settings; initialRange: Range; onClose: () => void; onSave: (settings: Settings) => void;
}) {
  const { schedule, today, cronReady, jobberReady, emailReady } = settings;
  const [mode, setMode] = useState<Schedule['mode']>(schedule?.mode ?? 'monthly');
  const [nextRun, setNextRun] = useState(schedule?.nextRun ?? settings.nextCycleStart ?? monthStart(offset(monthStart(today), 31)));
  const [range, setRange] = useState<Range>(schedule?.mode === 'once' ? reportRange(schedule) : initialRange);
  const [sendEmail, setSendEmail] = useState(Boolean(schedule?.email));
  const [email, setEmail] = useState(schedule?.email ?? '');
  const [saving, setSaving] = useState(false), [error, setError] = useState('');
  const anchor = schedule?.mode === 'monthly' && nextRun === schedule.nextRun ? schedule.anchorDay : date(nextRun).getUTCDate();
  const validRun = /^\d{4}-\d{2}-\d{2}$/.test(nextRun) && nextRun > today;
  const monthly = mode === 'monthly';
  async function save(disable: boolean) {
    setSaving(true); setError('');
    try {
      const body = disable ? { mode: 'off' } : { mode, nextRun, email: sendEmail ? email.trim() : '',
        ...(!monthly && { startDate: range.startDate, endDate: range.endDate }) };
      onSave(await api<Settings>(base, { method: 'PATCH', body: { ...body, scope: settings.scope } }));
    } catch (err) { setError((err as Error).message); }
    finally { setSaving(false); }
  }
  return <Modal title="Schedule reports" subtitle={settings.businessName + ' · 8:10 AM Arizona time'} onClose={() => !saving && onClose()}>
    <form onSubmit={event => { event.preventDefault(); void save(false); }} className="space-y-4">
      <fieldset disabled={saving} className="grid min-w-0 gap-4 sm:grid-cols-2">
        <Field label="Frequency">
          <select className={inputClass} value={mode} onChange={e => setMode(e.target.value as Schedule['mode'])}>
            <option value="monthly">Monthly</option><option value="once">One time</option>
          </select>
        </Field>
        <Field label={monthly ? 'Next run' : 'Run on'} className="min-w-0">
          <input className={inputClass} type="date" required min={offset(today, 1)} value={nextRun} onChange={e => setNextRun(e.target.value)} />
        </Field>
        {monthly ? validRun && <div className="rounded-xl bg-slate-50 p-3 text-sm text-slate-700 sm:col-span-2">
          <p className="font-bold">Next report covers {label(monthlyPeriod(nextRun, anchor))}</p>
          <p className="mt-1">Runs on day {anchor} of each month{anchor > 28 ? ' or the last day of shorter months' : ''}. Each report counts jobs completed during the period, including earlier bookings.</p>
        </div> : <DateFields range={range} onChange={setRange} max={validRun ? offset(nextRun, -1) : today} />}
        <div className="space-y-2 border-t border-slate-200 pt-2 sm:col-span-2">
          <Toggle label="Email each scheduled report" checked={sendEmail} onChange={setSendEmail} disabled={!emailReady && !sendEmail}
            detail={emailReady ? 'Reports stay in history. If any job is unverified, ChatDaddy holds the email for review.' : 'Email delivery needs to be configured.'} />
          {sendEmail && <Field label="Client email"><input type="email" className={inputClass} required autoComplete="off" value={email}
            onChange={e => setEmail(e.target.value)} /></Field>}
          {sendEmail && <p className="text-xs text-slate-600">Use an authorized business address. The report includes customer names and invoice details.</p>}
        </div>
      </fieldset>
      {!cronReady && <ErrorNote>Automatic reports need the scheduled task configured on the server.</ErrorNote>}
      {!jobberReady && <ErrorNote>Connect Jobber before enabling a report schedule.</ErrorNote>}
      {error && <ErrorNote>{error}</ErrorNote>}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {schedule && <button type="button" disabled={saving} className="mr-auto p-2 text-sm font-bold text-rose-700" onClick={() => void save(true)}>Turn off schedule</button>}
        <button type="button" className={secondaryButton} disabled={saving} onClick={onClose}>Cancel</button>
        <button className={primaryButton} disabled={saving || !cronReady || !jobberReady || (sendEmail && !emailReady)}>{saving ? 'Saving…' : 'Save schedule'}</button>
      </div>
    </form>
  </Modal>;
}

function Status({ row }: { row: Row }) {
  const tone = row.billable ? 'bg-emerald-50 text-emerald-800' : row.status === 'cancelled' ? 'bg-slate-100 text-slate-600'
    : row.status === 'upcoming' ? 'bg-sky-50 text-sky-800' : 'bg-amber-50 text-amber-900';
  return <>
    <span className={`inline-block rounded-full px-2 py-1 text-xs font-bold print:p-0 print:text-black ${tone}`}>{statuses[row.status]}</span>
    {row.status === 'completed' && !row.billable && <span className="block text-xs font-semibold">Not billed</span>}
    {row.reason && <span className="mt-1 block max-w-60 text-xs text-slate-600">{row.reason}</span>}
  </>;
}

function cell(row: Row, key: SortKey) {
  switch (key) {
    case 'name': return <><b>{row.name || '—'}</b>{row.carriedOver && <span className="block text-xs text-slate-600">Carried over</span>}</>;
    case 'status': return <Status row={row} />;
    case 'bookedOn': case 'completedOn': case 'invoicedOn': return row[key] ? numericDate.format(date(row[key])) : '—';
    case 'revenueCents': return row.revenueCents == null ? '—' : usd(row.revenueCents);
    default: return row[key] || '—';
  }
}

// Printing includes every row, even when the on-screen table is filtered.
const reportStyles = `
@media print {
  body, #root > div { background: white !important; }
  body > :not(#root), #root header, #root [role="status"] { display: none !important; }
  #root main { padding: 0; }
  [data-client-report] th, [data-client-report] td { padding: 7pt 3pt; font-size: 9pt; }
  [data-client-report] tr { break-inside: avoid; }
}
@media screen and (min-width: 851px) and (max-width: 1050px) {
  [data-client-report] :is(th, td) { font-size: 12px; padding-inline: 5px; }
}
@media screen and (max-width: 850px) {
  [data-client-report] :is(table, tbody) { display: block; }
  [data-client-report] thead { position: absolute; width: 1px; height: 1px; clip-path: inset(50%); overflow: hidden; }
  [data-client-report] tbody tr:not(.hidden) { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; padding: 1rem; }
  [data-client-report] td { padding: 0; min-width: 0; }
  [data-client-report] td::before { display: block; content: attr(data-label); font-size: 12px; color: #475569; }
  [data-client-report] td:first-child { font-size: 16px; }
  [data-client-report] td:first-child::before { display: none; }
  [data-client-report] [data-key="jobNumber"] { grid-area: 1 / 2; text-align: right; }
  [data-client-report] [data-key="status"] { grid-area: 2 / 1; }
  [data-client-report] [data-key="revenueCents"] { grid-area: 2 / 2; }
  [data-client-report] :is([data-key="completedOn"], [data-key="invoiceNumber"]) { text-align: right; }
}
`;

const compare = new Intl.Collator('en-US', { numeric: true, sensitivity: 'base' });
function ReportTable({ rows }: { rows: Row[] }) {
  const [filter, setFilter] = useState('');
  const [sort, setSort] = useState<SortKey>('bookedOn');
  const [direction, setDirection] = useState(1);
  const sorted = [...rows].sort((a, b) => {
    const left = a[sort], right = b[sort];
    if (left == null || right == null) return Number(left == null) - Number(right == null);
    return direction * (typeof left === 'number' ? left - Number(right) : compare.compare(left, String(right)));
  });
  if (!rows.length) return <p className="border-t border-slate-200 p-5 text-sm text-slate-600">No ChatDaddy bookings in this date range.</p>;
  return <>
    <div className="flex flex-wrap items-center gap-2 px-4 pb-3 sm:px-5 print:hidden">
      <select aria-label="Filter by status" className={inputClass + ' min-w-0 max-w-48 max-[851px]:flex-1 max-sm:px-2'} value={filter} onChange={e => setFilter(e.target.value)}>
        <option value="">All statuses ({rows.length})</option>
        {Object.entries(statuses).map(([key, text]) => {
          const count = rows.filter(r => r.status === key).length;
          return count > 0 && <option key={key} value={key}>{text} ({count})</option>;
        })}
      </select>
      <select className={inputClass + ' min-w-0 max-w-56 flex-1 min-[851px]:hidden max-sm:px-2'} aria-label="Sort rows" value={sort + ':' + direction}
        onChange={e => { const [key, dir] = e.target.value.split(':'); setSort(key as SortKey); setDirection(Number(dir)); }}>
        {columns.flatMap(([key, text]) => [1, -1].map(dir => <option key={key + dir} value={key + ':' + dir}>{text} {dir > 0 ? '↑' : '↓'}</option>))}
      </select>
      {filter && <span className="text-xs text-slate-600">Totals, print and CSV include all rows.</span>}
    </div>
    <table aria-label="ChatDaddy bookings" className="w-full table-fixed text-left text-sm tabular-nums text-slate-800 print:table-auto">
      <thead className="bg-[#495889] text-white print:bg-white print:text-black">
        <tr>{columns.map(([key, text]) => {
          const active = key === sort;
          const Icon = !active ? ArrowUpDown : direction === 1 ? ArrowUp : ArrowDown;
          return <th key={key} scope="col" aria-label={text} aria-sort={active ? direction === 1 ? 'ascending' : 'descending' : 'none'}
            className={`px-2 py-3 first:w-[17%] first:pl-5 last:pr-5 last:text-right print:w-auto ${key === 'status' ? 'w-[16%]' : key.endsWith('Number') ? 'w-[9%]' : ''}`}>
            <button type="button" className="inline-flex items-center gap-1 text-left max-[851px]:hidden print:inline-flex" onClick={() => { setSort(key); setDirection(active ? -direction : 1); }}>
              {text}<Icon size={13} className="shrink-0 print:hidden" /></button>
          </th>;
        })}</tr>
      </thead>
      <tbody className="divide-y divide-slate-200">{sorted.map((row, i) =>
        <tr key={i} className={'even:bg-slate-50 hover:bg-orange-50/60 ' + (filter && row.status !== filter ? 'hidden print:table-row' : '')}>
          {columns.map(([key, text]) => <td key={key} data-key={key} data-label={text} className="px-2 py-3 align-top wrap-anywhere first:pl-5 last:pr-5 last:text-right last:font-bold">{cell(row, key)}</td>)}
        </tr>)}</tbody>
    </table>
  </>;
}

export function ClientReport({ report }: { report: Report }) {
  const { totals: t, rows } = report;
  const missingRevenue = rows.filter(row => row.billable && row.revenueCents == null).length;
  const metrics = [['Jobs listed', t.listed], ['Billable jobs', t.billableCount], ['Invoice revenue', missingRevenue && missingRevenue === t.billableCount ? 'Pending' : usd(t.revenueCents)], ['Commission', usd(t.commissionCents)]];
  return <article data-client-report className="scroll-mt-36 overflow-hidden rounded-2xl border border-slate-200 bg-white print:overflow-visible print:border-none">
    <style>{reportStyles}</style>
    <div className="space-y-4 p-4 sm:p-5 print:px-0">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="text-xs font-bold text-slate-600">ChatDaddy booking report · {report.businessName}</p>
          <h2 className="text-xl font-extrabold text-slate-900">{label(report)}</h2>
          <p className="text-xs text-slate-600">{modes[report.mode]} · Generated {timestamp.format(new Date(report.generatedAt))} Arizona time<span className="print:hidden"> · {emailLabels[report.emailStatus]}</span></p>
        </div>
        <div className="flex flex-wrap gap-2 print:hidden">
          <button type="button" className={secondaryButton} onClick={() => window.print()}><Printer size={16} />Print / PDF</button>
          <a className={secondaryButton} href={`${base}/csv?id=${encodeURIComponent(report.id)}`} download><Download size={16} />Download CSV</a>
        </div>
      </div>
      <dl className="grid grid-cols-2 gap-3 rounded-xl bg-slate-50 p-4 sm:grid-cols-4 print:grid-cols-4">
        {metrics.map(([text, value]) => <div key={text}><dt className="text-xs font-bold text-slate-600">{text}</dt>
          <dd className="text-xl font-extrabold tabular-nums wrap-anywhere">{value}</dd></div>)}
      </dl>
      {report.cutoffVersion ? <p className="text-sm text-slate-600">
        Date Completed is the later of job closure and final visit completion in Jobber.
        {' '}Earlier bookings count when completed in this period. Jobs completed after {numericDate.format(date(report.endDate))} Arizona time carry forward.
      </p> : <p role="alert" className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
        This older report did not save completion dates. Its totals may include jobs completed after the period ended. Run the report again to apply the billing cutoff.
      </p>}
      {missingRevenue > 0 && <p className="text-sm text-amber-900">The revenue total excludes {missingRevenue} completed {missingRevenue === 1 ? 'job' : 'jobs'} without a verified invoice amount.</p>}
      {t.unverifiedCount > 0 && <p role="alert" className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
        {t.unverifiedCount} {t.unverifiedCount === 1 ? 'job needs' : 'jobs need'} verification and {t.unverifiedCount === 1 ? 'is' : 'are'} excluded from billing.
        <span className="print:hidden"> Check Jobber, then run a new report.</span>
      </p>}
    </div>
    <ReportTable rows={rows} />
  </article>;
}

export default function ClientReports() {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [range, setRange] = useState<Range>({ startDate: '', endDate: '' });
  const [report, setReport] = useState<Report | null>(null);
  const [editing, setEditing] = useState(false), [notice, setNotice] = useState('');
  const [busy, setBusy] = useState('Loading reports…'), [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const focusReport = useRef(false);

  useEffect(() => {
    if (!report || !focusReport.current) return;
    focusReport.current = false;
    document.querySelector('[data-client-report]')?.scrollIntoView({ block: 'start' });
  }, [report]);

  useEffect(() => {
    const request = new AbortController();
    const { signal } = request;
    async function load() {
      setBusy('Loading reports…'); setError(''); setReport(null); setNotice('');
      const result = await api<Settings>(base, { signal });
      if (signal.aborted) return;
      setSettings(result);
      const cycle = result.previousCycle;
      const saved = cycle ? result.history.find(item => item.cutoffVersion && item.startDate === cycle.startDate && item.endDate === cycle.endDate) : result.history[0];
      setRange(reportRange(cycle ?? saved ?? previousMonth(result.today)));
      if (saved) {
        const latest = await api<Report>(base + '?id=' + encodeURIComponent(saved.id), { signal });
        if (!signal.aborted) setReport(latest);
      }
    }
    load().catch(err => { if (!signal.aborted) setError(err.message); })
      .finally(() => { if (!signal.aborted) setBusy(''); });
    return () => request.abort();
  }, [revision]);

  async function openReport(id?: string) {
    if (!settings || busy) return;
    setBusy(id ? 'Opening report…' : 'Checking jobs with Jobber…'); setError(''); setNotice(''); setReport(null);
    try {
      const result = id ? await api<Report>(base + '?id=' + encodeURIComponent(id))
        : await api<Report>(base, { method: 'POST', body: { ...range, scope: settings.scope } });
      focusReport.current = true;
      setReport(result);
      if (id) setRange(reportRange(result));
      else {
        const { rows, ...summary } = result;
        setSettings({ ...settings, history: [summary, ...settings.history] });
      }
    } catch (err) { setError((err as Error).message); }
    finally { setBusy(''); }
  }

  const schedule = settings?.schedule;
  const previousCycle = settings?.previousCycle;
  function changeRange(next: Range) {
    setRange(next);
    if (report && (report.startDate !== next.startDate || report.endDate !== next.endDate)) setReport(null);
  }
  return <>
    <section className="space-y-4 rounded-2xl border border-slate-200 bg-white p-4 sm:p-5 print:hidden">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-extrabold">Client reports</h2>
          {settings && <p className="text-sm text-slate-600">{settings.businessName} · {settings.jobberReady ? 'Jobber connected' : 'Jobber disconnected'}</p>}
        </div>
        <div className="flex items-center gap-2">
          <button type="button" className={secondaryButton} disabled={!settings || !!busy} onClick={() => { setEditing(true); setNotice(''); }}>
            <CalendarClock size={16} />{schedule ? 'Edit schedule' : 'Schedule reports'}
          </button>
          <button type="button" aria-label="Refresh reports" title="Refresh reports" className={secondaryButton} disabled={!!busy} onClick={() => setRevision(r => r + 1)}><RefreshCw size={16} /></button>
        </div>
      </div>
      {settings && <>
        {schedule && <p className="rounded-xl bg-slate-50 p-3 text-sm text-slate-700 wrap-anywhere">
          <b>{modes[schedule.mode]} · {calendar.format(date(schedule.nextRun))} at 8:10 AM</b> · {label(schedule)} · {schedule.email ? 'Email to ' + schedule.email : 'Save only'}
        </p>}
        {!settings.jobberReady && <p role="alert" className="text-sm text-amber-900">Reconnect Jobber to verify completions. Unverified jobs stay off the bill.</p>}
        {schedule && !settings.cronReady && <ErrorNote>The scheduled task needs server configuration before reports can run automatically.</ErrorNote>}
        <form onSubmit={e => { e.preventDefault(); void openReport(); }}>
          <fieldset disabled={!!busy} className="grid min-w-0 items-end gap-3 min-[355px]:grid-cols-2 sm:grid-cols-[1fr_1fr_auto]">
            <DateFields range={range} onChange={changeRange} max={settings.today} />
            <button className={primaryButton + ' max-sm:col-span-full'}><FileSpreadsheet size={16} />Run report</button>
          </fieldset>
          {previousCycle && <button type="button" className="mt-2 py-1 text-left text-xs font-bold text-slate-700 underline underline-offset-2" disabled={!!busy}
            onClick={() => changeRange(reportRange(previousCycle))}>Use last billing cycle · {label(previousCycle)}</button>}
          <p className="mt-2 text-xs text-slate-600">Counts jobs completed in this period, including jobs booked earlier. Both dates are inclusive in Arizona time. Saves a copy without sending email or changing statements.</p>
        </form>
        {settings.history.length > 0 && <Field label="Saved reports">
          <select className={inputClass + ' truncate'} disabled={!!busy} value={report?.id ?? ''} onChange={e => void openReport(e.target.value)}>
            <option value="" disabled>Choose a report</option>
            {settings.history.map(item => <option key={item.id} value={item.id}>
              {label(item)} · {modes[item.mode]} · {timestamp.format(new Date(item.generatedAt))} · {emailLabels[item.emailStatus]}
            </option>)}
          </select>
        </Field>}
      </>}
      {busy && <p role="status" className="flex items-center gap-2 text-sm text-slate-700"><Loader2 size={16} className="animate-spin" />{busy}</p>}
      {notice && <p role="status" className="text-sm font-semibold text-emerald-800">{notice}</p>}
      {error && <ErrorNote>{error}</ErrorNote>}
    </section>
    {report && <ClientReport key={report.id} report={report} />}
    {editing && settings && <ScheduleEditor settings={settings} initialRange={range} onClose={() => setEditing(false)}
      onSave={result => {
        setSettings(result); setEditing(false);
        setNotice(result.schedule ? 'Report schedule saved.' : 'Report schedule turned off.');
      }} />}
  </>;
}

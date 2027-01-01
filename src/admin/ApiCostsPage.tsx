import React, { useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { api } from '../lib/api';
import { azDate } from './DashboardContext';
import { ErrorNote, Field, inputClass, secondaryButton } from './ui';

interface Costs {
  calls: number;
  actualUsd: number | null;
  estimatedUsd: number | null;
  unpricedCalls: number;
}
interface UsageRow extends Costs {
  provider: string;
  operation: string;
  model: string | null;
  units: Record<string, number>;
}
interface MonthlyReport {
  month: string;
  totals: Costs;
  rows: UsageRow[];
}

const providers: Record<string, string> = {
  openai: 'OpenAI', gemini: 'Gemini', google: 'Google Maps', twilio: 'Twilio', sendgrid: 'SendGrid', gmail: 'Gmail',
};
const operations: Record<string, string> = {
  interpret: 'Interpret a message', speak: 'Generate a reply', geocode: 'Address lookup',
  autocomplete: 'Address suggestions', place_details: 'Place details', route_matrix: 'Route matrix',
  sms: 'Text message', verify_sms: 'Verification by text', verify_email: 'Verification by email',
  verify_check: 'Verification check', email: 'Email delivery',
};
const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 6 });
const count = new Intl.NumberFormat('en-US');
function cost(value: number | null) {
  if (value == null) return '—';
  if (value > 0 && value < 0.000001) return '<$0.000001';
  return usd.format(value);
}
function words(key: string) {
  return key.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[._-]+/g, ' ').toLowerCase();
}
function usageLabel([unit, n]: [string, number]) {
  const label = words(unit);
  const noun = n === 1 ? label.replace(/\b(token|request|element|message|segment|verification|email)s$/, '$1') : label;
  return `${count.format(n)} ${noun}`;
}
function monthName(month: string) {
  return new Date(`${month}-15T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'America/Phoenix' });
}

export function CostReport({ report }: { report: MonthlyReport }) {
  const { totals, rows } = report;
  if (!rows.length) return <p role="status" className="rounded-2xl border border-slate-200 bg-white p-6 text-sm text-slate-600">No API usage was recorded for {monthName(report.month)}.</p>;

  const groups = new Map<string, UsageRow[]>();
  for (const row of rows) {
    if (!groups.has(row.provider)) groups.set(row.provider, []);
    groups.get(row.provider)!.push(row);
  }
  const metrics = [
    ['Actual charges', cost(totals.actualUsd), 'Reported by providers'],
    ['Estimated charges', cost(totals.estimatedUsd), 'Calculated from usage'],
    ['API calls', count.format(totals.calls), 'Recorded this month'],
    ['Unpriced calls', count.format(totals.unpricedCalls), 'Excluded from charge totals'],
  ];
  return <>
    <dl aria-label="Monthly usage totals" className="grid grid-cols-2 gap-3 lg:grid-cols-4">
      {metrics.map(([label, value, detail]) => <div key={label} className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-5">
        <dt className="text-sm font-semibold text-slate-600">{label}</dt>
        <dd className="mt-1 break-words text-xl font-extrabold tabular-nums tracking-tight text-slate-900 sm:text-2xl">{value}</dd>
        <dd className="mt-1 text-xs text-slate-500">{detail}</dd>
      </div>)}
    </dl>
    {Array.from(groups, ([provider, items]) => <section key={provider} className="rounded-2xl border border-slate-200 bg-white">
      <h2 className="border-b border-slate-200 px-4 py-3 font-extrabold text-slate-900 sm:px-5">{providers[provider] || provider}</h2>
      <ul className="divide-y divide-slate-100">
        {items.map(row => <li key={JSON.stringify([row.operation, row.model])} className="grid gap-3 p-4 sm:grid-cols-[minmax(11rem,2fr)_minmax(20rem,3fr)] sm:items-center sm:p-5">
          <div className="min-w-0">
            <h3 className="font-bold text-slate-800 first-letter:uppercase">{operations[row.operation] || words(row.operation)}</h3>
            {row.model && <p className="break-all text-xs text-slate-600">{row.model}</p>}
            {Object.keys(row.units).length > 0 && <p className="mt-1 text-xs text-slate-500">{Object.entries(row.units).map(usageLabel).join(' · ')}</p>}
          </div>
          <dl className="grid grid-cols-4 gap-2 text-xs text-slate-600">
            {[
              ['Calls', count.format(row.calls)],
              ['Actual', cost(row.actualUsd)],
              ['Estimated', cost(row.estimatedUsd)],
              ['Unpriced', count.format(row.unpricedCalls)],
            ].map(([label, value]) => <div key={label}><dt>{label}</dt><dd className="mt-1 break-words font-bold tabular-nums text-slate-900">{value}</dd></div>)}
          </dl>
        </li>)}
      </ul>
    </section>)}
    <p className="text-xs text-slate-600">A dash means no amount was recorded. AI estimates use token usage. Google Maps estimates use list prices before free allowances or discounts.</p>
  </>;
}

export function ApiCostsPage() {
  const [month, setMonth] = useState(() => azDate(Date.now()).slice(0, 7));
  const [refresh, setRefresh] = useState(0);
  const [report, setReport] = useState<MonthlyReport | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    setReport(null);
    setError('');
    if (month) {
      api<MonthlyReport>(`/api/admin/api-costs?month=${encodeURIComponent(month)}`, { signal: controller.signal })
        .then(result => { if (!controller.signal.aborted) setReport(result); })
        .catch(reason => { if (!controller.signal.aborted) setError(reason.message || 'The report could not be loaded.'); });
    }
    return () => controller.abort();
  }, [month, refresh]);

  return <section className="space-y-5">
    <div className="flex flex-wrap items-end justify-between gap-4">
      <div>
        <h1 className="text-2xl font-black tracking-tight text-slate-900 sm:text-3xl">API costs</h1>
        <p className="mt-1 text-sm text-slate-600">Server-side usage recorded since tracking began. Months follow Arizona time. All amounts are in USD.</p>
      </div>
      <div className="flex items-end gap-2">
        <Field label="Report month"><input type="month" className={inputClass} value={month} onChange={event => setMonth(event.target.value)} /></Field>
        <button type="button" className={secondaryButton} aria-label="Refresh cost report" title="Refresh cost report" disabled={!month || (!report && !error)} onClick={() => setRefresh(value => value + 1)}><RefreshCw size={16} /></button>
      </div>
    </div>
    {!month ? <p className="text-sm text-slate-600">Choose a month to view its API usage.</p> : error ? <ErrorNote>{error}</ErrorNote> : report?.month === month ? <CostReport report={report} /> : <p role="status" className="text-sm text-slate-600">Loading API costs…</p>}
  </section>;
}

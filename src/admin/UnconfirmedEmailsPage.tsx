import React, { useEffect, useRef, useState } from 'react';
import { MailWarning, RefreshCw } from 'lucide-react';
import { api, ApiError } from '../lib/api';
import { askConfirm } from '../components/ConfirmDialog';
import { ErrorNote, secondaryButton, primaryButton } from './ui';

type Item = {
  id: string;
  recipient: string;
  emailType: string;
  jobReference: string;
  provider: string;
  firstAttemptAt: number | null;
  lastError: string;
  status: string;
};

const typeLabels: Record<string, string> = {
  booking_cancelled: 'Cancellation',
  booking_rescheduled: 'Reschedule',
  booking_completed: 'Completion',
  booking_invoiced: 'Invoice',
};

const when = (value: number | null) => value
  ? new Date(value).toLocaleString('en-US', { timeZone: 'America/Phoenix', dateStyle: 'medium', timeStyle: 'short' })
  : '—';

const typeLabel = (item: Item) => typeLabels[item.emailType] || item.emailType;
const jobLabel = (item: Item) => {
  const match = item.jobReference.match(/Job\s+\S+/i);
  return match ? match[0] : item.jobReference;
};

export function UnconfirmedEmailsPage() {
  const [items, setItems] = useState<Item[] | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [rowAlerts, setRowAlerts] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const firstActionRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const pendingFocus = useRef<string | 'heading' | null>(null);

  const load = async () => {
    setError('');
    try {
      const result = await api<{ items: Item[] }>('/api/admin/unconfirmed-emails');
      setItems(result.items || []);
    } catch (reason) {
      setError((reason as Error).message || 'Unconfirmed emails could not be loaded.');
    }
  };

  useEffect(() => { void load(); }, []);

  useEffect(() => {
    if (!pendingFocus.current || items == null) return;
    const target = pendingFocus.current;
    pendingFocus.current = null;
    if (target === 'heading' || !items.some((item) => item.id === target)) headingRef.current?.focus();
    else firstActionRefs.current[target]?.focus();
  }, [items]);

  const nextFocusTarget = (id: string) => {
    const list = items || [];
    const index = list.findIndex((item) => item.id === id);
    return list[index + 1]?.id || 'heading';
  };

  const alreadyHandled = (reason: unknown) => reason instanceof ApiError && (reason.status === 409 || reason.code === 'ALREADY_HANDLED');

  const finishHandled = async (item: Item) => {
    pendingFocus.current = nextFocusTarget(item.id);
    setNotice(`The ${typeLabel(item)} email for ${jobLabel(item)} was already handled. The list has been updated.`);
    setRowAlerts((current) => {
      const next = { ...current };
      delete next[item.id];
      return next;
    });
    await load();
  };

  const resend = async (item: Item) => {
    const ok = await askConfirm({
      title: `Resend ${typeLabel(item)} email for ${jobLabel(item)}?`,
      message: `The original email may already have been delivered. Resending may send a duplicate to ${item.recipient}.`,
      confirmLabel: 'Resend email',
      cancelLabel: 'Cancel',
      danger: true,
      brand: 'admin',
    });
    if (!ok) return;
    setBusy(true);
    setError('');
    try {
      const result = await api<{ resent?: boolean; error?: string }>('/api/admin/unconfirmed-emails/resend', { method: 'POST', body: { id: item.id } });
      if (result.resent === false) {
        setRowAlerts((current) => ({
          ...current,
          [item.id]: `Resend to ${item.recipient} was not confirmed: ${result.error || 'the provider did not confirm the send'}. Check the provider log before trying again.`,
        }));
        return;
      }
      pendingFocus.current = nextFocusTarget(item.id);
      await load();
    } catch (reason) {
      if (alreadyHandled(reason)) await finishHandled(item);
      else setError((reason as Error).message || 'The email could not be resent.');
    } finally {
      setBusy(false);
    }
  };

  const handle = async (item: Item) => {
    const ok = await askConfirm({
      title: 'Mark as handled?',
      message: `This dismisses the unconfirmed ${typeLabel(item)} email for ${jobLabel(item)} without sending it again.`,
      confirmLabel: 'Mark as handled',
      cancelLabel: 'Cancel',
      brand: 'admin',
    });
    if (!ok) return;
    setBusy(true);
    setError('');
    try {
      await api('/api/admin/unconfirmed-emails/handle', { method: 'POST', body: { id: item.id } });
      pendingFocus.current = nextFocusTarget(item.id);
      await load();
    } catch (reason) {
      if (alreadyHandled(reason)) await finishHandled(item);
      else setError((reason as Error).message || 'The email could not be marked as handled.');
    } finally {
      setBusy(false);
    }
  };

  const actions = (item: Item, stacked: boolean) => (
    <div className={stacked ? 'flex flex-col gap-2' : 'flex flex-wrap gap-2'}>
      <button
        ref={(node) => { firstActionRefs.current[item.id] = node; }}
        type="button"
        className={`${primaryButton} ${stacked ? 'w-full' : ''}`}
        disabled={busy}
        aria-label={`Resend email for ${jobLabel(item)}`}
        onClick={() => void resend(item)}
      >
        <MailWarning size={16} /> Resend
      </button>
      <button
        type="button"
        className={`${secondaryButton} ${stacked ? 'w-full' : ''}`}
        disabled={busy}
        aria-label={`Mark as handled for ${jobLabel(item)}`}
        onClick={() => void handle(item)}
      >
        Mark as handled
      </button>
    </div>
  );

  const rowAlert = (item: Item) => rowAlerts[item.id]
    ? <p role="alert" className="mt-2 text-sm font-semibold text-rose-700">{rowAlerts[item.id]}</p>
    : null;

  return (
    <section className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 ref={headingRef} tabIndex={-1} className="text-2xl font-black tracking-tight text-slate-900 sm:text-3xl">Unconfirmed emails</h1>
          <p className="mt-1 text-sm text-slate-600">Lifecycle and cancellation emails whose provider result is unconfirmed, or whose send started more than 15 minutes ago. Nothing here is resent automatically.</p>
        </div>
        <button type="button" className={secondaryButton} onClick={() => void load()} aria-label="Refresh unconfirmed emails" disabled={busy}>
          <RefreshCw size={16} /> Refresh
        </button>
      </div>
      {notice && <p role="status" className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm font-semibold text-amber-900">{notice}</p>}
      {error && <ErrorNote>{error}</ErrorNote>}
      {items == null && !error ? <p role="status" className="text-sm text-slate-600">Loading unconfirmed emails…</p> : null}
      {items && items.length === 0 ? (
        <p role="status" className="rounded-2xl border border-slate-200 bg-white p-6 text-sm text-slate-600">No unconfirmed lifecycle or cancellation emails need review.</p>
      ) : null}
      {items && items.length > 0 ? (
        <>
          <div className="space-y-3 md:hidden">
            {items.map((item) => (
              <article key={item.id} className="rounded-3xl border border-slate-200 bg-white p-4 space-y-3">
                <dl className="space-y-2 text-sm">
                  <div><dt className="text-xs font-bold uppercase tracking-wide text-slate-500">Recipient</dt><dd className="font-semibold text-slate-800">{item.recipient}</dd></div>
                  <div><dt className="text-xs font-bold uppercase tracking-wide text-slate-500">Email type</dt><dd>{typeLabel(item)}</dd></div>
                  <div><dt className="text-xs font-bold uppercase tracking-wide text-slate-500">Job / appointment</dt><dd>{item.jobReference}</dd></div>
                  <div><dt className="text-xs font-bold uppercase tracking-wide text-slate-500">Provider</dt><dd>{item.provider}</dd></div>
                  <div><dt className="text-xs font-bold uppercase tracking-wide text-slate-500">Arizona time</dt><dd>{when(item.firstAttemptAt)}</dd></div>
                  <div><dt className="text-xs font-bold uppercase tracking-wide text-slate-500">Last error</dt><dd className="text-slate-600">{item.lastError || '—'}</dd></div>
                </dl>
                {rowAlert(item)}
                {actions(item, true)}
              </article>
            ))}
          </div>
          <div className="hidden overflow-x-auto rounded-3xl border border-slate-200 bg-white md:block">
            <table className="min-w-full text-left text-sm">
              <caption className="sr-only">Unconfirmed lifecycle and cancellation emails</caption>
              <thead className="bg-slate-50 text-xs font-extrabold uppercase tracking-wide text-slate-500">
                <tr>
                  <th scope="col" className="px-4 py-3">Recipient</th>
                  <th scope="col" className="px-4 py-3">Email type</th>
                  <th scope="col" className="px-4 py-3">Job / appointment</th>
                  <th scope="col" className="px-4 py-3">Provider</th>
                  <th scope="col" className="px-4 py-3">Arizona time</th>
                  <th scope="col" className="px-4 py-3">Last error</th>
                  <th scope="col" className="px-4 py-3">Actions</th>
                </tr>
              </thead>
              <tbody>
                {items.map((item) => (
                  <tr key={item.id} className="border-t border-slate-100 align-top">
                    <td className="px-4 py-3 font-semibold text-slate-800">{item.recipient}</td>
                    <td className="px-4 py-3">{typeLabel(item)}</td>
                    <td className="px-4 py-3">{item.jobReference}</td>
                    <td className="px-4 py-3">{item.provider}</td>
                    <td className="px-4 py-3 whitespace-nowrap">{when(item.firstAttemptAt)}</td>
                    <td className="px-4 py-3 text-slate-600">
                      {item.lastError || '—'}
                      {rowAlert(item)}
                    </td>
                    <td className="px-4 py-3">{actions(item, false)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      ) : null}
    </section>
  );
}

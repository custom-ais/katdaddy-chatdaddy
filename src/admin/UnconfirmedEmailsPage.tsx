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

type RowAlert = { text: string; attempt: number };
type PendingAction = { id: string; action: 'resend' | 'handle' };
type FocusTarget = string | 'heading' | { triggerId: string; action: 'resend' | 'handle' };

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
const typeSentence = (item: Item) => typeLabel(item).toLowerCase();
const jobLabel = (item: Item) => {
  const match = item.jobReference.match(/Job\s+\S+/i);
  return match ? match[0] : item.jobReference;
};
const trimError = (value: string) => value.replace(/[.!?]+$/g, '').trim();
const desktopLayout = () => typeof window !== 'undefined' && window.matchMedia('(min-width: 768px)').matches;

export function UnconfirmedEmailsPage() {
  const [items, setItems] = useState<Item[] | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [noticeTone, setNoticeTone] = useState<'success' | 'warning'>('warning');
  const [rowAlerts, setRowAlerts] = useState<Record<string, RowAlert>>({});
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<PendingAction | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const cardActionRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const tableActionRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const pendingFocus = useRef<FocusTarget | null>(null);
  const [focusTick, setFocusTick] = useState(0);
  const alertAttempts = useRef<Record<string, number>>({});

  const queueFocus = (target: FocusTarget) => {
    pendingFocus.current = target;
    setFocusTick((tick) => tick + 1);
  };

  const load = async () => {
    setError('');
    try {
      const result = await api<{ items: Item[] }>('/api/admin/unconfirmed-emails');
      setItems(result.items || []);
      return true;
    } catch (reason) {
      setError((reason as Error).message || 'Unconfirmed emails could not be loaded.');
      return false;
    }
  };

  useEffect(() => { void load(); }, []);

  const visibleActions = () => (desktopLayout() ? tableActionRefs.current : cardActionRefs.current);

  const focusVisible = (target: FocusTarget, list: Item[] | null) => {
    if (target === 'heading' || (typeof target === 'string' && !(list || []).some((item) => item.id === target))) {
      headingRef.current?.focus();
      return;
    }
    if (typeof target === 'string') {
      visibleActions()[`${target}:resend`]?.focus();
      return;
    }
    const trigger = visibleActions()[`${target.triggerId}:${target.action}`];
    if (trigger && !trigger.disabled) trigger.focus();
    else headingRef.current?.focus();
  };

  useEffect(() => {
    if (!pendingFocus.current || items == null || busy) return;
    const target = pendingFocus.current;
    pendingFocus.current = null;
    focusVisible(target, items);
  }, [items, busy, focusTick]);

  const nextFocusTarget = (id: string, list = items || []) => {
    const index = list.findIndex((item) => item.id === id);
    return list[index + 1]?.id || 'heading';
  };

  const alreadyHandled = (reason: unknown) => reason instanceof ApiError && (reason.status === 409 || reason.code === 'ALREADY_HANDLED');

  const clearRowAlert = (id: string) => {
    setRowAlerts((current) => {
      if (!current[id]) return current;
      const next = { ...current };
      delete next[id];
      return next;
    });
  };

  const finishHandled = async (item: Item) => {
    const remaining = (items || []).filter((row) => row.id !== item.id);
    queueFocus(nextFocusTarget(item.id));
    setItems(remaining);
    setNoticeTone('warning');
    setNotice(`The ${typeSentence(item)} email for ${jobLabel(item)} was already handled.`);
    clearRowAlert(item.id);
    const refreshed = await load();
    setNotice(refreshed
      ? `The ${typeSentence(item)} email for ${jobLabel(item)} was already handled. The list has been updated.`
      : `The ${typeSentence(item)} email for ${jobLabel(item)} was already handled. Couldn't refresh the list. Try Refresh.`);
  };

  const beginAction = (item: Item, action: 'resend' | 'handle') => {
    pendingFocus.current = null;
    setBusy(true);
    setPending({ id: item.id, action });
    setError('');
    setNotice('');
    clearRowAlert(item.id);
  };

  const resend = async (item: Item) => {
    const ok = await askConfirm({
      title: `Resend ${typeSentence(item)} email for ${jobLabel(item)}?`,
      message: `The original email may already have been delivered. Resending may send a duplicate to ${item.recipient}.`,
      confirmLabel: 'Resend email',
      cancelLabel: 'Cancel',
      danger: true,
      brand: 'admin',
    });
    if (!ok) return;
    beginAction(item, 'resend');
    try {
      const result = await api<{ resent?: boolean; error?: string }>('/api/admin/unconfirmed-emails/resend', { method: 'POST', body: { id: item.id } });
      if (result.resent === false) {
        const attempt = (alertAttempts.current[item.id] || 0) + 1;
        alertAttempts.current[item.id] = attempt;
        const detail = trimError(result.error || 'the provider did not confirm the send');
        setRowAlerts((current) => ({
          ...current,
          [item.id]: {
            attempt,
            text: `Resend to ${item.recipient} was not confirmed: ${detail}. Check the provider log before trying again.`,
          },
        }));
        queueFocus({ triggerId: item.id, action: 'resend' });
        await load();
        return;
      }
      queueFocus(nextFocusTarget(item.id));
      setNoticeTone('success');
      setNotice(`Resent the ${typeSentence(item)} email for ${jobLabel(item)}.`);
      await load();
    } catch (reason) {
      if (alreadyHandled(reason)) await finishHandled(item);
      else {
        setError((reason as Error).message || 'The email could not be resent.');
        queueFocus({ triggerId: item.id, action: 'resend' });
      }
    } finally {
      setBusy(false);
      setPending(null);
    }
  };

  const handle = async (item: Item) => {
    const ok = await askConfirm({
      title: `Mark ${typeSentence(item)} email as handled for ${jobLabel(item)}?`,
      message: `This dismisses the unconfirmed ${typeSentence(item)} email for ${jobLabel(item)} without sending it again.`,
      confirmLabel: 'Mark as handled',
      cancelLabel: 'Cancel',
      brand: 'admin',
    });
    if (!ok) return;
    beginAction(item, 'handle');
    try {
      await api('/api/admin/unconfirmed-emails/handle', { method: 'POST', body: { id: item.id } });
      queueFocus(nextFocusTarget(item.id));
      setNoticeTone('success');
      setNotice(`Marked the ${typeSentence(item)} email for ${jobLabel(item)} as handled.`);
      await load();
    } catch (reason) {
      if (alreadyHandled(reason)) await finishHandled(item);
      else {
        setError((reason as Error).message || 'The email could not be marked as handled.');
        queueFocus({ triggerId: item.id, action: 'handle' });
      }
    } finally {
      setBusy(false);
      setPending(null);
    }
  };

  const actions = (item: Item, stacked: boolean) => {
    const refs = stacked ? cardActionRefs : tableActionRefs;
    const resending = pending?.id === item.id && pending.action === 'resend';
    const saving = pending?.id === item.id && pending.action === 'handle';
    return (
      <div className={stacked ? 'flex flex-col gap-2' : 'flex flex-wrap gap-2'}>
        <button
          ref={(node) => { refs.current[`${item.id}:resend`] = node; }}
          type="button"
          className={`${primaryButton} ${stacked ? 'w-full' : ''}`}
          disabled={busy}
          aria-label={`Resend email for ${jobLabel(item)}`}
          onClick={() => void resend(item)}
        >
          <MailWarning size={16} /> {resending ? 'Resending…' : 'Resend'}
        </button>
        <button
          ref={(node) => { refs.current[`${item.id}:handle`] = node; }}
          type="button"
          className={`${secondaryButton} ${stacked ? 'w-full' : ''}`}
          disabled={busy}
          aria-label={`Mark as handled for ${jobLabel(item)}`}
          onClick={() => void handle(item)}
        >
          {saving ? 'Saving…' : 'Mark as handled'}
        </button>
      </div>
    );
  };

  const rowAlert = (item: Item) => rowAlerts[item.id]
    ? <p key={`${item.id}:${rowAlerts[item.id].attempt}`} role="alert" className="mt-2 text-sm font-semibold text-rose-700">{rowAlerts[item.id].text}</p>
    : null;

  return (
    <section className="unconfirmed-emails space-y-5">
      <style>{`.unconfirmed-emails button:disabled,.unconfirmed-emails button[aria-disabled="true"]{opacity:1;background-image:none;background-color:#F1F5F9;border:1px solid #CBD5E1;color:#334155;cursor:not-allowed;box-shadow:none}`}</style>
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 ref={headingRef} tabIndex={-1} className="text-2xl font-black tracking-tight text-slate-900 sm:text-3xl">Unconfirmed emails</h1>
          <p className="mt-1 text-sm text-slate-600">Lifecycle and cancellation emails whose provider result is unconfirmed, or whose send started more than 15 minutes ago. Nothing here is resent automatically.</p>
        </div>
        <button type="button" className={secondaryButton} onClick={() => void load()} aria-label="Refresh unconfirmed emails" disabled={busy}>
          <RefreshCw size={16} /> Refresh
        </button>
      </div>
      {notice && <p role="status" className={`rounded-xl border p-3 text-sm font-semibold ${noticeTone === 'success' ? 'border-emerald-200 bg-emerald-50 text-emerald-900' : 'border-amber-200 bg-amber-50 text-amber-900'}`}>{notice}</p>}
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
                  <div><dt className="text-xs font-bold uppercase tracking-wide text-slate-500">First attempt (Arizona time)</dt><dd>{when(item.firstAttemptAt)}</dd></div>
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
                  <th scope="col" className="px-4 py-3">First attempt (Arizona time)</th>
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

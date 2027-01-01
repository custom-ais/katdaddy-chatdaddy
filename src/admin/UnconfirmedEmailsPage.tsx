import React, { useEffect, useState } from 'react';
import { MailWarning, RefreshCw } from 'lucide-react';
import { api } from '../lib/api';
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

export function UnconfirmedEmailsPage() {
  const [items, setItems] = useState<Item[] | null>(null);
  const [error, setError] = useState('');
  const [busyId, setBusyId] = useState('');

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

  const resend = async (item: Item) => {
    const ok = await askConfirm({
      title: 'Resend this email?',
      message: 'The original email may already have arrived. Resend only if the office still needs this notice.',
      confirmLabel: 'Resend email',
      cancelLabel: 'Cancel',
      danger: true,
      brand: 'admin',
    });
    if (!ok) return;
    setBusyId(item.id);
    setError('');
    try {
      await api('/api/admin/unconfirmed-emails/resend', { method: 'POST', body: { id: item.id } });
      await load();
    } catch (reason) {
      setError((reason as Error).message || 'The email could not be resent.');
    } finally {
      setBusyId('');
    }
  };

  const handle = async (item: Item) => {
    const ok = await askConfirm({
      title: 'Mark as handled?',
      message: 'This dismisses the unconfirmed email without sending it again.',
      confirmLabel: 'Mark as handled',
      cancelLabel: 'Cancel',
      brand: 'admin',
    });
    if (!ok) return;
    setBusyId(item.id);
    setError('');
    try {
      await api('/api/admin/unconfirmed-emails/handle', { method: 'POST', body: { id: item.id } });
      await load();
    } catch (reason) {
      setError((reason as Error).message || 'The claim could not be marked as handled.');
    } finally {
      setBusyId('');
    }
  };

  return (
    <section className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-black tracking-tight text-slate-900 sm:text-3xl">Unconfirmed emails</h1>
          <p className="mt-1 text-sm text-slate-600">Lifecycle and cancellation emails whose provider result is unconfirmed, or whose send started more than 15 minutes ago. Nothing here is resent automatically.</p>
        </div>
        <button type="button" className={secondaryButton} onClick={() => void load()} aria-label="Refresh unconfirmed emails">
          <RefreshCw size={16} /> Refresh
        </button>
      </div>
      {error && <ErrorNote>{error}</ErrorNote>}
      {items == null && !error ? <p role="status" className="text-sm text-slate-600">Loading unconfirmed emails…</p> : null}
      {items && items.length === 0 ? (
        <p role="status" className="rounded-2xl border border-slate-200 bg-white p-6 text-sm text-slate-600">No unconfirmed lifecycle or cancellation emails need review.</p>
      ) : null}
      {items && items.length > 0 ? (
        <div className="overflow-x-auto rounded-3xl border border-slate-200 bg-white">
          <table className="min-w-full text-left text-sm">
            <caption className="sr-only">Unconfirmed lifecycle and cancellation emails</caption>
            <thead className="bg-slate-50 text-xs font-extrabold uppercase tracking-wide text-slate-500">
              <tr>
                <th className="px-4 py-3">Recipient</th>
                <th className="px-4 py-3">Email type</th>
                <th className="px-4 py-3">Job / appointment</th>
                <th className="px-4 py-3">Provider</th>
                <th className="px-4 py-3">First attempt</th>
                <th className="px-4 py-3">Last error</th>
                <th className="px-4 py-3">Actions</th>
              </tr>
            </thead>
            <tbody>
              {items.map((item) => (
                <tr key={item.id} className="border-t border-slate-100 align-top">
                  <td className="px-4 py-3 font-semibold text-slate-800">{item.recipient}</td>
                  <td className="px-4 py-3">{typeLabels[item.emailType] || item.emailType}</td>
                  <td className="px-4 py-3">{item.jobReference}</td>
                  <td className="px-4 py-3">{item.provider}</td>
                  <td className="px-4 py-3 whitespace-nowrap">{when(item.firstAttemptAt)}</td>
                  <td className="px-4 py-3 text-slate-600">{item.lastError || '—'}</td>
                  <td className="px-4 py-3">
                    <div className="flex flex-wrap gap-2">
                      <button type="button" className={primaryButton} disabled={busyId === item.id} onClick={() => void resend(item)}>
                        <MailWarning size={16} /> Resend
                      </button>
                      <button type="button" className={secondaryButton} disabled={busyId === item.id} onClick={() => void handle(item)}>
                        Mark as handled
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </section>
  );
}

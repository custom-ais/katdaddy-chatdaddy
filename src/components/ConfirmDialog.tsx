// Branded confirmation dialogs in place of the browser's confirm() ("site.app says…").
// askConfirm() renders its own dialog on <body> and resolves true (confirm) or false (cancel, Escape, backdrop).

import React, { useEffect, useId, useRef } from 'react';
import { createRoot } from 'react-dom/client';

type ConfirmOptions = {
  title: string;
  message?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  /** Destructive actions get a red button, and focus starts on Cancel. */
  danger?: boolean;
  /** 'chat' shows BOB; 'admin' is the dashboard style. */
  brand?: 'chat' | 'admin';
};

const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function setBackgroundInert(host: HTMLElement) {
  const changed: HTMLElement[] = [];
  for (const node of Array.from(document.body.children)) {
    if (!(node instanceof HTMLElement) || node === host || node.hasAttribute('inert')) continue;
    node.setAttribute('inert', '');
    changed.push(node);
  }
  return () => {
    for (const node of changed) node.removeAttribute('inert');
  };
}

export function askConfirm(options: ConfirmOptions): Promise<boolean> {
  return new Promise((resolve) => {
    const previous = document.activeElement as HTMLElement | null;
    const host = document.createElement('div');
    document.body.appendChild(host);
    const restoreInert = setBackgroundInert(host);
    const root = createRoot(host);
    const done = (value: boolean) => {
      root.unmount();
      host.remove();
      restoreInert();
      previous?.focus?.();
      resolve(value);
    };
    root.render(<ConfirmDialog {...options} onDone={done} />);
  });
}

function ConfirmDialog({ title, message, confirmLabel = 'OK', cancelLabel = 'Cancel', danger = false, brand = 'admin', onDone }: ConfirmOptions & { onDone: (value: boolean) => void }) {
  const ok = useRef<HTMLButtonElement>(null), cancel = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const titleId = useId(), messageId = useId();
  useEffect(() => {
    (danger ? cancel : ok).current?.focus();
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onDone(false);
        return;
      }
      if (e.key !== 'Tab' || !dialog.current) return;
      const nodes = Array.from(dialog.current.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((node) => node.tabIndex !== -1);
      if (!nodes.length) return;
      const first = nodes[0], last = nodes[nodes.length - 1];
      const active = document.activeElement;
      if (e.shiftKey && (active === first || !dialog.current.contains(active))) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (active === last || !dialog.current.contains(active))) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [danger, onDone]);
  return (
    <div className="fixed inset-0 z-[70] flex items-center justify-center bg-slate-900/50 backdrop-blur-[2px] p-4 animate-in" onClick={(e) => { if (e.target === e.currentTarget) onDone(false); }}>
      <div ref={dialog} role="alertdialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={message ? messageId : undefined} className="w-full max-w-sm rounded-3xl bg-white shadow-2xl border border-slate-200 p-6 text-left">
        {brand === 'chat' && <img src="/bob-face.webp" alt="" width={56} height={56} className="size-14 rounded-full bg-gradient-to-b from-white to-sky-100 ring-1 ring-sky-200 shadow-md shadow-sky-950/15 object-cover mb-3" />}
        <h2 id={titleId} className="font-extrabold text-slate-900 text-lg leading-snug">{title}</h2>
        {message && <p id={messageId} className="mt-1.5 text-sm text-slate-600 leading-relaxed whitespace-pre-line">{message}</p>}
        <div className="mt-5 flex flex-col-reverse sm:flex-row sm:justify-end gap-2">
          <button ref={cancel} type="button" onClick={() => onDone(false)} className="px-4 py-2.5 rounded-xl font-extrabold text-sm bg-slate-100 text-slate-700 hover:bg-slate-200">{cancelLabel}</button>
          <button ref={ok} type="button" onClick={() => onDone(true)} className={`px-4 py-2.5 rounded-xl font-extrabold text-sm text-white ${danger ? 'bg-rose-600 hover:bg-rose-700' : 'bg-orange-500 hover:bg-orange-600'}`}>{confirmLabel}</button>
        </div>
      </div>
    </div>
  );
}

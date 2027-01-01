import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { JSDOM } from 'jsdom';
import ts from 'typescript';

const require = createRequire(import.meta.url);

function installDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div><button id="opener">Open</button></body></html>', {
    url: 'http://localhost/admin',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  const assign = (key, value) => {
    try { globalThis[key] = value; }
    catch { Object.defineProperty(globalThis, key, { configurable: true, writable: true, value }); }
  };
  for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'HTMLButtonElement', 'Node', 'MutationObserver', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'Event', 'KeyboardEvent', 'MouseEvent']) {
    assign(key, window[key] ?? globalThis[key]);
  }
  assign('window', window);
  assign('document', window.document);
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  return dom;
}

const compile = (text) => ts.transpileModule(text, {
  compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, esModuleInterop: true, target: ts.ScriptTarget.ES2022 },
}).outputText;

const items = [
  {
    id: 'email-notification:booking_cancelled:DVS-1',
    recipient: 'o***@e***.test',
    emailType: 'booking_cancelled',
    jobReference: 'DVS-1 · Job 4411',
    provider: 'SendGrid',
    firstAttemptAt: Date.parse('2026-09-21T20:00:00Z'),
    lastError: 'SendGrid timeout',
    status: 'failed_or_uncertain',
  },
  {
    id: 'email-notification:booking_completed:DVS-2',
    recipient: 'o***@e***.test',
    emailType: 'booking_completed',
    jobReference: 'DVS-2 · Job 4412',
    provider: 'Gmail',
    firstAttemptAt: Date.parse('2026-09-21T21:00:00Z'),
    lastError: '',
    status: 'failed_or_uncertain',
  },
];

async function loadPage({ apiImpl, confirmImpl } = {}) {
  const React = require('react');
  const { createRoot } = require('react-dom/client');
  const { act } = require('react');
  const source = await readFile(new URL('../src/admin/UnconfirmedEmailsPage.tsx', import.meta.url), 'utf8');
  const ui = {
    ErrorNote: ({ children }) => React.createElement('div', { role: 'alert' }, children),
    primaryButton: 'primary',
    secondaryButton: 'secondary',
  };
  const deps = {
    react: React,
    'lucide-react': { MailWarning: () => null, RefreshCw: () => null },
    '../lib/api': {
      api: apiImpl,
      ApiError: class ApiError extends Error {
        constructor(status, message, code = '') { super(message); this.status = status; this.code = code; }
      },
    },
    '../components/ConfirmDialog': { askConfirm: confirmImpl || (async () => true) },
    './ui': ui,
  };
  const out = {};
  new Function('require', 'exports', compile(source))((id) => deps[id] || require(id), out);
  const host = document.getElementById('root');
  const root = createRoot(host);
  await act(async () => { root.render(React.createElement(out.UnconfirmedEmailsPage)); });
  await act(async () => { await Promise.resolve(); });
  return { host, root, act, ApiError: deps['../lib/api'].ApiError };
}

test('card layout below md labels every field and uses full-width actions', async (t) => {
  installDom();
  const { host } = await loadPage({
    apiImpl: async () => ({ items }),
  });
  t.after(() => {});
  const cards = host.querySelector('.md\\:hidden');
  assert.ok(cards, 'mobile card list is present');
  assert.match(cards.textContent, /Recipient/);
  assert.match(cards.textContent, /Email type/);
  assert.match(cards.textContent, /Job \/ appointment/);
  assert.match(cards.textContent, /Provider/);
  assert.match(cards.textContent, /Arizona time/);
  assert.match(cards.textContent, /Last error/);
  const cardButtons = [...cards.querySelectorAll('button')];
  assert.ok(cardButtons.length >= 2);
  assert.ok(cardButtons.every((button) => button.className.includes('w-full')));
  const table = host.querySelector('.md\\:block table');
  assert.ok(table, 'desktop table remains at md and up');
  assert.equal([...table.querySelectorAll('th')].every((th) => th.getAttribute('scope') === 'col'), true);
  assert.match(table.textContent, /Arizona time/);
});

test('unconfirmed resend shows a sanitized row alert', async () => {
  installDom();
  const { host, act } = await loadPage({
    apiImpl: async (path) => {
      if (path === '/api/admin/unconfirmed-emails') return { items: [items[0]] };
      return { resent: false, error: 'provider timeout' };
    },
  });
  const button = host.querySelector('button[aria-label="Resend email for Job 4411"]');
  await act(async () => { button.click(); });
  await act(async () => { await Promise.resolve(); });
  const alert = host.querySelector('[role="alert"]');
  assert.ok(alert);
  assert.equal(alert.textContent, 'Resend to o***@e***.test was not confirmed: provider timeout. Check the provider log before trying again.');
});

test('409 on resend removes the row and keeps the notice after reload', async () => {
  installDom();
  let listed = items.slice();
  const { host, act, ApiError } = await loadPage({
    apiImpl: async (path) => {
      if (path === '/api/admin/unconfirmed-emails') return { items: listed };
      listed = [items[1]];
      throw new ApiError(409, 'This email was already handled.', 'ALREADY_HANDLED');
    },
  });
  await act(async () => { host.querySelector('button[aria-label="Resend email for Job 4411"]').click(); });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  assert.equal(host.querySelector('button[aria-label="Resend email for Job 4411"]'), null);
  assert.match(host.textContent, /The Cancellation email for Job 4411 was already handled. The list has been updated./);
});

test('409 on mark as handled removes the row and keeps the notice after reload', async () => {
  installDom();
  let listed = items.slice();
  const { host, act, ApiError } = await loadPage({
    apiImpl: async (path) => {
      if (path === '/api/admin/unconfirmed-emails') return { items: listed };
      listed = [items[1]];
      throw new ApiError(409, 'This email was already handled.', 'ALREADY_HANDLED');
    },
  });
  await act(async () => { host.querySelector('button[aria-label="Mark as handled for Job 4411"]').click(); });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  assert.equal(host.querySelector('button[aria-label="Mark as handled for Job 4411"]'), null);
  assert.match(host.textContent, /The Cancellation email for Job 4411 was already handled. The list has been updated./);
});

test('pending disables every row action', async () => {
  installDom();
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const { host, act } = await loadPage({
    apiImpl: async (path) => {
      if (path === '/api/admin/unconfirmed-emails') return { items };
      await pending;
      return { resent: true };
    },
  });
  await act(async () => { host.querySelector('button[aria-label="Resend email for Job 4411"]').click(); });
  const buttons = [...host.querySelectorAll('button[aria-label^="Resend email"], button[aria-label^="Mark as handled"]')];
  assert.ok(buttons.length >= 4);
  assert.ok(buttons.every((button) => button.disabled));
  await act(async () => { release(); await pending; });
});

test('focus moves to the next row after an action, or to the heading when none remain', async () => {
  installDom();
  let listed = items.slice();
  const { host, act } = await loadPage({
    apiImpl: async (path, options = {}) => {
      if (path === '/api/admin/unconfirmed-emails') return { items: listed };
      if (options.body?.id === items[0].id) listed = [items[1]];
      else listed = [];
      return { handled: true };
    },
  });
  await act(async () => { host.querySelector('button[aria-label="Mark as handled for Job 4411"]').click(); });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  assert.equal(document.activeElement?.getAttribute('aria-label'), 'Resend email for Job 4412');
  await act(async () => { host.querySelector('button[aria-label="Mark as handled for Job 4412"]').click(); });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  assert.equal(document.activeElement?.textContent, 'Unconfirmed emails');
});

test('confirm copy includes type, job, and the exact duplicate warning', async () => {
  installDom();
  const confirms = [];
  await loadPage({
    apiImpl: async () => ({ items: [items[0]] }),
    confirmImpl: async (options) => { confirms.push(options); return false; },
  });
  const { act } = require('react');
  await act(async () => { document.querySelector('button[aria-label="Resend email for Job 4411"]').click(); });
  assert.equal(confirms.length, 1);
  assert.match(confirms[0].title, /Cancellation/);
  assert.match(confirms[0].title, /Job 4411/);
  assert.equal(confirms[0].message, 'The original email may already have been delivered. Resending may send a duplicate to o***@e***.test.');
  assert.equal(confirms[0].danger, true);
});

test('ConfirmDialog traps Tab, marks the background inert, and restores focus', async () => {
  installDom();
  const React = require('react');
  const source = await readFile(new URL('../src/components/ConfirmDialog.tsx', import.meta.url), 'utf8');
  const out = {};
  new Function('require', 'exports', compile(source))((id) => id === 'react' ? React : id === 'react-dom/client' ? require('react-dom/client') : require(id), out);
  const opener = document.getElementById('opener');
  opener.focus();
  const { act } = React;
  let pending;
  await act(async () => { pending = out.askConfirm({ title: 'Resend this email?', message: 'Check first.', danger: true, confirmLabel: 'Resend email' }); });
  const root = document.getElementById('root');
  assert.equal(root.hasAttribute('inert'), true);
  const dialog = document.querySelector('[role="alertdialog"]');
  const cancel = [...dialog.querySelectorAll('button')].find((button) => button.textContent === 'Cancel');
  const confirm = [...dialog.querySelectorAll('button')].find((button) => button.textContent === 'Resend email');
  assert.equal(document.activeElement, cancel);
  confirm.focus();
  confirm.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
  assert.equal(document.activeElement, cancel);
  cancel.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true }));
  assert.equal(document.activeElement, confirm);
  await act(async () => { cancel.click(); });
  assert.equal(await pending, false);
  assert.equal(root.hasAttribute('inert'), false);
  assert.equal(document.activeElement, opener);
});

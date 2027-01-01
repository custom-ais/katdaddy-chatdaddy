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
  mockViewport(false);
  return dom;
}

function mockViewport(desktop) {
  const matchMedia = (query) => ({
    matches: desktop ? String(query).includes('min-width: 768px') : false,
    media: query,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() { return false; },
    onchange: null,
  });
  window.matchMedia = matchMedia;
  globalThis.matchMedia = matchMedia;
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
  assert.match(cards.textContent, /First attempt \(Arizona time\)/);
  assert.match(cards.textContent, /Last error/);
  const cardButtons = [...cards.querySelectorAll('button')];
  assert.ok(cardButtons.length >= 2);
  assert.ok(cardButtons.every((button) => button.className.includes('w-full')));
  const table = host.querySelector('.md\\:block table');
  assert.ok(table, 'desktop table remains at md and up');
  assert.equal([...table.querySelectorAll('th')].every((th) => th.getAttribute('scope') === 'col'), true);
  assert.match(table.textContent, /First attempt \(Arizona time\)/);
});

test('unconfirmed resend shows a sanitized row alert', async () => {
  installDom();
  let listed = [{ ...items[0], lastError: 'SendGrid timeout' }];
  const { host, act } = await loadPage({
    apiImpl: async (path) => {
      if (path === '/api/admin/unconfirmed-emails') return { items: listed };
      listed = [{ ...items[0], lastError: 'provider timeout.' }];
      return { resent: false, error: 'provider timeout.' };
    },
  });
  const button = host.querySelector('.md\\:hidden button[aria-label="Resend email for Job 4411"]');
  await act(async () => { button.click(); });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  const alert = host.querySelector('[role="alert"]');
  assert.ok(alert);
  assert.equal(alert.textContent, 'Resend to o***@e***.test was not confirmed: provider timeout. Check the provider log before trying again.');
  assert.doesNotMatch(alert.textContent, /\.\./);
  assert.match(host.textContent, /provider timeout/);
  assert.equal(document.activeElement, host.querySelector('.md\\:hidden button[aria-label="Resend email for Job 4411"]'));
});

test('repeat provider failure remounts the row alert and reloads last error', async () => {
  installDom();
  let listed = [{ ...items[0], lastError: 'first failure' }];
  let failures = 0;
  const { host, act } = await loadPage({
    apiImpl: async (path) => {
      if (path === '/api/admin/unconfirmed-emails') return { items: listed };
      failures += 1;
      listed = [{ ...items[0], lastError: `failure ${failures}` }];
      return { resent: false, error: `failure ${failures}.` };
    },
  });
  const button = () => host.querySelector('.md\\:hidden button[aria-label="Resend email for Job 4411"]');
  await act(async () => { button().click(); });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  const first = host.querySelector('[role="alert"]');
  assert.equal(first.textContent, 'Resend to o***@e***.test was not confirmed: failure 1. Check the provider log before trying again.');
  await act(async () => { button().click(); });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  const second = host.querySelector('[role="alert"]');
  assert.notEqual(second, first);
  assert.equal(second.textContent, 'Resend to o***@e***.test was not confirmed: failure 2. Check the provider log before trying again.');
  assert.match(host.querySelector('.md\\:hidden').textContent, /failure 2/);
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
  assert.match(host.textContent, /The cancellation email for Job 4411 was already handled. The list has been updated./);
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
  assert.match(host.textContent, /The cancellation email for Job 4411 was already handled. The list has been updated./);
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
  assert.equal(host.querySelector('button[aria-label="Refresh unconfirmed emails"]').disabled, true);
  assert.match(host.textContent, /Resending…/);
  const page = await readFile(new URL('../src/admin/UnconfirmedEmailsPage.tsx', import.meta.url), 'utf8');
  const css = await readFile(new URL('../src/index.css', import.meta.url), 'utf8');
  assert.match(page, /\.unconfirmed-emails button:disabled/);
  assert.match(page, /\.unconfirmed-emails button\[aria-disabled="true"\]/);
  assert.match(page, /opacity:1/);
  assert.match(page, /background-image:none/);
  assert.match(page, /background-color:#F1F5F9/);
  assert.match(page, /border:1px solid #CBD5E1/);
  assert.match(page, /color:#334155/);
  assert.match(page, /cursor:not-allowed/);
  assert.doesNotMatch(css, /\.unconfirmed-emails button:disabled/);
  assert.doesNotMatch(css, /opacity:\s*0\.5/);
  await act(async () => { release(); await pending; });
});

test('successful resend and handle show status messages', async () => {
  installDom();
  let listed = items.slice();
  const { host, act } = await loadPage({
    apiImpl: async (path, options = {}) => {
      if (path === '/api/admin/unconfirmed-emails') return { items: listed };
      listed = listed.filter((item) => item.id !== options.body?.id);
      return path.endsWith('/resend') ? { resent: true } : { handled: true };
    },
  });
  await act(async () => { host.querySelector('.md\\:hidden button[aria-label="Resend email for Job 4411"]').click(); });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  assert.match(host.textContent, /Resent the cancellation email for Job 4411\./);
  const success = [...host.querySelectorAll('[role="status"]')].find((node) => /Resent the cancellation email/.test(node.textContent || ''));
  assert.ok(success);
  assert.match(success.className, /bg-emerald-50/);
  assert.match(success.className, /text-emerald-900/);
  assert.doesNotMatch(success.className, /bg-amber-50/);
  await act(async () => { host.querySelector('.md\\:hidden button[aria-label="Mark as handled for Job 4412"]').click(); });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  assert.match(host.textContent, /Marked the completion email for Job 4412 as handled\./);
});

test('starting the next action clears the previous 409 notice', async () => {
  installDom();
  let listed = items.slice();
  const { host, act, ApiError } = await loadPage({
    apiImpl: async (path) => {
      if (path === '/api/admin/unconfirmed-emails') return { items: listed };
      if (listed[0]?.id === items[0].id) {
        listed = [items[1]];
        throw new ApiError(409, 'This email was already handled.', 'ALREADY_HANDLED');
      }
      return { resent: true };
    },
  });
  await act(async () => { host.querySelector('.md\\:hidden button[aria-label="Resend email for Job 4411"]').click(); });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  assert.match(host.textContent, /already handled/);
  await act(async () => { host.querySelector('.md\\:hidden button[aria-label="Resend email for Job 4412"]').click(); });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  assert.doesNotMatch(host.textContent, /already handled/);
});

test('409 reload failure keeps the handled notice and asks to refresh', async () => {
  installDom();
  let loads = 0;
  const { host, act, ApiError } = await loadPage({
    apiImpl: async (path) => {
      if (path === '/api/admin/unconfirmed-emails') {
        loads += 1;
        if (loads === 1) return { items };
        throw new Error('list unavailable');
      }
      throw new ApiError(409, 'This email was already handled.', 'ALREADY_HANDLED');
    },
  });
  await act(async () => { host.querySelector('.md\\:hidden button[aria-label="Resend email for Job 4411"]').click(); });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  assert.equal(host.querySelector('button[aria-label="Resend email for Job 4411"]'), null);
  assert.match(host.textContent, /The cancellation email for Job 4411 was already handled\. Couldn't refresh the list\. Try Refresh\./);
  assert.doesNotMatch(host.textContent, /The list has been updated/);
});

test('at 390px focus after success or 409 goes to the visible card control', async () => {
  installDom();
  mockViewport(false);
  let listed = items.slice();
  const { host, act, ApiError } = await loadPage({
    apiImpl: async (path, options = {}) => {
      if (path === '/api/admin/unconfirmed-emails') return { items: listed };
      if (options.body?.id === items[0].id) {
        listed = [items[1]];
        return { handled: true };
      }
      listed = [];
      throw new ApiError(409, 'This email was already handled.', 'ALREADY_HANDLED');
    },
  });
  await act(async () => { host.querySelector('.md\\:hidden button[aria-label="Mark as handled for Job 4411"]').click(); });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  assert.notEqual(document.activeElement, document.body);
  assert.equal(document.activeElement?.getAttribute('aria-label'), 'Resend email for Job 4412');
  assert.ok(document.activeElement?.closest('.md\\:hidden'));
  await act(async () => { host.querySelector('.md\\:hidden button[aria-label="Mark as handled for Job 4412"]').click(); });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  assert.equal(document.activeElement?.textContent, 'Unconfirmed emails');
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
  assert.equal(confirms[0].title, 'Resend cancellation email for Job 4411?');
  assert.equal(confirms[0].message, 'The original email may already have been delivered. Resending may send a duplicate to o***@e***.test.');
  assert.equal(confirms[0].danger, true);
  await act(async () => { document.querySelector('button[aria-label="Mark as handled for Job 4411"]').click(); });
  assert.equal(confirms.length, 2);
  assert.equal(confirms[1].title, 'Mark cancellation email as handled for Job 4411?');
  assert.equal(confirms[1].message, 'This dismisses the unconfirmed cancellation email for Job 4411 without sending it again.');
});

test('manual Refresh after a successful action does not move focus back to a row', async () => {
  installDom();
  let listed = items.slice();
  const { host, act } = await loadPage({
    apiImpl: async (path, options = {}) => {
      if (path === '/api/admin/unconfirmed-emails') return { items: listed };
      listed = listed.filter((item) => item.id !== options.body?.id);
      return { handled: true };
    },
  });
  await act(async () => { host.querySelector('.md\\:hidden button[aria-label="Mark as handled for Job 4411"]').click(); });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  assert.equal(document.activeElement?.getAttribute('aria-label'), 'Resend email for Job 4412');
  const refresh = host.querySelector('button[aria-label="Refresh unconfirmed emails"]');
  refresh.focus();
  await act(async () => { refresh.click(); });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  assert.equal(document.activeElement, refresh);
  assert.notEqual(document.activeElement?.getAttribute('aria-label'), 'Resend email for Job 4412');
});

async function assertFocusAfterError({ desktop, fail }) {
  installDom();
  mockViewport(desktop);
  let loads = 0;
  const { host, act, ApiError } = await loadPage({
    apiImpl: async (path) => {
      if (path === '/api/admin/unconfirmed-emails') {
        loads += 1;
        if (fail === '409-reload' && loads > 1) throw new Error('list unavailable');
        return { items };
      }
      if (fail === '503') throw new ApiError(503, 'The email could not be resent.');
      throw new ApiError(409, 'This email was already handled.', 'ALREADY_HANDLED');
    },
  });
  const layout = desktop ? '.md\\:block' : '.md\\:hidden';
  const trigger = host.querySelector(`${layout} button[aria-label="Resend email for Job 4411"]`);
  await act(async () => { trigger.click(); });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
  assert.notEqual(document.activeElement, document.body);
  if (fail === '503') {
    assert.equal(document.activeElement?.getAttribute('aria-label'), 'Resend email for Job 4411');
    assert.ok(document.activeElement?.closest(layout));
  } else {
    assert.equal(host.querySelector('button[aria-label="Resend email for Job 4411"]'), null);
    const fallback = document.activeElement?.getAttribute('aria-label') || document.activeElement?.textContent;
    assert.ok(fallback === 'Resend email for Job 4412' || fallback === 'Unconfirmed emails');
    if (document.activeElement?.getAttribute('aria-label')) assert.ok(document.activeElement.closest(layout));
  }
}

test('after a 503, focus returns to the trigger at 390px and desktop', async () => {
  await assertFocusAfterError({ desktop: false, fail: '503' });
  await assertFocusAfterError({ desktop: true, fail: '503' });
});

test('after a 409 with a failed reload, focus lands on a visible fallback at 390px and desktop', async () => {
  await assertFocusAfterError({ desktop: false, fail: '409-reload' });
  await assertFocusAfterError({ desktop: true, fail: '409-reload' });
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

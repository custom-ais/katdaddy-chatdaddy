// Exercise the built dashboard without a live account, Jobber or outgoing email.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
const { chromium } = createRequire(import.meta.url)('playwright');

const base = '/api/admin/billing/reports';
const dist = new URL('../../dist/', import.meta.url);
const scope = 'fixture-account';
const range = { startDate: '2026-11-15', endDate: '2026-12-14' };
const report = {
  ...range, businessName: 'Sample Services', id: 'manual', generatedAt: '2026-12-21T20:00:00Z', mode: 'manual', emailStatus: 'off',
  totals: { listed: 4, billableCount: 1, revenueCents: 21875, commissionCents: 1200, unverifiedCount: 1 },
  rows: [
    { name: 'Example One', bookedOn: '2026-11-17', status: 'cancelled', jobNumber: '7801' },
    { name: 'Example Two', bookedOn: '2026-11-19', status: 'completed', jobNumber: '7802', invoicedOn: '2026-12-01', invoiceNumber: '4521', revenueCents: 21875, billable: true },
    { name: 'Example Three', bookedOn: '2026-12-07', status: 'upcoming', jobNumber: '7803' },
    { name: 'Example Four', bookedOn: '2026-12-09', status: 'unverified', reason: 'Visit unavailable' },
  ],
};
const older = {
  ...report, id: 'saved', mode: 'monthly', startDate: '2026-10-15', endDate: '2026-11-14', generatedAt: '2026-11-15T15:10:00Z',
  totals: { listed: 2, billableCount: 0, revenueCents: 0, commissionCents: 0, unverifiedCount: 0 },
  rows: [
    { name: 'Saved Example', bookedOn: '2026-11-05', status: 'cancelled' },
    { name: 'Open Example', bookedOn: '2026-11-06', status: 'action_required', reason: 'No visits or invoices in Jobber.' },
  ],
};

async function stubDashboard(t, page) {
  const changes = [], errors = [], history = [older];
  let schedule = null;
  page.on('pageerror', err => errors.push(err.message));
  const server = createServer(async (req, res) => {
    const { pathname, searchParams } = new URL(req.url, 'http://localhost');
    const json = data => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
    if (pathname === '/admin' || pathname.startsWith('/assets/')) {
      const file = pathname === '/admin' ? 'index.html' : pathname.slice(1);
      const mime = { html: 'text/html', js: 'text/javascript', css: 'text/css', woff2: 'font/woff2' };
      const bytes = await readFile(new URL(file, dist)).catch(() => null);
      res.writeHead(bytes ? 200 : 404, { 'Content-Type': mime[file.split('.').pop()] || 'application/octet-stream' });
      return res.end(bytes);
    }
    if (pathname === '/api/admin/status') return json({ authenticated: true });
    if (pathname === '/api/admin/data') return json({ access: { role: 'master' }, config: {}, appointments: [], approvals: [], requests: [] });
    const id = searchParams.get('id');
    if (pathname === base + '/csv') {
      res.writeHead(200, { 'Content-Type': 'text/csv', 'Content-Disposition': 'attachment; filename="report.csv"' });
      return res.end(id);
    }
    if (pathname === base) {
      if (req.method !== 'GET') {
        let raw = '';
        for await (const chunk of req) raw += chunk;
        const body = JSON.parse(raw);
        changes.push([req.method, body]);
        if (req.method === 'POST') { history.unshift(report); return json(report); }
        schedule = body.mode === 'off' ? null : { startDate: '2026-12-15', endDate: '2027-01-14', anchorDay: 15, ...body };
      }
      if (id) return json(history.find(item => item.id === id));
      return json({ scope, today: '2026-12-21', businessName: report.businessName, jobberReady: true, cronReady: true, emailReady: true,
        schedule, history: history.map(({ rows, ...summary }) => summary) });
    }
    if (pathname.startsWith('/api/')) errors.push('Unexpected API request ' + pathname);
    res.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  await page.goto(`http://127.0.0.1:${server.address().port}/admin?tab=billing&view=reports`);
  return { changes, errors };
}

test('client reports support custom dates, scheduled delivery and saved CSVs on desktop and mobile', async t => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE_PATH });
  t.after(() => browser.close());
  for (const width of [1280, 375]) await t.test('dashboard width ' + width, async t => {
    const page = await browser.newPage({ viewport: { width, height: 850 }, timezoneId: 'Asia/Tokyo' });
    t.after(() => page.close());
    page.setDefaultTimeout(7000);
    const { changes, errors } = await stubDashboard(t, page);
    const button = name => page.getByRole('button', { name, exact: true });
    const fits = async () => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'no page-wide horizontal scroll');
    await page.getByLabel('Booked from').fill(range.startDate);
    await page.getByLabel('Booked through').fill(range.endDate);
    await button('Run report').click();
    const table = page.getByRole('table', { name: 'ChatDaddy bookings' });
    await table.getByText('Example Two').waitFor();
    assert.deepEqual(changes, [['POST', { ...range, scope }]]);
    assert.deepEqual(await table.locator('th').allTextContents(), ['Name', 'Date Booked', 'Date Invoiced', 'Status', 'Job #', 'Invoice #', 'Revenue']);
    assert.deepEqual(await table.locator('tr').filter({ hasText: 'Example Two' }).locator('td').allTextContents(),
      ['Example Two', '11/19/2026', '12/1/2026', 'Completed', '7802', '4521', '$218.75']);
    assert.deepEqual(await page.locator('[data-client-report] dd').allTextContents(), ['4', '1', '$218.75', '$12.00']);
    assert.match(await page.getByRole('alert').innerText(), /excluded from billing/);
    await fits();
    if (width < 600) await page.getByLabel('Sort rows').selectOption('name:1');
    else await table.getByRole('button', { name: 'Name', exact: true }).click();
    assert.equal(await table.locator('tbody tr:first-child td:first-child').textContent(), 'Example Four');
    await page.getByLabel('Filter by status').selectOption('completed');
    assert.equal(await table.locator('tbody tr:visible').count(), 1);
    await page.emulateMedia({ media: 'print' });
    assert.equal(await table.locator('tbody tr:visible').count(), 4, 'print retains non-billable rows');
    assert.equal(await page.getByRole('banner').isVisible(), false, 'printed report omits the admin header');
    await page.emulateMedia({ media: 'screen' });

    await page.getByLabel('Saved reports').selectOption(older.id);
    await table.getByText('Saved Example').waitFor();
    await page.getByLabel('Filter by status').selectOption({ label: 'Action required (1)' });
    assert.equal(await table.locator('tbody tr:visible').count(), 1);
    assert.equal(await table.getByText('Action required', { exact: true }).isVisible(), true);
    assert.equal(await table.getByText('No visits or invoices in Jobber.').isVisible(), true);
    await fits();
    const downloading = page.waitForEvent('download');
    await page.getByRole('link', { name: 'Download CSV' }).click();
    assert.equal(await readFile(await (await downloading).path(), 'utf8'), older.id, 'CSV uses the selected snapshot');

    await button('Schedule reports').click();
    const dialog = page.getByRole('dialog', { name: 'Schedule reports' });
    await dialog.getByLabel('Frequency').selectOption('monthly');
    await dialog.getByLabel('Next run').fill('2027-01-15');
    assert.match(await dialog.innerText(), /Dec 15, 2026.*Jan 14, 2027/);
    assert.equal(await dialog.getByRole('checkbox').isChecked(), false);
    await dialog.getByRole('checkbox').check();
    await dialog.getByLabel('Client email').fill('owner@example.test');
    await fits();
    await button('Save schedule').click();
    await dialog.waitFor({ state: 'detached' });
    assert.deepEqual(changes[1], ['PATCH', { mode: 'monthly', nextRun: '2027-01-15', email: 'owner@example.test', scope }]);

    await button('Edit schedule').click();
    await dialog.getByLabel('Frequency').selectOption('once');
    await dialog.getByLabel('Run on').fill('2026-12-26');
    await dialog.getByLabel('Booked from').fill(range.startDate);
    await dialog.getByLabel('Booked through').fill(range.endDate);
    await dialog.getByRole('checkbox').uncheck();
    await button('Save schedule').click();
    await dialog.waitFor({ state: 'detached' });
    assert.deepEqual(changes[2], ['PATCH', { mode: 'once', nextRun: '2026-12-26', ...range, email: '', scope }]);
    await button('Edit schedule').click();
    await button('Turn off schedule').click();
    await button('Schedule reports').waitFor();
    assert.deepEqual(changes.slice(3), [['PATCH', { mode: 'off', scope }]]);
    assert.deepEqual(errors, []);
  });
});

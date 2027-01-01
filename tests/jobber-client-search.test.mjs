import test from 'node:test';
import assert from 'node:assert/strict';
import { createJobber, JOBBER_GRAPHQL_VERSION, CLIENT_SEARCH_PAGE_SIZE, CLIENT_SEARCH_MAX_PAGES } from '../server/jobber.mjs';

const contact = { firstName: 'Pat', lastName: 'Lee', email: 'pat@example.com', phone: '6235550199' };
const address = { street1: '100 Test St', city: 'Buckeye', zip: '85326' };
const property = { id: 'PROP-MATCH', address: { street1: '100 Test St', postalCode: '85326' } };
const client = (id, extras = {}) => ({
  id,
  emails: extras.emails || [],
  phones: extras.phones || [],
  properties: extras.properties || [property],
});
const page = (nodes, next = null) => ({
  clients: { nodes, pageInfo: { hasNextPage: Boolean(next), endCursor: next } },
});

function harness(respond) {
  const calls = [];
  const api = createJobber({
    store: { kvGet: async () => null, kvSet: async () => {} },
    env: { JOBBER_CLIENT_ID: 'fake-client', JOBBER_CLIENT_SECRET: 'fake-secret', JOBBER_REDIRECT_URI: 'https://example.com/callback' },
    tokens: { load: async () => ({ accessToken: 'fake-access', refreshToken: 'fake-refresh', expiresAt: Date.now() + 3600_000 }) },
    fetchImpl: async (url, init) => {
      assert.equal(url, 'https://api.getjobber.com/api/graphql');
      assert.equal(init.headers['X-JOBBER-GRAPHQL-VERSION'], JOBBER_GRAPHQL_VERSION);
      const body = JSON.parse(init.body);
      const operation = body.query.match(/(?:query|mutation)\s+(\w+)/)?.[1];
      calls.push({ operation, ...body, headers: init.headers });
      const response = await respond(operation, body, calls);
      if (response instanceof Response) return response;
      return new Response(JSON.stringify({ data: response }), { status: 200 });
    },
  });
  return { api, calls };
}

test('Jobber GraphQL requests pin the newest supported version from one constant', async () => {
  assert.equal(JOBBER_GRAPHQL_VERSION, '2026-11-26');
  const h = harness((operation) => {
    if (operation === 'BobAccountIdentity') return { account: { id: 'ACCOUNT-TEST', name: 'Test Company' } };
    throw new Error(`Unexpected operation ${operation}`);
  });
  await h.api.accountIdentity();
  assert.equal(h.calls[0].headers['X-JOBBER-GRAPHQL-VERSION'], '2026-11-26');
});

test('client search finds a match on page 2 and does not create a duplicate client', async () => {
  const filler = Array.from({ length: CLIENT_SEARCH_PAGE_SIZE }, (_, i) => client(`OTHER-${i}`, { emails: [{ address: `other${i}@example.com` }] }));
  const h = harness((operation, body) => {
    if (operation === 'BobClientSearch') {
      assert.match(body.query, new RegExp(`clients\\(searchTerm: \\$term, first: ${CLIENT_SEARCH_PAGE_SIZE}, after: \\$cursor\\)`));
      assert.match(body.query, /pageInfo \{ hasNextPage endCursor \}/);
      if (!body.variables.cursor) return page(filler, 'page-2');
      assert.equal(body.variables.cursor, 'page-2');
      return page([client('CLIENT-PAGE-2', { emails: [{ address: 'Pat@Example.com' }] })]);
    }
    throw new Error(`Unexpected operation ${operation}`);
  });
  const result = await h.api.ensureClientAndProperty(contact, address);
  assert.deepEqual(result, { clientId: 'CLIENT-PAGE-2', propertyId: 'PROP-MATCH', newClient: false });
  assert.equal(h.calls.filter(c => c.operation === 'BobClientSearch').length, 2);
  assert.equal(h.calls.filter(c => c.operation === 'BobClientCreate').length, 0);
});

test('multiple duplicate clients pick the first match in Jobber order', async () => {
  const h = harness((operation, body) => {
    if (operation === 'BobClientSearch') {
      if (!body.variables.cursor) {
        return page([
          client('FIRST-NONMATCH', { emails: [{ address: 'other@example.com' }] }),
          client('FIRST-MATCH', { emails: [{ address: 'pat@example.com' }], phones: [{ number: '6235550199' }] }),
          client('SECOND-MATCH', { emails: [{ address: 'pat@example.com' }] }),
        ], 'page-2');
      }
      return page([client('LATER-MATCH', { phones: [{ number: '(623) 555-0199' }] })]);
    }
    throw new Error(`Unexpected operation ${operation}`);
  });
  const result = await h.api.ensureClientAndProperty(contact, address);
  assert.equal(result.clientId, 'FIRST-MATCH');
  assert.equal(result.newClient, false);
  assert.equal(h.calls.filter(c => c.operation === 'BobClientCreate').length, 0);
});

test('no matching client creates exactly one Jobber client', async () => {
  const h = harness((operation) => {
    if (operation === 'BobClientSearch') return page([client('UNRELATED', { emails: [{ address: 'other@example.com' }], phones: [{ number: '4805550100' }] })]);
    if (operation === 'BobClientCreate') return { clientCreate: { client: { id: 'NEW-CLIENT', properties: [{ id: 'NEW-PROP' }] }, userErrors: [] } };
    throw new Error(`Unexpected operation ${operation}`);
  });
  const result = await h.api.ensureClientAndProperty(contact, address);
  assert.deepEqual(result, { clientId: 'NEW-CLIENT', propertyId: 'NEW-PROP', newClient: true });
  assert.equal(h.calls.filter(c => c.operation === 'BobClientCreate').length, 1);
  // Email search, then phone search, both empty of matches.
  assert.equal(h.calls.filter(c => c.operation === 'BobClientSearch').length, 2);
});

test('client search page cap stops looping and does not create a client', async () => {
  const h = harness((operation, body, calls) => {
    if (operation === 'BobClientSearch') {
      return page([client(`PAGE-${calls.length}`, { emails: [{ address: `other${calls.length}@example.com` }] })], `cursor-${calls.length}`);
    }
    throw new Error(`Unexpected operation ${operation}`);
  });
  await assert.rejects(h.api.ensureClientAndProperty({ firstName: 'Pat', phone: '6235550199' }, address), /exceeds the verification limit/);
  assert.equal(h.calls.filter(c => c.operation === 'BobClientSearch').length, CLIENT_SEARCH_MAX_PAGES);
  assert.equal(h.calls.filter(c => c.operation === 'BobClientCreate').length, 0);
});

test('throttled client search retries with the existing Jobber backoff and then matches', async () => {
  let searches = 0;
  const h = harness((operation) => {
    if (operation === 'BobClientSearch') {
      searches += 1;
      if (searches === 1) {
        return new Response(JSON.stringify({
          errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED' } }],
          extensions: { cost: { requestedQueryCost: 1, throttleStatus: { currentlyAvailable: 0, restoreRate: 500 } } },
        }), { status: 200 });
      }
      return page([client('CLIENT-AFTER-THROTTLE', { phones: [{ number: '6235550199' }] })]);
    }
    throw new Error(`Unexpected operation ${operation}`);
  });
  const result = await h.api.ensureClientAndProperty({ firstName: 'Pat', phone: '6235550199' }, address);
  assert.equal(result.clientId, 'CLIENT-AFTER-THROTTLE');
  assert.equal(searches, 2);
  assert.equal(h.calls.filter(c => c.operation === 'BobClientCreate').length, 0);
});

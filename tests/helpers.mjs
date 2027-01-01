// Test harness: real BOB handler + in-process Postgres + fake Jobber / Twilio / maps (legacy CRM spy must stay unused).

import http from "node:http";
import { createIntegrationControls, controlProviders } from "../server/integration-controls.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createPgliteDb, createSupabaseRpcDb } from "../server/db.mjs";
import { RPC_SQL } from "../server/schema.mjs";
import { createStore } from "../server/store.mjs";
import { createScheduler } from "../server/schedule.mjs";
import { createBobHandler } from "../server/app.mjs";
import { estimateDriveMinutes } from "../server/geo.mjs";
import { JobberNotConnected } from "../server/jobber.mjs";
import { DEFAULT_CONFIG } from "../shared/domain.mjs";

export const baseTime = Date.parse("2026-09-21T20:00:00Z"); // Monday 1:00 PM Arizona
export const approved = {
  ...DEFAULT_CONFIG,
  bookingEnabled: true,
  pricesAcknowledged: true,
  scheduleAcknowledged: true,
  serviceZips: ["85326", "85374"],
  leadHours: 12,
};
export const contact = {
  name: "Booking Test", phone: "6235551234", email: "booking-test@example.test", address: "100 W Test St", city: "Buckeye",
  zip: "85326", notes: "Automated test only", smsConsent: false,
};

// Fixed coordinates so drive times are predictable (straight-line estimate).
export const PLACES = {
  "100 w test st": { lat: 33.4, lng: -112.58 }, // the customer, Buckeye
  "120 w test st": { lat: 33.401, lng: -112.581 }, // another customer next door
  "200 near rd": { lat: 33.41, lng: -112.57 }, // ~1 mile away
  "900 far ave": { lat: 33.64, lng: -112.36 }, // Surprise, ~21 miles
  "1 base way": { lat: 33.45, lng: -112.45 }, // the truck's base
  "50 edge blvd": { lat: 33.22, lng: -112.95 }, // far west Buckeye
  "4515 n 59th ave": { lat: 33.5, lng: -112.19 }, // Phoenix 85033 (850: in the coverage list)
  "123 e main st": { lat: 33.41, lng: -111.83 }, // Mesa 85201 (852: travel charge)
  "1 desert sky rd": { lat: 33.25, lng: -111.49 }, // San Tan Valley 85140 (851: no-go)
};

export function fakeGeo() {
  const lookups = [];
  return {
    provider: "estimate",
    lookups,
    async geocode(address) {
      lookups.push(address);
      const key = Object.keys(PLACES).find((k) => String(address).toLowerCase().includes(k));
      if (!key) return null;
      return { ...PLACES[key], formatted: address, state: "AZ", zip: (String(address).match(/\d{5}/) || [""])[0], precise: true };
    },
    async driveMinutes(pairs) {
      return pairs.map((p) => (p.from && p.to ? estimateDriveMinutes(p.from, p.to) : null));
    },
  };
}

export function fakeJobber({ connected = true } = {}) {
  const j = {
    appConfigured: true,
    isConnected: connected,
    visits: [],
    jobs: [],
    clients: [],
    failNext: null, // 'job' | 'visit'
    // The connected Jobber company. accountHas finds jobs and clients created in this fake (plus
    // `owned` ids); `accountAnswer` forces an answer (null = Jobber couldn't say).
    account: { id: "ACCOUNT-A", name: "Test Vent Co" },
    owned: new Set(),
    accountAnswer: undefined,
    accountChecks: 0,
    async connected() {
      return j.isConnected;
    },
    async connectedAccount() {
      return j.isConnected && j.account ? { ...j.account } : null;
    },
    async accountHas({ jobId, clientId } = {}) {
      j.accountChecks++;
      if (j.accountAnswer !== undefined) return j.accountAnswer;
      const mine = (id) => id && (j.owned.has(id) || j.jobs.some((x) => x.job.id === id) || /^C\d+$/.test(id) && Number(id.slice(1)) <= j.clients.length);
      return mine(jobId) || mine(clientId);
    },
    async readVisits(from, to) {
      if (!j.isConnected) throw new JobberNotConnected();
      return j.visits.filter((v) => v.start >= from && v.start < to).map((v) => ({ ...v }));
    },
    calendar: [],
    async readCalendarItems(from, to) {
      if (j.calendarError) throw j.calendarError;
      return j.calendar.filter((v) => v.end > from && v.start < to).map((v) => ({ ...v }));
    },
    assessments: [],
    async readAssessments(from, to) {
      if (!j.isConnected) throw new JobberNotConnected();
      return j.assessments.filter((v) => v.start >= from && v.start < to).map((v) => ({ ...v }));
    },
    async listUsers() {
      return [{ id: "J-RYAN", name: "Ryan Boucher" }, { id: "J-ANDREW", name: "Andrew Sulanke" }];
    },
    async verifyAssignment(id) {
      const user = (await j.listUsers()).find(user => user.id === id);
      if (!user) throw new Error("Invalid Jobber mapping");
      return user;
    },
    async verifyScheduledVisit({ visitId, jobNumber, start, end, jobberUserId, alsoAssign = [] }) {
      const allowed = new Set([jobberUserId, ...alsoAssign]);
      const found = j.visits.filter(v => (visitId ? v.id === visitId : v.jobNumber === jobNumber) && v.start === start && v.end === end && v.jobberUserIds?.includes(jobberUserId) && v.jobberUserIds.every(id => allowed.has(id)));
      if (found.length !== 1) throw new Error("Visit not verified");
      return { id: found[0].id, assignmentVerified: true };
    },
    async ensureClientAndProperty(c, a) {
      j.clients.push({ contact: c, address: a });
      return { clientId: `C${j.clients.length}`, propertyId: `P${j.clients.length}` };
    },
    async createScheduledJob(args) {
      if (j.failNext === "job") {
        j.failNext = null;
        throw new Error("Jobber jobCreate: boom");
      }
      if (j.failNext === "timeout") {
        j.failNext = null;
        const error = new Error("Jobber request failed: timeout");
        error.uncertain = true;
        throw error;
      }
      const n = j.jobs.length + 1;
      const job = { id: `JOB${n}`, jobNumber: 100 + n, jobberWebUri: `https://secure.getjobber.com/jobs/${n}` };
      if (j.failNext === "visit") {
        j.failNext = null;
        const error = new Error("Jobber visitCreate: boom");
        error.jobberJob = job;
        j.jobs.push({ ...args, job, visit: null });
        throw error;
      }
      const visit = { id: `VIS${n}`, startAt: new Date(args.start).toISOString(), endAt: new Date(args.end).toISOString() };
      j.jobs.push({ ...args, job, visit });
      const prop = j.clients.at(-1)?.address;
      j.visits.push({
        id: visit.id, title: args.title, start: args.start, end: args.end, allDay: false,
        jobberUserIds: args.jobberUserId ? [args.jobberUserId, ...(args.alsoAssign || []).filter(id => id !== args.jobberUserId)] : [],
        address: prop ? `${prop.street1}, ${prop.city}, AZ ${prop.zip}` : "",
      });
      return { job, visit };
    },
    authorizeUrl: (state) => `https://api.getjobber.com/api/oauth/authorize?state=${state}`,
    async exchangeCode() {
      j.isConnected = true;
    },
    async disconnect() {
      j.isConnected = false;
      return { disconnected: true, jobberNotified: false, reconnectRequired: true };
    },
    async connectionHealth() {
      return { connected: j.isConnected, reconnectRequired: !j.isConnected };
    },
  };
  return j;
}

export function fakeLc({ configured = true, failSms = false } = {}) {
  const lc = {
    configured,
    failSms,
    cfg: { bookedTags: ["bob-booked"], requestTags: ["bob-request"] },
    calls: [],
    async upsertContact(c) {
      lc.calls.push(["upsert", c]);
      return "LC1";
    },
    async sendSms(id, message) {
      if (lc.failSms) throw new Error("sms down");
      lc.calls.push(["sms", id, message]);
    },
    async sendEmail(id, email) {
      lc.calls.push(["email", id, email]);
    },
    async addNote(id, text) {
      lc.calls.push(["note", id, text]);
    },
  };
  return lc;
}

export function fakeTwilio() {
  const provider = {
    verifyConfigured: true, messagingConfigured: true, calls: [], failSms: false, failVerify: false,
    async sendVerification(args) {
      provider.calls.push(["verify", args]);
      if (provider.failVerify) throw new Error("verification down");
      return { sid: "VE" + "1".repeat(32), status: "pending" };
    },
    async checkVerification(args) {
      provider.calls.push(["check", args]);
      return { status: args.code === "1234" ? "approved" : "pending" };
    },
    async sendSms(phone, text) {
      provider.calls.push(["sms", phone, text]);
      if (provider.failSms) throw new Error("sms down");
      return { messageId: "SM" + "2".repeat(32), status: "queued" };
    },
  };
  return provider;
}

export const CLEANING_TO_ADDRESS = ["Dryer Vent Cleaning", "Have Dryer", "No", "1-Story", "Electric", "Standard", "Dries in one normal cycle", "No signs", "Premium 1-2-3 · $179"];
export const ASSESSMENT_TO_ADDRESS = ["Repair / Reroute / Assessment", "Disconnected Duct in Wall/Attic", "1-Story Home", "Electric Dryer", "Standard Floor Setup", "Working Normal", "The vent is disconnected behind the dryer", "Book Assessment"];
export const serviceAddress = (who = contact) => `${who.address}, ${who.city}, AZ ${who.zip}`;

/** Chat steps that reach the contact step for each online booking route. */
export const FLOWS = {
  cleaning: (who) => [...CLEANING_TO_ADDRESS, serviceAddress(who), "Accept & Continue"],
  assessment: (who) => [...ASSESSMENT_TO_ADDRESS, serviceAddress(who)],
  bundle: (who) => ["Dryer Vent Cleaning", "The vent also has damage.", "Cleaning + Assessment", serviceAddress(who), "Have Dryer", "No", "1-Story", "Electric", "Standard", "Dries in one normal cycle", "No signs", "Accept"],
};

/** The Supabase REST adapter, talking to an in-process Postgres through public.bob_exec. */
export async function restDb(pglite) {
  await pglite.exec(RPC_SQL); // the bob schema is already in place
  const fetchImpl = async (url, init) => {
    assert.match(String(url), /\/rest\/v1\/rpc\/bob_exec$/);
    assert.equal(init.headers.apikey, "test-service-key");
    const { q } = JSON.parse(init.body);
    try {
      const [row] = await pglite.query("select public.bob_exec($1) as r", [q]);
      return new Response(JSON.stringify(row.r), { status: 200 });
    } catch (error) {
      return new Response(JSON.stringify({ message: error.message, code: error.code }), { status: 400 });
    }
  };
  const db = createSupabaseRpcDb({ url: "https://example.supabase.co", key: "test-service-key", fetchImpl });
  return { ...db, close: () => pglite.close() };
}

export async function harness(t, { ready = true, config = {}, jobber: jobberOpts = {}, lc: lcOpts = {}, dataDir, assistant = null, twilio = undefined, sendgrid = null, integrationAccounts = null, rest = false, env: envOpts = {} } = {}) {
  let now = baseTime;
  const clock = () => now;
  const pg = await createPgliteDb(dataDir);
  const db = rest ? await restDb(pg) : pg;
  const store = createStore(db, { clock });
  await store.init();
  if (ready) await store.set("config", structuredClone({ ...approved, ...config }));
  if (ready) await store.set("technicians", (await store.technicians()).map(t => ({ ...t, jobberUserId: t.id === "tech-ryan" ? "J-RYAN" : "J-ANDREW" })));
  const jobber = fakeJobber(jobberOpts);
  const lc = fakeLc(lcOpts);
  if (twilio === undefined) twilio = fakeTwilio();
  const geo = fakeGeo();
  const controls = createIntegrationControls({ store });
  const wrapped = controlProviders({ controls, jobber, geo, twilio, sendgrid });
  const scheduler = createScheduler({ store, jobber: wrapped.jobber, geo: wrapped.geo });
  // The Custom-AIs booking report is on in production; tests turn it on where they check it.
  const env = { BOB_SETUP_TOKEN: "test-only-setup-token", BOOKING_VERIFICATION_PROVIDER: "twilio", BOOKING_SMS_PROVIDER: "twilio", BOOKING_REPORT_EMAIL: "off", JOBBER_CLIENT_ID: "fake-jobber-client", JOBBER_CLIENT_SECRET: "fake-jobber-client-secret", JOBBER_REDIRECT_URI: "https://example.test/api/jobber/callback", ...envOpts };
  const tokenCalls = [];
  const fetchImpl = async (url, init) => {
    const href = String(url);
    if (href === "https://api.getjobber.com/api/oauth/token") {
      tokenCalls.push({ url: href, body: String(init?.body || "") });
      jobber.isConnected = true;
      return new Response(JSON.stringify({ access_token: "fake-access", refresh_token: "fake-refresh", expires_in: 3600 }), { status: 200 });
    }
    throw new Error(`Unexpected Jobber OAuth fetch in tests: ${href}`);
  };
  const handle = createBobHandler({ store, jobber: wrapped.jobber, lc, geo: wrapped.geo, scheduler, assistant, twilio: wrapped.twilio, sendgrid: wrapped.sendgrid, integrationAccounts, env, clock, fetchImpl });
  const server = http.createServer((req, res) => handle(req, res));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await db.close().catch(() => {});
  });

  const call = async (path, { method = "GET", body, token, cookie, headers = {} } = {}) => {
    const r = await fetch(origin + path, {
      method,
      redirect: "manual",
      headers: {
        "Content-Type": "application/json", "X-BOB-Request": "1", Origin: origin,
        ...(token ? { "X-BOB-Session": token } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await r.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
    const setCookies = r.headers.getSetCookie?.() || [];
    const liveCookie = setCookies.map((value) => value.split(";")[0]).find((value) => /^(?:bob_admin|bob_user)=.+/.test(value));
    return { status: r.status, data, cookie: liveCookie || r.headers.get("set-cookie")?.split(";")[0], headers: r.headers };
  };
  const fresh = async () => {
    const r = await call("/api/session", { method: "POST", body: {} });
    assert.equal(r.status, 201);
    return r.data.token;
  };
  const chat = async (token, message) => {
    const r = await call("/api/chat", { method: "POST", token, body: { message } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    return r.data;
  };
  /** Chat until the service is accepted (the contact step). */
  const accept = async (route = "cleaning", who = contact) => {
    const token = await fresh();
    let r;
    for (const m of FLOWS[route](who)) r = await chat(token, m);
    assert.equal(r.action, "contact", `expected the contact step, got: ${r.reply}`);
    return token;
  };
  const lastCode = () => "1234";
  /** Contact details, channel choice, then the code, as the page does. */
  const contactAndVerify = async (token, who = contact) => {
    const r = await call("/api/contact", { method: "POST", token, body: who });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    if (r.data.verification?.required && !r.data.verification?.verified) {
      if (!r.data.verification.sent) {
        const sent = await call("/api/verify/send", { method: "POST", token, body: { channel: "sms" } });
        assert.equal(sent.status, 200, JSON.stringify(sent.data));
      }
      const v = await call("/api/verify/check", { method: "POST", token, body: { code: lastCode() } });
      assert.equal(v.status, 200, JSON.stringify(v.data));
    }
    lc.calls.length = 0;
    if (twilio?.calls) twilio.calls.length = 0; // booking assertions exclude verification
    return r;
  };
  const prepare = async (route = "cleaning", who = contact) => {
    const token = await accept(route, who);
    await contactAndVerify(token, who);
    return token;
  };
  const slots = async (token, query = "") => (await call(`/api/availability${query}`, { token })).data.slots;
  const hold = (token, scheduledAt) => call("/api/holds", { method: "POST", token, body: { scheduledAt } });
  const confirm = (token, h, extra = {}) =>
    call("/api/bookings", { method: "POST", token, body: { holdId: h.id, idempotencyKey: randomUUID(), approved: true, ...extra } });
  const book = async (route = "cleaning", who = contact) => {
    const token = await prepare(route, who);
    const held = await hold(token, (await slots(token))[0].scheduledAt);
    assert.equal(held.status, 201, JSON.stringify(held.data));
    return confirm(token, held.data.hold);
  };
  const login = async () => {
    let r = await call("/api/admin/setup", { method: "POST", body: { setupToken: "test-only-setup-token", password: "Test-only-strong-password-2026" } });
    assert.equal(r.status, 201);
    r = await call("/api/admin/login", { method: "POST", body: { password: "Test-only-strong-password-2026" } });
    assert.equal(r.status, 200);
    return r.cookie;
  };
  const count = async (table) => Number((await db.query(`select count(*)::int as n from bob.${table}`))[0].n);
  return { db, store, jobber, lc, twilio, sendgrid, geo, origin, call, fresh, chat, accept, contactAndVerify, lastCode, prepare, slots, hold, confirm, book, login, count, tokenCalls, advance: (ms) => (now += ms), now: () => now };
}

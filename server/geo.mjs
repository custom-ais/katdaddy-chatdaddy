import { createHash } from "node:crypto";
import { createIntegrationStatus } from "./integration-status.mjs";
import { reportProviderUsage } from "./provider-usage.mjs";
// Geocoding + drive times.
// With GOOGLE_MAPS_API_KEY: Google Geocoding API + Routes API (real road drive times).
// Without it: US Census geocoder (free); drive feasibility stays unknown.
// Estimates are exported for tests/display only, never used by hard scheduling rules.
// If Google refuses or errors, the Census lookup is tried next. When every lookup fails the
// error has code GEO_UNAVAILABLE, and the reason is kept for the office dashboard.

const GEOCODE_TTL = 60 * 60 * 24 * 90;
const DRIVE_TTL = 5 * 60; // Road measurements expire quickly; final checks bypass cache.
// Global USD list prices, checked 2026-12-02. These estimates use the first paid
// tier before free usage, volume discounts or contract pricing.
// https://developers.google.com/maps/billing-and-pricing/pricing
const GEOCODING_USD_PER_REQUEST = 5 / 1000;
const ROUTE_MATRIX_ESSENTIALS_USD_PER_ELEMENT = 5 / 1000;

export function normalizeAddress(text) {
  return String(text || "").toLowerCase().replace(/[.,#]/g, " ").replace(/\s+/g, " ").trim();
}

export function haversineMiles(a, b) {
  const R = 3958.8, rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/** West Valley grid roads: ~1.3x detour at ~32 mph average. */
export const estimateDriveMinutes = (a, b) => Math.round((haversineMiles(a, b) * 1.3 * 60) / 32);

const pointKey = (p) => `${p.lat},${p.lng}`;
const LOOKUP_TIMEOUT_MS = 8000;
// Google requests for different starting points run this many at a time instead of one by one.
const GOOGLE_CONCURRENCY = 6;

/** Run fn over items with at most `limit` running at once. */
async function eachLimited(items, limit, fn) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; await fn(items[i], i); }
  }));
}
const ISSUE_KEY = "diag:geo";
// Address suggestions lean toward the West Valley (Places allows a 50 km bias circle).
const WEST_VALLEY = { latitude: 33.53, longitude: -112.38 };
const ADDRESS_TYPES = ["street_address", "premise", "subpremise"];

/** Google's error object from { error } or [{ error }], or null. */
export const googleErrorOf = (json) => (Array.isArray(json) ? json[0]?.error : json?.error) || null;

/** What to change in Google Cloud for the usual key problems, in plain words ("" if unknown). */
export function googleFix(err, httpStatus, api) {
  const reasons = (err?.details || []).map((d) => d?.reason).filter(Boolean).join(" ");
  const text = `${reasons} ${err?.status || ""} ${err?.message || ""}`;
  if (/SERVICE_DISABLED|has not been used|is disabled/i.test(text)) return `Fix: in Google Cloud, open APIs & Services → Library, find "${api}" and click Enable, in the same project as GOOGLE_MAPS_API_KEY. It can take a few minutes to start working.`;
  if (/API_KEY_SERVICE_BLOCKED|requests to this API .* are blocked/i.test(text)) return `Fix: in Google Cloud → APIs & Services → Credentials, open the key and add "${api}" under API restrictions.`;
  if (/REFERRER|referer/i.test(text)) return "Fix: the key only works from listed websites, and BOB calls Google from the server. In Google Cloud → Credentials, set the key's Application restrictions to None (or use a separate server key without a website restriction).";
  if (/IP_ADDRESS_BLOCKED|IP address/i.test(text)) return "Fix: the key only works from listed IP addresses, and Vercel's change. In Google Cloud → Credentials, set the key's Application restrictions to None.";
  if (/BILLING/i.test(text)) return "Fix: turn on billing for the Google Cloud project that owns the key.";
  if (/API_KEY_INVALID|API key not valid/i.test(text)) return "Fix: GOOGLE_MAPS_API_KEY in Vercel isn't a valid key. Copy it again from Google Cloud → Credentials and redeploy.";
  if (httpStatus === 429 || /RESOURCE_EXHAUSTED|quota/i.test(text)) return "Fix: the key hit a Google quota. Raise it under APIs & Services → Quotas, or try again later.";
  return "";
}

export function createGeo({ cache, googleKey = process.env.GOOGLE_MAPS_API_KEY || "", fetchImpl = fetch, clock = () => Date.now(), recordUsage } = {}) {
  const routeRevision = createHash('sha256').update(`google-road-measured-v2:${googleKey}`).digest('hex');
  const validPoint = p => p && Number.isFinite(p.lat) && Number.isFinite(p.lng) && Math.abs(p.lat) <= 90 && Math.abs(p.lng) <= 180;
  const cacheKey = (kind, from, to) => `${kind}:${routeRevision}:${pointKey(from)}>${pointKey(to)}`;
  const recent = hit => hit && Number.isFinite(hit.measuredAt) && clock() >= hit.measuredAt && clock() - hit.measuredAt < DRIVE_TTL * 1000;
  // Each cache lookup is a database round trip, so batches go in one when the cache supports it.
  const cacheGetMany = async (keys) => cache.kvGetMany ? cache.kvGetMany(keys) : new Map(await Promise.all(keys.map(async (k) => [k, await cache.kvGet(k)])));
  const cacheSetMany = async (entries, ttl) => { if (entries.length) await (cache.kvSetMany ? cache.kvSetMany(entries, ttl) : Promise.all(entries.map(([k, v]) => cache.kvSet(k, v, ttl)))); };
  const status = createIntegrationStatus({ cache, provider: 'google', revision: createHash('sha256').update(`google-maps-v1:${googleKey}`).digest('hex'), configured: Boolean(googleKey), operations: ['geocode', 'places', 'routes'], clock, legacyKey: ISSUE_KEY });
  const safeMessage = message => String(message || '').split(googleKey || '\0').join('[redacted]').replace(/([?&]key=)[^&\s)]+/gi, '$1[redacted]');
  const observe = async (operation, fn) => {
    try { const result = await fn(); await status.recordSuccess(operation); return result; }
    catch (error) { await status.recordFailure(operation, safeMessage(error.message)); throw error; }
  };
  /** GET a JSON API with a time limit; an error page or a hang becomes a plain Error. */
  async function getJson(url, label) {
    let response;
    try {
      response = await fetchImpl(url, { signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS) });
    } catch (error) {
      throw new Error(`${label} did not respond (${error.name === "TimeoutError" ? "timed out" : error.message})`);
    }
    const json = await response.json().catch(() => null);
    if (!json) throw new Error(`${label} returned ${response.status} without a usable answer`);
    return { response, json };
  }

  const component = (cs, type, short = false) => {
    const hit = (cs || []).find((c) => c.types?.includes(type));
    return hit ? (short ? hit.short_name : hit.long_name) : "";
  };

  async function geocodeGoogle(address) {
    const params = new URLSearchParams({ address, components: "country:US", key: googleKey });
    const { response, json } = await getJson(`https://maps.googleapis.com/maps/api/geocode/json?${params}`, "Google address lookup");
    // ZERO_RESULTS is billable even when reported as HTTP 4xx.
    // https://developers.google.com/maps/reporting-and-monitoring/reporting
    if ((response.ok && json.status === "OK") || json.status === "ZERO_RESULTS") {
      await reportProviderUsage(recordUsage, "google", "geocode", { requests: 1 }, GEOCODING_USD_PER_REQUEST);
    }
    if (!response.ok) throw new Error(`Google address lookup returned ${response.status}`);
    if (json.status === "ZERO_RESULTS") return null;
    // e.g. REQUEST_DENIED when the Geocoding API isn't enabled or the key only allows websites.
    if (json.status !== "OK") throw new Error(`Google address lookup refused: ${json.status}${json.error_message ? ` (${json.error_message})` : ""}`);
    const top = json.results[0], c = top.address_components;
    const number = component(c, "street_number");
    return {
      lat: top.geometry.location.lat,
      lng: top.geometry.location.lng,
      formatted: top.formatted_address,
      city: component(c, "locality") || component(c, "sublocality") || component(c, "neighborhood"),
      state: component(c, "administrative_area_level_1", true),
      zip: component(c, "postal_code"),
      neighborhood: component(c, "neighborhood"),
      precise: Boolean(number) && !top.partial_match,
      provider: "google",
    };
  }

  async function geocodeCensus(address) {
    const params = new URLSearchParams({ address, benchmark: "Public_AR_Current", format: "json" });
    const { response, json } = await getJson(`https://geocoding.geo.census.gov/geocoder/locations/onelineaddress?${params}`, "Census address lookup");
    if (!response.ok || !json.result) throw new Error(`Census address lookup returned ${response.status}${json.errors ? ` (${[].concat(json.errors).join("; ")})` : ""}`);
    const m = json.result.addressMatches?.[0];
    if (!m) return null;
    return {
      lat: m.coordinates.y,
      lng: m.coordinates.x,
      formatted: m.matchedAddress,
      city: String(m.addressComponents?.city || "").replace(/\b\w+/g, (w) => w[0] + w.slice(1).toLowerCase()),
      state: m.addressComponents?.state || "",
      zip: m.addressComponents?.zip || "",
      precise: true,
      provider: "census",
    };
  }

  async function geocode(address) {
    const norm = normalizeAddress(address);
    if (!norm) return null;
    const key = `geo:${norm}`;
    const cached = await cache.kvGet(key);
    if (cached) return cached.miss ? null : cached;
    const lookups = googleKey ? [geocodeGoogle, geocodeCensus] : [geocodeCensus];
    const problems = [];
    for (const lookup of lookups) {
      let result;
      try {
        result = lookup === geocodeGoogle ? await observe("geocode", () => lookup(address)) : await lookup(address);
      } catch (error) {
        problems.push(safeMessage(error.message));
        console.warn("[geo]", safeMessage(error.message));
        continue;
      }
      await cache.kvSet(key, result || { miss: true }, result ? GEOCODE_TTL : 6 * 3600);
      return result;
    }
    const message = problems.join(" Then: ");
    await cache.kvSet(ISSUE_KEY, { at: clock(), message }, 60 * 60 * 24 * 7).catch(() => {});
    const error = new Error(`Address lookup unavailable. ${message}`);
    error.code = "GEO_UNAVAILABLE";
    throw error;
  }

  /**
   * geocode() for a list of addresses (the calendar's jobs): the cached ones in one round trip,
   * the rest looked up a few at a time. An address that can't be located comes back null.
   */
  async function geocodeMany(addresses) {
    const keys = addresses.map((a) => { const norm = normalizeAddress(a); return norm ? `geo:${norm}` : null; });
    const hits = await cacheGetMany([...new Set(keys.filter(Boolean))]);
    const out = Array(addresses.length).fill(null), misses = [];
    keys.forEach((key, i) => {
      if (!key) return;
      const cached = hits.get(key);
      if (cached) out[i] = cached.miss ? null : cached;
      else misses.push(i);
    });
    await eachLimited(misses, GOOGLE_CONCURRENCY, async (i) => {
      try { out[i] = await geocode(addresses[i]); }
      catch (error) { console.warn("[geo] could not locate an address:", safeMessage(error.message)); }
    });
    return out;
  }

  // ---- address suggestions while the customer types (Google Places API (New)) ---------------
  // One token per address entry. Count successful requests separately; the session's
  // termination and SKU affect how Google bills autocomplete.
  const placesError = async (response, json, label) => {
    const err = googleErrorOf(json);
    const reason = err ? `${err.status || response.status}${err.message ? ` (${err.message})` : ""}` : response.status;
    const fix = googleFix(err, response.status, label.includes("Routes") ? "Routes API" : "Places API (New)");
    const message = safeMessage(`${label} failed: ${reason}${fix ? ` ${fix}` : ""}`);
    await cache.kvSet(ISSUE_KEY, { at: clock(), message }, 60 * 60 * 24 * 7).catch(() => {});
    return new Error(message);
  };

  /** Up to 5 suggestions: [{ id, main, secondary }]. Empty without a Google key. */
  async function suggestAddressesRaw(input, sessionToken) {
    if (!googleKey) return [];
    const response = await fetchImpl("https://places.googleapis.com/v1/places:autocomplete", {
      method: "POST",
      signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
      headers: { "Content-Type": "application/json", "X-Goog-Api-Key": googleKey },
      body: JSON.stringify({
        input, sessionToken, languageCode: "en", regionCode: "us", includedRegionCodes: ["us"],
        includedPrimaryTypes: ADDRESS_TYPES,
        locationBias: { circle: { center: WEST_VALLEY, radius: 50000 } },
      }),
    });
    const json = await response.json().catch(() => null);
    if (!response.ok || !json) throw await placesError(response, json, "Google address suggestions");
    await reportProviderUsage(recordUsage, "google", "autocomplete", { requests: 1 });
    return (json.suggestions || []).map((x) => x.placePrediction).filter((p) => p?.placeId).slice(0, 5).map((p) => ({
      id: p.placeId,
      main: p.structuredFormat?.mainText?.text || p.text?.text || "",
      secondary: p.structuredFormat?.secondaryText?.text || "",
    }));
  }

  /** The chosen suggestion as street / city / ZIP. Also primes the geocode cache for booking. */
  async function addressForRaw(placeId, sessionToken) {
    if (!googleKey) return null;
    const qs = sessionToken ? `?sessionToken=${encodeURIComponent(sessionToken)}` : "";
    const response = await fetchImpl(`https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}${qs}`, {
      signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
      headers: { "X-Goog-Api-Key": googleKey, "X-Goog-FieldMask": "addressComponents,formattedAddress,location" },
    });
    const json = await response.json().catch(() => null);
    if (!response.ok || !json) throw await placesError(response, json, "Google address details");
    await reportProviderUsage(recordUsage, "google", "place_details", { requests: 1 });
    const part = (type, short = false) => {
      const hit = (json.addressComponents || []).find((c) => c.types?.includes(type));
      return hit ? (short ? hit.shortText : hit.longText) || "" : "";
    };
    const number = part("street_number"), road = part("route", true), unit = part("subpremise");
    const street = [number, road].filter(Boolean).join(" ") + (unit ? ` #${unit}` : "");
    const out = {
      street,
      city: part("locality") || part("sublocality") || part("neighborhood"),
      state: part("administrative_area_level_1", true),
      zip: part("postal_code"),
      formatted: json.formattedAddress || "",
      precise: Boolean(number),
    };
    if (out.precise && out.city && out.zip && json.location) {
      const g = {
        lat: json.location.latitude, lng: json.location.longitude, formatted: out.formatted, city: out.city,
        state: out.state, zip: out.zip, neighborhood: part("neighborhood"), precise: true, provider: "google",
      };
      // The same key the contact step looks up, so booking doesn't geocode this address again.
      await cache.kvSet(`geo:${normalizeAddress(`${out.street}, ${out.city}, AZ ${out.zip}`)}`, g, GEOCODE_TTL).catch(() => {});
    }
    return out;
  }

  /** The last time every address lookup failed, for the dashboard (null if none this week). */
  const lastIssue = async () => (await cache.kvGet(ISSUE_KEY).catch(() => null)) || null;

  // A network failure or timeout is recorded for the Connections panel like any Google refusal.
  async function routesFetch(init) {
    try {
      return await fetchImpl("https://routes.googleapis.com/distanceMatrix/v2:computeRouteMatrix", init);
    } catch (error) {
      const message = safeMessage(`Google Routes (drive distance) didn't answer: ${error.name === "TimeoutError" ? "timed out" : error.message}`);
      await cache.kvSet(ISSUE_KEY, { at: clock(), message }, 60 * 60 * 24 * 7).catch(() => {});
      throw new Error(message);
    }
  }

  async function matrixRaw(origin, destinations) {
    const wp = (p) => ({ waypoint: { location: { latLng: { latitude: p.lat, longitude: p.lng } } } });
    const response = await routesFetch({
      method: "POST",
      signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
      headers: {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": googleKey,
        "X-Goog-FieldMask": "originIndex,destinationIndex,status,duration,condition,distanceMeters",
      },
      body: JSON.stringify({ origins: [wp(origin)], destinations: destinations.map(wp), travelMode: "DRIVE", routingPreference: "TRAFFIC_UNAWARE" }),
    });
    const json = await response.json().catch(() => null);
    // Errors come back as { error } or, because the matrix streams, as [{ error }].
    if (!response.ok || !Array.isArray(json) || googleErrorOf(json)) throw await placesError(response, json, "Google Routes (drive distance)");
    if (json.some(el => el.status?.code)) throw new Error("Google Routes returned an operation error.");
    // Each successful matrix request above sends one origin and N destinations with
    // TRAFFIC_UNAWARE and no advanced routing features (Compute Route Matrix Essentials).
    const elements = destinations.length;
    await reportProviderUsage(recordUsage, "google", "route_matrix", { requests: 1, elements }, elements * ROUTE_MATRIX_ESSENTIALS_USD_PER_ELEMENT);
    // Proto3 JSON omits zero values, so a missing index means 0.
    return json.map((el) => ({
      d: el.destinationIndex ?? 0,
      minutes: el.condition === "ROUTE_EXISTS" && el.duration ? (Number(String(el.duration).replace("s", "")) / 60) : null,
      miles: el.condition === "ROUTE_EXISTS" && !el.status?.code && Number.isFinite(el.distanceMeters) ? el.distanceMeters / 1609.344 : null,
    }));
  }

  const matrix = (origin, destinations) => observe('routes', () => matrixRaw(origin, destinations));
  const suggestAddresses = (input, sessionToken) => googleKey ? observe('places', () => suggestAddressesRaw(input, sessionToken)) : Promise.resolve([]);
  const addressFor = (placeId, sessionToken) => googleKey ? observe('places', () => addressForRaw(placeId, sessionToken)) : Promise.resolve(null);

  /** pairs: [{from, to}] -> minutes[] in the same order (null when unknown). */
  /** Group pair indexes by starting point, in chunks of 24 destinations (one Routes request each). */
  const chunksByOrigin = (pairs, indexes) => {
    const byOrigin = new Map();
    for (const i of indexes) {
      const k = pointKey(pairs[i].from);
      if (!byOrigin.has(k)) byOrigin.set(k, []);
      byOrigin.get(k).push(i);
    }
    const chunks = [];
    for (const group of byOrigin.values()) for (let s = 0; s < group.length; s += 24) chunks.push(group.slice(s, s + 24));
    return chunks;
  };

  async function driveMinutes(pairs, { fresh = false } = {}) {
    const out = new Array(pairs.length).fill(null);
    const candidates = [];
    pairs.forEach((p, i) => {
      if (!validPoint(p.from) || !validPoint(p.to)) return;
      if (pointKey(p.from) === pointKey(p.to)) return void (out[i] = 0);
      if (!googleKey) return; // No measured route: the scheduler must reject required travel legs.
      candidates.push(i);
    });
    const key = (i) => cacheKey("drive", pairs[i].from, pairs[i].to);
    const hits = fresh || !candidates.length ? new Map() : await cacheGetMany(candidates.map(key));
    const missing = [];
    for (const i of candidates) {
      const hit = hits.get(key(i));
      if (recent(hit) && Number.isFinite(hit.minutes) && hit.minutes >= 0) out[i] = hit.minutes;
      else missing.push(i);
    }
    const measured = [];
    await eachLimited(chunksByOrigin(pairs, missing), GOOGLE_CONCURRENCY, async (chunk) => {
      let elements = [];
      try {
        elements = await matrix(pairs[chunk[0]].from, chunk.map((i) => pairs[i].to));
      } catch (error) {
        console.warn("[geo] measured route unavailable; travel remains unknown:", safeMessage(error.message));
      }
      for (const [pos, i] of chunk.entries()) {
        const el = elements.find((e) => e.d === pos);
        out[i] = Number.isFinite(el?.minutes) && el.minutes >= 0 ? el.minutes : null;
        if (out[i] != null) measured.push([key(i), { minutes: out[i], measuredAt: clock() }]);
      }
    });
    await cacheSetMany(measured, DRIVE_TTL);
    return out;
  }

  // Coverage uses measured road miles only. A routing outage must never silently become a radius.
  async function roadRoutes(pairs, { fresh = false } = {}) {
    if (!googleKey) throw Object.assign(new Error("GOOGLE_MAPS_API_KEY isn't set in Vercel. Add it (from a Google Cloud project with the Routes API turned on) and redeploy."), { code: "ROUTING_UNAVAILABLE" });
    const out = Array(pairs.length).fill(null), candidates = [];
    for (let i = 0; i < pairs.length; i++) {
      const { from, to } = pairs[i];
      if (!validPoint(from) || !validPoint(to)) continue;
      if (pointKey(from) === pointKey(to)) { out[i] = { miles: 0, minutes: 0 }; continue; }
      candidates.push(i);
    }
    const key = (i) => cacheKey("road", pairs[i].from, pairs[i].to);
    const hits = fresh || !candidates.length ? new Map() : await cacheGetMany(candidates.map(key));
    const missing = [];
    for (const i of candidates) {
      const cached = hits.get(key(i));
      if (recent(cached) && Number.isFinite(cached.miles) && cached.miles >= 0) out[i] = cached;
      else missing.push(i);
    }
    const measured = [];
    let failure = null;
    await eachLimited(chunksByOrigin(pairs, missing), GOOGLE_CONCURRENCY, async (chunk) => {
      if (failure) return;
      let elements;
      try { elements = await matrix(pairs[chunk[0]].from, chunk.map((i) => pairs[i].to)); }
      catch (cause) { failure ||= cause; return; }
      for (let pos = 0; pos < chunk.length; pos++) {
        const i = chunk[pos], el = elements.find((e) => e.d === pos);
        if (!Number.isFinite(el?.miles) || el.miles < 0) continue;
        out[i] = { miles: el.miles, minutes: Number.isFinite(el.minutes) && el.minutes >= 0 ? el.minutes : null, measuredAt: clock() };
        measured.push([key(i), out[i]]);
      }
    });
    await cacheSetMany(measured, DRIVE_TTL);
    if (failure) throw Object.assign(new Error("Road-distance lookup is unavailable. Please try again or ask the office to review the address."), { code: "ROUTING_UNAVAILABLE", cause: failure });
    return out;
  }

  async function serviceAreaSamples(base, maximumMiles) {
    const key = `area-samples:${routeRevision}:${pointKey(base)}:${maximumMiles}`;
    const hit = await cache.kvGet(key);
    if (recent(hit)) return hit.samples;
    const points = [];
    for (const fraction of [0.25, 0.55, 0.85]) for (let bearing = 0; bearing < 12; bearing++) {
      const angle = bearing * Math.PI / 6, miles = maximumMiles * fraction;
      points.push({ lat: base.lat + miles * Math.cos(angle) / 69, lng: base.lng + miles * Math.sin(angle) / (69 * Math.cos(base.lat * Math.PI / 180)) });
    }
    const routes = await roadRoutes(points.map((to) => ({ from: base, to })));
    const samples = points.map((point, i) => ({ ...point, ...(routes[i] || {}), reachable: Boolean(routes[i]) }));
    await cache.kvSet(key, { samples, measuredAt: clock() }, DRIVE_TTL);
    return samples;
  }
  return { geocode, geocodeMany, driveMinutes, roadRoutes, serviceAreaSamples, lastIssue, diagnostics: status.snapshot, health: status.snapshot, suggestAddresses, addressFor, suggestions: Boolean(googleKey), provider: googleKey ? "google" : "estimate" };
}

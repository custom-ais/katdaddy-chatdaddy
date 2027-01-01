import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

// RFC 7636: code_verifier is 43-128 unreserved characters. 32 random bytes encode
// to 43 base64url characters, which is the minimum high-entropy length.
const VERIFIER_BYTES = 32;
const STATE_TTL_MS = 600_000;
export const JOBBER_OAUTH_COOKIE = "jobber_oauth";
export const JOBBER_OAUTH_START = "/api/jobber/oauth/start";

export function generateCodeVerifier() {
  return randomBytes(VERIFIER_BYTES).toString("base64url");
}

export function codeChallengeS256(verifier) {
  return createHash("sha256").update(String(verifier), "ascii").digest("base64url");
}

export function isCodeVerifier(value) {
  return typeof value === "string" && /^[A-Za-z0-9._~-]{43,128}$/.test(value);
}

function sign(secret, payload) {
  return createHmac("sha256", secret).update(payload).digest("base64url");
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && timingSafeEqual(left, right);
}

/** Signed cookie payload: state, expiry, HMAC. The verifier stays in the server-side state record. */
export function signOAuthCookie({ state, expiresAt, secret }) {
  const payload = `${state}.${expiresAt}`;
  return `${payload}.${sign(secret, payload)}`;
}

export function readOAuthCookie(value, { secret, now = Date.now() } = {}) {
  if (typeof value !== "string" || !secret) return null;
  const parts = value.split(".");
  if (parts.length !== 3) return null;
  const [state, expiresRaw, mac] = parts;
  const expiresAt = Number(expiresRaw);
  if (!state || !Number.isFinite(expiresAt) || expiresAt <= now) return null;
  const payload = `${state}.${expiresRaw}`;
  if (!safeEqual(mac, sign(secret, payload))) return null;
  return { state, expiresAt };
}

export function oauthCookieHeader({ value, maxAge, secure }) {
  return `${JOBBER_OAUTH_COOKIE}=${value}; HttpOnly; SameSite=Lax; Path=/api/jobber; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
}

export function clearOAuthCookieHeader({ secure } = {}) {
  return oauthCookieHeader({ value: "", maxAge: 0, secure });
}

export function oauthStateTtlMs() {
  return STATE_TTL_MS;
}

export function oauthCookieSecret(env = {}) {
  return String(env.JOBBER_CLIENT_SECRET || env.BOB_SECRET_KEY || "").trim();
}

export function authorizeUrlWithPkce(authorizeUrl, codeChallenge) {
  const url = new URL(authorizeUrl);
  url.searchParams.set("code_challenge", codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  return url.toString();
}

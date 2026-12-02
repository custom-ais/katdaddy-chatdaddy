// Server-only Twilio transport. Verify email uses the mailer attached to the
// Verify Service; it does not send booking-confirmation emails.
// Application/session guards and explicit provider selection belong to app.mjs.
import { reportProviderUsage } from "./provider-usage.mjs";
const isSid = (value, prefix) => typeof value === "string" && new RegExp(`^${prefix}[a-fA-F0-9]{32}$`).test(value);
const phone = (value) => typeof value === "string" && /^\+[1-9]\d{7,14}$/.test(value);
const email = (value) => typeof value === "string" && value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
const error = (code, message) => Object.assign(new Error(message), { code });
/**
 * Twilio's Virtual Phone: a simulated phone in the Twilio Console (Messaging > Virtual Phone). Texts
 * to it never reach a carrier, so they need no A2P 10DLC registration. SMS_VIRTUAL_PHONE=true sends
 * every ChatDaddy text there, marked with who it was meant for, so the real flows can be tested
 * before the campaign is approved. No real phone receives anything while it's on.
 */
export const VIRTUAL_PHONE = "+18777804236";

export function createTwilio({ env = process.env, fetchImpl = fetch, recordUsage } = {}) {
  const account = String(env.TWILIO_ACCOUNT_SID || "").trim();
  const key = String(env.TWILIO_API_KEY_SID || "").trim();
  const secret = String(env.TWILIO_API_KEY_SECRET || "").trim();
  const service = String(env.TWILIO_VERIFY_SERVICE_SID || "").trim();
  const messaging = String(env.TWILIO_MESSAGING_SERVICE_SID || "").trim();
  const credentials = isSid(account, "AC") && isSid(key, "SK") && Boolean(secret);
  const verifyConfigured = credentials && isSid(service, "VA");
  // This is an operator attestation, not a claim that an API key proves sender approval.
  const virtualPhone = env.SMS_VIRTUAL_PHONE === "true";
  const messagingConfigured = credentials && isSid(messaging, "MG") && (env.TWILIO_SMS_SENDER_APPROVED === "true" || virtualPhone);

  async function post(url, values, beforeSend) {
    let response;
    try {
      await beforeSend?.();
      response = await fetchImpl(url, {
        method: "POST",
        headers: { Authorization: `Basic ${Buffer.from(`${key}:${secret}`).toString("base64")}`, "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body: new URLSearchParams(values).toString(),
        signal: AbortSignal.timeout(10_000),
        redirect: "error",
      }, beforeSend);
    } catch {
      // Never retry an uncertain send; never expose raw errors, URLs or credentials.
      throw error("TWILIO_UNAVAILABLE", "The messaging provider could not be reached. Please try again later.");
    }
    if (!response.ok) {
      const code = response.status === 429 ? "TWILIO_RATE_LIMIT" : response.status === 404 ? "TWILIO_NOT_FOUND" : "TWILIO_REJECTED";
      throw error(code, response.status === 429 ? "Too many requests. Please wait before trying again." : "The messaging provider could not complete this request.");
    }
    try { return await response.json(); }
    catch { throw error("TWILIO_BAD_RESPONSE", "The messaging provider returned an invalid response."); }
  }

  async function sendVerification({ to, channel }) {
    if (!verifyConfigured) throw error("TWILIO_NOT_CONFIGURED", "Verification is not configured.");
    if (!(channel === "sms" ? phone(to) : channel === "email" && email(to))) throw error("INVALID_VERIFICATION_DESTINATION", "Choose a valid SMS number or email address.");
    const result = await post(`https://verify.twilio.com/v2/Services/${service}/Verifications`, { To: to, Channel: channel });
    if (!isSid(result.sid, "VE") || result.status !== "pending") throw error("TWILIO_BAD_RESPONSE", "The verification request was not accepted.");
    // Verify charges can combine channel, carrier and successful-verification fees.
    await reportProviderUsage(recordUsage, "twilio", `verify_${channel}`, { requests: 1 });
    return { sid: result.sid, status: result.status };
  }

  async function checkVerification({ sid, code }) {
    if (!verifyConfigured) throw error("TWILIO_NOT_CONFIGURED", "Verification is not configured.");
    if (!isSid(sid, "VE") || typeof code !== "string" || !/^\d{4,10}$/.test(code)) throw error("INVALID_VERIFICATION_CODE", "Enter the verification code you received.");
    const result = await post(`https://verify.twilio.com/v2/Services/${service}/VerificationCheck`, { VerificationSid: sid, Code: code });
    if (result.sid !== sid || !["pending", "approved", "canceled", "expired", "failed", "max_attempts_reached", "deleted"].includes(result.status)) throw error("TWILIO_BAD_RESPONSE", "The messaging provider returned an invalid response.");
    await reportProviderUsage(recordUsage, "twilio", "verify_check", { requests: 1, verifications: result.status === "approved" ? 1 : 0 });
    return { sid, status: result.status };
  }

  async function sendSms(to, message, { beforeSend } = {}) {
    if (!messagingConfigured) throw error("TWILIO_NOT_CONFIGURED", "An approved SMS sender is not configured.");
    if (!phone(to) || typeof message !== "string" || !message.trim() || message.length > 1600) throw error("INVALID_SMS", "A valid recipient and message are required.");
    const body = virtualPhone ? `[Test for •••-${to.slice(-4)}] ${message}`.slice(0, 1600) : message;
    const result = await post(`https://api.twilio.com/2010-04-01/Accounts/${account}/Messages.json`, { To: virtualPhone ? VIRTUAL_PHONE : to, MessagingServiceSid: messaging, Body: body }, beforeSend);
    if (!isSid(result.sid, "SM") || !["accepted", "queued", "sending", "sent", "delivered"].includes(result.status)) throw error("TWILIO_BAD_RESPONSE", "The SMS request was not accepted.");
    // A messaging-service send commonly returns price=null and num_segments="0"
    // until the sender is assigned. Record only values Twilio has actually supplied.
    // https://www.twilio.com/docs/messaging/api/message-resource
    const units = { requests: 1, messages: 1 };
    const segments = Number(result.num_segments);
    if (Number.isSafeInteger(segments) && segments > 0) units.segments = segments;
    const price = Number(result.price);
    const pricedInUsd = String(result.price_unit).toUpperCase() === "USD" &&
      /^-?\d+(?:\.\d+)?$/.test(String(result.price)) && Number.isFinite(price);
    await reportProviderUsage(recordUsage, "twilio", "sms", units, null, pricedInUsd ? Math.abs(price) : undefined);
    return { messageId: result.sid, status: result.status };
  }

  return { verifyConfigured, messagingConfigured, virtualPhone, sendVerification, checkVerification, sendSms };
}

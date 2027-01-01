// AES-256-GCM for Jobber OAuth tokens at rest. The key comes from
// JOBBER_TOKEN_ENCRYPTION_KEY and never leaves the server. Ciphertext is stored
// as enc:v1:<iv>:<tag>:<data> (base64url). Plaintext is never written to
// bob.jobber_connections and is never logged.

import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

const PREFIX = "enc:v1:";

export function jobberTokenEncryptionKey(env = process.env) {
  const raw = String(env?.JOBBER_TOKEN_ENCRYPTION_KEY || "").trim();
  if (!raw) return null;
  if (/^[0-9a-fA-F]{64}$/.test(raw)) return Buffer.from(raw, "hex");
  try {
    const decoded = Buffer.from(raw, "base64");
    if (decoded.length === 32) return decoded;
  } catch {
    // Fall through to a SHA-256 digest of the provided secret.
  }
  return createHash("sha256").update(raw, "utf8").digest();
}

export function isEncryptedJobberToken(value) {
  return typeof value === "string" && value.startsWith(PREFIX);
}

export function encryptJobberToken(plaintext, key) {
  if (!key) throw new Error("JOBBER_TOKEN_ENCRYPTION_KEY is required to encrypt Jobber tokens.");
  if (typeof plaintext !== "string" || !plaintext) throw new Error("A Jobber token is required.");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${PREFIX}${iv.toString("base64url")}:${tag.toString("base64url")}:${encrypted.toString("base64url")}`;
}

export function decryptJobberToken(payload, key) {
  if (!key) throw new Error("JOBBER_TOKEN_ENCRYPTION_KEY is required to decrypt Jobber tokens.");
  if (!isEncryptedJobberToken(payload)) throw new Error("Jobber token ciphertext is missing or not encrypted.");
  const parts = payload.slice(PREFIX.length).split(":");
  if (parts.length !== 3) throw new Error("Jobber token ciphertext is malformed.");
  const [ivPart, tagPart, dataPart] = parts;
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(ivPart, "base64url"));
  decipher.setAuthTag(Buffer.from(tagPart, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(dataPart, "base64url")), decipher.final()]).toString("utf8");
}

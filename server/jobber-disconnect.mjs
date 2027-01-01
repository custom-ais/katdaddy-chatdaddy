// APP_DISCONNECT and local Jobber token cleanup. Tokens are never logged or returned.
// Lookup is by Jobber account id so one tenant disconnect cannot clear another.

import { DVS_TENANT_ID, isSentinelJobberAccountId, sentinelJobberAccountId } from "./tenant-schema.mjs";
import { tenantSchemaReady } from "./tenants.mjs";
import { jobberTokenEncryptionKey } from "./jobber-token-crypto.mjs";

const RECONNECT_KEY = "jobber:reconnect-required";

const tokenTable = (env) => {
  const table = env?.JOBBER_TOKEN_TABLE || "chatdaddy_jobber_tokens";
  return /^[a-z_][a-z0-9_]*$/.test(table) ? table : "chatdaddy_jobber_tokens";
};

async function hasLegacyTable(db, table) {
  try {
    return Boolean((await db.query(`select to_regclass('public.${table}') as t`))[0]?.t);
  } catch {
    return false;
  }
}

async function clearLegacyRow(db, env) {
  const table = tokenTable(env);
  if (!(await hasLegacyTable(db, table))) return;
  // Keep the id=1 rollback row. Null tokens so this build and a previous build
  // both treat DVS as disconnected.
  await db.query(
    `insert into public.${table}(id,access_token,refresh_token,expires_at,updated_at) values(1,null,null,null,now())
     on conflict (id) do update set access_token=null, refresh_token=null, expires_at=null, updated_at=now()`,
  );
}

async function markReconnectRequired(store, { tenantId, jobberAccountId }) {
  try {
    await store.kvSet(RECONNECT_KEY, { at: Date.now(), tenantId: tenantId ?? null, jobberAccountId: jobberAccountId || null });
  } catch {
    // Health flags must not undo a disconnect.
  }
}

export async function clearJobberReconnectRequired(store) {
  try { await store.kvDel(RECONNECT_KEY); } catch { /* optional kv */ }
}

export async function jobberReconnectRequired(store) {
  try { return Boolean(await store.kvGet(RECONNECT_KEY)); } catch { return false; }
}

async function connectionByAccount(db, accountId) {
  if (!(await tenantSchemaReady(db))) return null;
  const [row] = await db.query(
    `select tenant_id, jobber_account_id, refresh_token, disconnected_at
     from bob.jobber_connections where jobber_account_id=$1`,
    [accountId],
  );
  return row || null;
}

async function dvsAccountId(store) {
  try {
    const saved = await store.kvGet("jobber:account");
    return typeof saved?.id === "string" ? saved.id : null;
  } catch {
    return null;
  }
}

async function clearConnectionRow(db, accountId) {
  await db.query(
    `update bob.jobber_connections
     set access_token=null, refresh_token=null, expires_at=null,
         disconnected_at=coalesce(disconnected_at, now()), updated_at=now()
     where jobber_account_id=$1`,
    [accountId],
  );
}

/**
 * Clear only the Jobber account named by an APP_DISCONNECT webhook.
 * Repeat deliveries are no-ops. Unknown accounts are ignored.
 */
export async function handleJobberAppDisconnect({ store, env = process.env, event } = {}) {
  const accountId = typeof event?.accountId === "string" ? event.accountId : "";
  if (!accountId) {
    console.info("[jobber] APP_DISCONNECT missing account id; no-op");
    return { status: "unknown_account" };
  }

  const db = store.db;
  const connectionsReady = Boolean(jobberTokenEncryptionKey(env)) && await tenantSchemaReady(db);
  let row = connectionsReady ? await connectionByAccount(db, accountId) : null;

  if (!row && connectionsReady) {
    const savedId = await dvsAccountId(store);
    if (savedId && savedId === accountId) {
      const [dvs] = await db.query(
        `select tenant_id, jobber_account_id, refresh_token, disconnected_at
         from bob.jobber_connections where tenant_id=$1`,
        [DVS_TENANT_ID],
      );
      if (dvs && (!dvs.jobber_account_id || dvs.jobber_account_id === accountId || isSentinelJobberAccountId(dvs.jobber_account_id) || dvs.jobber_account_id === sentinelJobberAccountId(DVS_TENANT_ID))) {
        row = dvs;
      }
    }
  }

  if (!row) {
    const savedId = await dvsAccountId(store);
    if (savedId && savedId === accountId) {
      await clearLegacyRow(db, env);
      await markReconnectRequired(store, { tenantId: DVS_TENANT_ID, jobberAccountId: accountId });
      console.info("[jobber] APP_DISCONNECT nulled the legacy DVS token row", JSON.stringify({ accountId }));
      return { status: "disconnected", tenantId: DVS_TENANT_ID };
    }
    console.info("[jobber] APP_DISCONNECT unknown account; no-op", JSON.stringify({ accountId }));
    return { status: "unknown_account" };
  }

  const already = Boolean(row.disconnected_at) || !row.refresh_token;
  if (row.jobber_account_id) await clearConnectionRow(db, row.jobber_account_id);
  else {
    await db.query(
      `update bob.jobber_connections
       set access_token=null, refresh_token=null, expires_at=null,
           disconnected_at=coalesce(disconnected_at, now()), updated_at=now()
       where tenant_id=$1`,
      [row.tenant_id],
    );
  }

  if (Number(row.tenant_id) === DVS_TENANT_ID) await clearLegacyRow(db, env);
  if (Number(row.tenant_id) === DVS_TENANT_ID) {
    await markReconnectRequired(store, { tenantId: row.tenant_id, jobberAccountId: accountId });
  }

  if (already) {
    console.info("[jobber] APP_DISCONNECT already disconnected; no-op", JSON.stringify({ accountId, tenantId: row.tenant_id }));
    return { status: "already_disconnected", tenantId: row.tenant_id };
  }
  console.info("[jobber] APP_DISCONNECT cleared tokens", JSON.stringify({ accountId, tenantId: row.tenant_id }));
  return { status: "disconnected", tenantId: row.tenant_id };
}

export function isRevokedJobberCredential(value) {
  const text = String(value || "");
  return /please delete this token/i.test(text)
    || /disconnected this app from their account/i.test(text)
    || /invalid_grant/i.test(text)
    || /refresh token is not valid/i.test(text);
}

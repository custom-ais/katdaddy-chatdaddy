// Tenant seed, tenant_id backfill, and Jobber connection backfill. Every step is
// gated on the additive schema being present so a deploy before DDL still runs.

import { DEFAULT_CONFIG, INITIAL_FAQS, INITIAL_TECHNICIANS } from "../shared/domain.mjs";
import {
  DVS_BOOKING_REPORT_EMAIL, DVS_COUNTRY, DVS_EMBED_ORIGINS, DVS_REGION, DVS_TENANT_ID,
  DVS_TENANT_NAME, DVS_TENANT_SLUG, DVS_TIMEZONE, TENANT_SCOPED_TABLES,
  isSentinelJobberAccountId, sentinelJobberAccountId,
} from "./tenant-schema.mjs";
import { encryptJobberToken, jobberTokenEncryptionKey } from "./jobber-token-crypto.mjs";

const json = (value) => JSON.stringify(value ?? null);

export async function tenantSchemaReady(db) {
  try {
    await db.query("select id, slug, name, timezone, default_region, default_country, branding, embed_origins, booking_report_email, settings from bob.tenants limit 0");
    await db.query("select id, tenant_id, jobber_account_id, access_token, refresh_token, expires_at, disconnected_at from bob.jobber_connections limit 0");
    await db.query("select tenant_id from bob.appointments limit 0");
    return true;
  } catch {
    return false;
  }
}

export async function tenantColumnsReady(db, table = "appointments") {
  if (!TENANT_SCOPED_TABLES.includes(table) && table !== "tenants") return false;
  try {
    await db.query(`select tenant_id from bob.${table} limit 0`);
    return true;
  } catch {
    return false;
  }
}

async function currentSetting(db, key, fallback) {
  try {
    const rows = await db.query("select value from bob.settings where key=$1", [key]);
    return rows.length ? rows[0].value : fallback;
  } catch {
    return fallback;
  }
}

export async function seedDvsTenant(db, clock = Date.now) {
  if (!(await tenantSchemaReady(db))) return false;
  const now = clock();
  const settings = await currentSetting(db, "config", DEFAULT_CONFIG);
  const faqs = await currentSetting(db, "faqs", INITIAL_FAQS);
  const technicians = await currentSetting(db, "technicians", INITIAL_TECHNICIANS);
  const name = (settings && settings.businessName) || DVS_TENANT_NAME;
  await db.query(
    `insert into bob.tenants (
       id, slug, name, timezone, default_region, default_country, branding, embed_origins,
       booking_report_email, settings, faqs, technicians, created, updated
     ) values ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::text[],$9,$10::jsonb,$11::jsonb,$12::jsonb,$13,$14)
     on conflict (id) do update set
       name = excluded.name,
       timezone = bob.tenants.timezone,
       default_region = bob.tenants.default_region,
       default_country = bob.tenants.default_country,
       booking_report_email = coalesce(bob.tenants.booking_report_email, excluded.booking_report_email),
       settings = case when bob.tenants.settings = '{}'::jsonb then excluded.settings else bob.tenants.settings end,
       faqs = coalesce(bob.tenants.faqs, excluded.faqs),
       technicians = coalesce(bob.tenants.technicians, excluded.technicians),
       updated = excluded.updated`,
    [
      DVS_TENANT_ID, DVS_TENANT_SLUG, name, DVS_TIMEZONE, DVS_REGION, DVS_COUNTRY,
      json({ businessName: name }), `{${DVS_EMBED_ORIGINS.map((o) => `"${o}"`).join(",")}}`,
      DVS_BOOKING_REPORT_EMAIL, json(settings || DEFAULT_CONFIG), json(faqs), json(technicians), now, now,
    ],
  );
  return true;
}

export async function backfillTenantIds(db) {
  if (!(await tenantSchemaReady(db))) return false;
  for (const table of TENANT_SCOPED_TABLES) {
    if (!(await tenantColumnsReady(db, table))) continue;
    await db.query(`update bob.${table} set tenant_id=$1 where tenant_id is null`, [DVS_TENANT_ID]);
  }
  return true;
}

export async function mirrorTenantSetting(db, key, value, clock = Date.now) {
  if (!(await tenantSchemaReady(db))) return;
  const column = key === "config" ? "settings" : key === "faqs" || key === "technicians" ? key : null;
  if (!column) return;
  const extra = key === "config" && value?.businessName
    ? ", name=$3, branding=jsonb_set(coalesce(branding,'{}'::jsonb), '{businessName}', to_jsonb($3::text), true)"
    : "";
  const params = extra ? [json(value), clock(), value.businessName, DVS_TENANT_ID] : [json(value), clock(), DVS_TENANT_ID];
  const tenantParam = extra ? "$4" : "$3";
  await db.query(
    `update bob.tenants set ${column}=$1::jsonb, updated=$2${extra} where id=${tenantParam}`,
    params,
  );
}

async function legacyTokenRow(db, table) {
  if (!/^[a-z_][a-z0-9_]*$/.test(table)) return null;
  try {
    const present = (await db.query(`select to_regclass('public.${table}') as t`))[0]?.t;
    if (!present) return null;
    const [row] = await db.query(`select access_token, refresh_token, expires_at, updated_at from public.${table} where id=1`);
    return row || null;
  } catch {
    return null;
  }
}

async function savedJobberAccount(db) {
  try {
    const rows = await db.query("select value from bob.kv where key=$1", ["jobber:account"]);
    const value = rows[0]?.value;
    if (value?.id && typeof value.id === "string") return { id: value.id, name: typeof value.name === "string" ? value.name : null };
  } catch {
    // kv may be unavailable during a partial start.
  }
  return null;
}

export async function backfillJobberConnection(db, { env = process.env, table = "chatdaddy_jobber_tokens", tenantId = DVS_TENANT_ID } = {}) {
  if (tenantId !== DVS_TENANT_ID) return { migrated: false, reason: "not_dvs" };
  if (!(await tenantSchemaReady(db))) return { migrated: false, reason: "schema" };
  const key = jobberTokenEncryptionKey(env);
  if (!key) {
    const legacy = await legacyTokenRow(db, table);
    if (legacy?.refresh_token) {
      console.warn("[jobber] JOBBER_TOKEN_ENCRYPTION_KEY is unset; leaving tokens on the legacy id=1 row and not writing bob.jobber_connections.");
    }
    return { migrated: false, reason: "encryption_key" };
  }
  const [existing] = await db.query(
    "select id, access_token, refresh_token, disconnected_at from bob.jobber_connections where tenant_id=$1",
    [tenantId],
  );
  if (existing?.refresh_token && !existing.disconnected_at) {
    await replaceSentinelJobberAccount(db, { tenantId });
    return { migrated: false, reason: "already_present" };
  }
  // A marketplace disconnect must stay disconnected. Re-importing the legacy row
  // would revive a token Jobber already invalidated.
  if (existing?.disconnected_at) return { migrated: false, reason: "disconnected" };
  const legacy = await legacyTokenRow(db, table);
  if (!legacy?.refresh_token) return { migrated: false, reason: "no_legacy_tokens" };
  const account = await savedJobberAccount(db);
  const accountId = account?.id || sentinelJobberAccountId(tenantId);
  const access = encryptJobberToken(legacy.access_token, key);
  const refresh = encryptJobberToken(legacy.refresh_token, key);
  await db.query(
    `insert into bob.jobber_connections (
       tenant_id, jobber_account_id, account_name, access_token, refresh_token, expires_at,
       connected_at, disconnected_at, created_at, updated_at
     ) values ($1,$2,$3,$4,$5,$6, coalesce($7::timestamptz, now()), null, now(), now())
     on conflict (tenant_id) do update set
       jobber_account_id = coalesce(bob.jobber_connections.jobber_account_id, excluded.jobber_account_id),
       account_name = coalesce(bob.jobber_connections.account_name, excluded.account_name),
       access_token = excluded.access_token,
       refresh_token = excluded.refresh_token,
       expires_at = excluded.expires_at,
       connected_at = coalesce(bob.jobber_connections.connected_at, excluded.connected_at),
       disconnected_at = null,
       updated_at = now()`,
    [tenantId, accountId, account?.name || null, access, refresh, legacy.expires_at || null, legacy.updated_at || null],
  );
  return { migrated: true, reason: "backfilled" };
}

export async function ensureTenants(store, { env = process.env, table } = {}) {
  const db = store.db;
  if (!(await tenantSchemaReady(db))) return false;
  await seedDvsTenant(db, store.clock || Date.now);
  await backfillTenantIds(db);
  await backfillJobberConnection(db, { env, table: table || env.JOBBER_TOKEN_TABLE || "chatdaddy_jobber_tokens" });
  return true;
}

export async function replaceSentinelJobberAccount(db, { tenantId = DVS_TENANT_ID } = {}) {
  if (!(await tenantSchemaReady(db))) return { updated: false, reason: "schema" };
  const account = await savedJobberAccount(db);
  if (!account?.id) return { updated: false, reason: "no_kv_account" };
  const [row] = await db.query(
    "select jobber_account_id, account_name from bob.jobber_connections where tenant_id=$1 and disconnected_at is null",
    [tenantId],
  );
  if (!row) return { updated: false, reason: "no_connection" };
  if (row.jobber_account_id === account.id) {
    if (!row.account_name && account.name) {
      await db.query(
        "update bob.jobber_connections set account_name=$2 where tenant_id=$1 and jobber_account_id=$3",
        [tenantId, account.name, account.id],
      );
    }
    return { updated: false, reason: "already_bound", accountId: account.id };
  }
  if (row.jobber_account_id && !isSentinelJobberAccountId(row.jobber_account_id)) {
    return { updated: false, reason: "already_bound", accountId: row.jobber_account_id };
  }
  await db.query(
    `update bob.jobber_connections
     set jobber_account_id=$2, account_name=$3
     where tenant_id=$1 and disconnected_at is null
       and (jobber_account_id is null or jobber_account_id=$4)`,
    [tenantId, account.id, account.name, sentinelJobberAccountId(tenantId)],
  );
  return { updated: true, reason: "bound", accountId: account.id };
}

export async function findConnectionByJobberAccountId(db, jobberAccountId) {
  if (!jobberAccountId || isSentinelJobberAccountId(jobberAccountId)) return null;
  if (!(await tenantSchemaReady(db))) return null;
  const [row] = await db.query(
    `select id, tenant_id, jobber_account_id, account_name, expires_at, connected_at, disconnected_at
     from bob.jobber_connections
     where jobber_account_id=$1`,
    [jobberAccountId],
  );
  return row || null;
}

export async function loadTenant(db, tenantId = DVS_TENANT_ID) {
  if (!(await tenantSchemaReady(db))) return null;
  const [row] = await db.query(
    `select id, slug, name, timezone, default_region, default_country, branding, embed_origins,
            booking_report_email, settings, faqs, technicians
     from bob.tenants where id=$1`,
    [tenantId],
  );
  return row || null;
}

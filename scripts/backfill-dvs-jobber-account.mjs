// One-time DVS Jobber account-id backfill. Reads bob.kv['jobber:account'] and
// writes the real id/name onto tenant 1 when the connection still has the
// sentinel. Does not print tokens. Do not run against production without approval.
//
//   node scripts/backfill-dvs-jobber-account.mjs
//
// Equivalent SQL (review before applying):
//   update bob.jobber_connections c
//   set jobber_account_id = kv.value->>'id',
//       account_name = kv.value->>'name',
//       updated_at = now()
//   from bob.kv kv
//   where c.tenant_id = 1
//     and kv.key = 'jobber:account'
//     and coalesce(kv.value->>'id', '') <> ''
//     and (c.jobber_account_id is null or c.jobber_account_id like 'legacy-tenant-%');

import { createDb } from "../server/db.mjs";
import { replaceSentinelJobberAccount } from "../server/tenants.mjs";

const db = await createDb(process.env);
try {
  const result = await replaceSentinelJobberAccount(db, { tenantId: 1 });
  console.log(JSON.stringify({ ok: true, ...result }));
} finally {
  await db.close?.();
}

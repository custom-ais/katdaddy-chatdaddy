// Proves origin/main (pre-#95) readers of public.chatdaddy_jobber_tokens id=1
// degrade when this build leaves the rollback row with null tokens.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createPgliteDb } from "../server/db.mjs";
import { createStore } from "../server/store.mjs";

const MAIN = "origin/main";

async function loadMainJobber(t) {
  const dir = await mkdtemp(path.join(tmpdir(), "main-jobber-"));
  execFileSync("git", ["worktree", "add", "--detach", dir, MAIN], { stdio: "pipe" });
  t.after(async () => {
    try { execFileSync("git", ["worktree", "remove", "--force", dir], { stdio: "pipe" }); } catch { /* already removed */ }
    await rm(dir, { recursive: true, force: true });
  });
  return import(pathToFileURL(path.join(dir, "server/jobber.mjs")).href);
}

test("origin/main Jobber readers treat a kept id=1 row with null tokens as disconnected", async (t) => {
  const { createJobber, tokenStoreFor } = await loadMainJobber(t);
  const db = await createPgliteDb();
  t.after(() => db.close());
  await db.exec(`create table if not exists public.chatdaddy_jobber_tokens (
    id smallint primary key default 1 check (id = 1),
    access_token text,
    refresh_token text,
    expires_at timestamptz,
    updated_at timestamptz not null default now()
  )`);
  const store = createStore(db);
  await store.init();
  await db.query(
    `insert into public.chatdaddy_jobber_tokens(id,access_token,refresh_token,expires_at)
     values (1,null,null,null)
     on conflict (id) do update set access_token=null, refresh_token=null, expires_at=null`,
  );

  let fetches = 0;
  const tokens = tokenStoreFor(store);
  const loaded = await tokens.load();
  assert.equal(loaded.refreshToken, null);
  assert.equal(loaded.accessToken, null);

  const jobber = createJobber({
    store,
    env: { JOBBER_CLIENT_ID: "client", JOBBER_CLIENT_SECRET: "secret", JOBBER_REDIRECT_URI: "https://example.test/callback" },
    tokens,
    fetchImpl: async () => {
      fetches += 1;
      throw new Error("origin/main must not call Jobber with null tokens");
    },
  });

  assert.equal(await jobber.connected(), false);
  assert.equal(await jobber.connectedAccount(), null);
  assert.equal(await jobber.accountIdentityRevision(), null);
  await assert.rejects(jobber.readVisits(Date.now(), Date.now() + 3600_000), { code: "JOBBER_NOT_CONNECTED" });
  await assert.rejects(jobber.listUsers(), { code: "JOBBER_NOT_CONNECTED" });
  await assert.rejects(jobber.ensureClientAndProperty({ firstName: "A", lastName: "B", phone: "6235550100" }, { street1: "1 Main", city: "Buckeye", zip: "85326" }), { code: "JOBBER_NOT_CONNECTED" });
  await assert.rejects(jobber.accountIdentity(), { code: "JOBBER_NOT_CONNECTED" });
  assert.equal(fetches, 0, "refresh and GraphQL must not run when the id=1 tokens are null");
});

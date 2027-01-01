// BOB's Postgres schema (Supabase). Everything lives in the `bob` schema, which is
// not exposed through Supabase's public Data API; only the server connects to it.
// Timestamps are epoch milliseconds (bigint), matching the original SQLite store.

import { ADMIN_AUTH_SCHEMA_SQL } from './admin-auth-schema.mjs';
import { TENANT_RLS_TABLES, TENANT_SCHEMA_SQL } from './tenant-schema.mjs';

export const SCHEMA_SQL = `
create schema if not exists bob;

create table if not exists bob.settings (
  key text primary key,
  value jsonb not null
);

create table if not exists bob.sessions (
  token text primary key,
  data jsonb not null,
  created bigint not null,
  expires bigint not null
);
create index if not exists sessions_expires on bob.sessions (expires);

create table if not exists bob.admins (
  token text primary key,
  expires bigint not null
);

create table if not exists bob.holds (
  id text primary key,
  session text not null,
  tech text not null,
  start_ms bigint not null,
  end_ms bigint not null,
  expires bigint not null,
  quote jsonb not null,
  lat double precision,
  lng double precision,
  address text,
  overflow boolean not null default false
);
alter table bob.holds add column if not exists overflow boolean not null default false;
create index if not exists holds_schedule on bob.holds (start_ms, end_ms, expires);
create index if not exists holds_session on bob.holds (session);

create table if not exists bob.appointments (
  id text primary key,
  session text,
  idem text unique,
  tech text not null,
  start_ms bigint not null,
  end_ms bigint not null,
  status text not null,
  data jsonb not null,
  jobber_job_id text,
  jobber_visit_id text,
  created bigint not null
);
create index if not exists appointments_schedule on bob.appointments (start_ms, end_ms, status);

-- Immutable ChatDaddy booking numbers: one sequence per Arizona billing cycle.
alter table bob.appointments add column if not exists booking_number integer;
alter table bob.appointments add column if not exists booking_cycle_start text;
create unique index if not exists appointments_cycle_booking_number
  on bob.appointments (booking_cycle_start, booking_number)
  where booking_number is not null;

create table if not exists bob.booking_counters (
  scope text primary key,
  last_number integer not null
);

create or replace function bob.protect_appointment_booking_number()
returns trigger
language plpgsql
as $fn$
begin
  if old.booking_number is not null then
    new.booking_number := old.booking_number;
    new.booking_cycle_start := old.booking_cycle_start;
    if old.data ? 'bookingNumber' then
      new.data := jsonb_set(coalesce(new.data, '{}'::jsonb), '{bookingNumber}', old.data->'bookingNumber', true);
    end if;
    if old.data ? 'bookingWeekNumber' then
      new.data := jsonb_set(new.data, '{bookingWeekNumber}', old.data->'bookingWeekNumber', true);
    end if;
    if old.data ? 'bookingYearNumber' then
      new.data := jsonb_set(new.data, '{bookingYearNumber}', old.data->'bookingYearNumber', true);
    end if;
    if old.data ? 'bookingCycleStart' then
      new.data := jsonb_set(new.data, '{bookingCycleStart}', old.data->'bookingCycleStart', true);
    end if;
  end if;
  return new;
end
$fn$;
drop trigger if exists appointments_protect_booking_number on bob.appointments;
create trigger appointments_protect_booking_number
  before update on bob.appointments
  for each row execute function bob.protect_appointment_booking_number();

create table if not exists bob.requests (
  id text primary key,
  session text,
  idem text unique,
  data jsonb not null,
  created bigint not null
);

-- Emergency / exception / 5 PM approvals (rulebook U3): pending until a named approver decides.
create table if not exists bob.approvals (
  id text primary key,
  session text not null,
  status text not null,
  data jsonb not null,
  created bigint not null,
  expires bigint not null
);
create index if not exists approvals_status on bob.approvals (status, expires);

create table if not exists bob.events (
  id text primary key,
  kind text not null,
  created bigint not null,
  data jsonb not null,
  status text not null,
  attempts integer not null default 0,
  next bigint not null default 0
);

create table if not exists bob.audit (
  id text primary key,
  created bigint not null,
  action text not null,
  target text not null
);

-- Cache, locks, rate limits and integration tokens.
create table if not exists bob.kv (
  key text primary key,
  value jsonb,
  expires bigint
);
create index if not exists kv_expires on bob.kv (expires);
` + ADMIN_AUTH_SCHEMA_SQL + TENANT_SCHEMA_SQL;

// Row-level security on, no policies: nothing but the server's own role can read these.
export const RLS_SQL = [
  "settings", "sessions", "admins", "holds", "appointments", "requests", "approvals", "events", "audit", "kv", "booking_counters",
  "auth_users", "auth_sessions", "auth_invitations", "auth_audit",
  ...TENANT_RLS_TABLES,
]
  .map((t) => `alter table bob.${t} enable row level security;`)
  .join("\n");

// Hosting without a database password: the server reaches Postgres through Supabase's REST
// API with the service-role key and this one function. It runs as the caller, and only the
// service role may call it — anonymous and signed-in Supabase users can't.
export const RPC_SQL = `
create or replace function public.bob_exec(q text)
returns jsonb
language plpgsql
set search_path = ''
as $fn$
declare
  result jsonb;
begin
  if q ~* '^\\s*(select|with)\\M' or q ~* '\\mreturning\\M' then
    execute format('with bob_rows as (%s) select coalesce(jsonb_agg(to_jsonb(bob_rows)), ''[]''::jsonb) from bob_rows', q) into result;
  else
    execute q;
    result := '[]'::jsonb;
  end if;
  return result;
end
$fn$;
revoke all on function public.bob_exec(text) from public;
do $grants$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then execute 'revoke all on function public.bob_exec(text) from anon'; end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then execute 'revoke all on function public.bob_exec(text) from authenticated'; end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    execute 'grant execute on function public.bob_exec(text) to service_role';
    execute 'grant usage on schema bob to service_role';
    execute 'grant select, insert, update, delete on all tables in schema bob to service_role';
    execute 'alter default privileges in schema bob grant select, insert, update, delete on tables to service_role';
  end if;
end
$grants$;
`;

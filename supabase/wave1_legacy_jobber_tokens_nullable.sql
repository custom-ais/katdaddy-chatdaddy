-- Additive: keep the legacy id=1 rollback row after a DVS disconnect by allowing
-- null tokens. Review-only. Do not run against production from CI.
-- Safe to re-run.

alter table public.chatdaddy_jobber_tokens alter column access_token drop not null;
alter table public.chatdaddy_jobber_tokens alter column refresh_token drop not null;

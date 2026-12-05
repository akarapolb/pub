/**
 * What the ledger keeps of a metered charge beyond its credits (see usage-event.ts). Every statement can be run again,
 * so a ledger made before usage events existed gets the table without being rebuilt.
 */
export const usageSchemaSql = `
-- One row per metered charge that came with a description of what it was and how it was priced. It is written in the
-- charge's own transaction, so a charge and its event stand or fall together, and a repeated key adds none. Money is
-- whole micro-dollars. The margin is what the price leaves after the vendor, so the three cannot disagree.
create table if not exists ledger_usage (
  id                uuid primary key default gen_random_uuid(),
  account_id        uuid not null references ledger_accounts (id),
  operation_id      uuid not null unique references ledger_operations (id),
  occurred_at       timestamptz not null,
  meter             text not null check (meter <> ''),
  model             text,
  rate_card         text,
  price_source      text not null check (price_source <> ''),
  credits           bigint not null check (credits > 0),
  vendor_usd_micros bigint not null check (vendor_usd_micros >= 0),
  price_usd_micros  bigint not null check (price_usd_micros >= 0),
  margin_usd_micros bigint generated always as (price_usd_micros - vendor_usd_micros) stored,
  quantities        jsonb not null default '{}'::jsonb check (jsonb_typeof(quantities) = 'object'),
  dimensions        jsonb not null default '{}'::jsonb check (jsonb_typeof(dimensions) = 'object'),
  ref               jsonb,
  created_at        timestamptz not null default now()
);
create index if not exists ledger_usage_account on ledger_usage (account_id, occurred_at);
create index if not exists ledger_usage_time on ledger_usage (occurred_at);

create or replace function ledger_usage_append_only() returns trigger language plpgsql as $$
begin
  raise exception 'ledger_usage is append-only';
end $$;
drop trigger if exists ledger_usage_no_change on ledger_usage;
create trigger ledger_usage_no_change before update or delete on ledger_usage
  for each row execute function ledger_usage_append_only();
`;

/**
 * The ledger's own tables, written for a database of their own. Credits are whole numbers. A grant's
 * `remaining` is always the sum of its entries, and only the overdraft row may sit below zero.
 */
export const ledgerSchemaSql = `
create table ledger_accounts (
  id          uuid primary key default gen_random_uuid(),
  product     text not null,
  external_id text not null,
  -- The plan, the credits it grants each cycle, and when the latest cycle began. All null for an account with no plan.
  plan        text,
  plan_grant  bigint check (plan_grant >= 0),
  cycle_start timestamptz,
  created_at  timestamptz not null default now(),
  unique (product, external_id),
  check ((plan is null) = (plan_grant is null) and (plan is null) = (cycle_start is null))
);

-- One row per request, keyed by the caller's idempotency key; a repeat gets the stored result back.
-- \`net\` is what the request's entries must add up to.
create table ledger_operations (
  id           uuid primary key default gen_random_uuid(),
  account_id   uuid not null references ledger_accounts (id),
  key          text not null,
  kind         text not null check (kind in ('grant', 'draw', 'expire', 'plan', 'cycle', 'import')),
  request_hash text not null,
  result       jsonb,
  net          bigint,
  created_at   timestamptz not null default now(),
  unique (account_id, key)
);

create table ledger_grants (
  id           uuid primary key default gen_random_uuid(),
  account_id   uuid not null references ledger_accounts (id),
  source       text not null check (source in ('plan', 'topup', 'promo', 'refund', 'adjustment', 'import', 'overdraft')),
  amount       bigint not null,
  remaining    bigint not null,
  priority     smallint not null default 0,
  effective_at timestamptz not null,
  expires_at   timestamptz,
  period_start timestamptz,
  voided_at    timestamptz,
  operation_id uuid references ledger_operations (id),
  created_at   timestamptz not null default now(),
  check (remaining <= amount),
  check (expires_at is null or expires_at > effective_at),
  check (voided_at is null or remaining = 0),
  check (case when source = 'overdraft'
              then amount = 0 and remaining <= 0 and expires_at is null
              else amount > 0 and remaining >= 0 and (source <> 'plan' or period_start is not null) end)
);
create unique index ledger_grants_one_debt on ledger_grants (account_id) where source = 'overdraft';
create unique index ledger_grants_plan_cycle on ledger_grants (account_id, period_start) where source = 'plan' and voided_at is null;
create index ledger_grants_plan_latest on ledger_grants (account_id, effective_at) where source = 'plan' and voided_at is null;
create index ledger_grants_spendable on ledger_grants (account_id, priority, expires_at) where remaining > 0;

-- Append-only: every change to a grant's remaining credits is one row here. \`at\` is when it took effect.
create table ledger_entries (
  id           bigserial primary key,
  account_id   uuid not null references ledger_accounts (id),
  operation_id uuid not null references ledger_operations (id),
  grant_id     uuid not null references ledger_grants (id),
  kind         text not null check (kind in ('grant', 'usage', 'adjustment', 'repay', 'expire', 'void', 'forgive')),
  delta        bigint not null check (delta <> 0),
  at           timestamptz not null default now(),
  created_at   timestamptz not null default now()
);
create index ledger_entries_grant on ledger_entries (grant_id);
create index ledger_entries_operation on ledger_entries (operation_id);
create index ledger_entries_account on ledger_entries (account_id, at);

create function ledger_entries_append_only() returns trigger language plpgsql as $$
begin
  raise exception 'ledger_entries is append-only';
end $$;
create trigger ledger_entries_no_change before update or delete on ledger_entries
  for each row execute function ledger_entries_append_only();
${usageSchemaSql}`;

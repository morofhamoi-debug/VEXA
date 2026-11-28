
create table if not exists public.market_telegram_oidc_nonces (
  nonce_hash text primary key
    check (nonce_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);

alter table public.market_telegram_oidc_nonces enable row level security;
revoke all on table public.market_telegram_oidc_nonces from public, anon, authenticated;
grant all on table public.market_telegram_oidc_nonces to service_role;

create index if not exists market_telegram_oidc_nonces_expires_idx
  on public.market_telegram_oidc_nonces (expires_at);

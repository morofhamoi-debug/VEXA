alter table public.market_wallet_ledger
  drop constraint if exists market_wallet_ledger_entry_type_check;

alter table public.market_wallet_ledger
  add constraint market_wallet_ledger_entry_type_check
  check (entry_type = any (array[
    'trade_buy','trade_sell','market_fee','admin_adjustment','refund','telegram_reward'
  ]));

create table if not exists public.market_khamoi_reward_claims (
  id uuid primary key default gen_random_uuid(),
  telegram_id text not null unique check (telegram_id ~ '^[0-9]{1,16}$'),
  user_id uuid not null unique references auth.users(id) on delete restrict,
  channel text not null default '@khamoi' check (channel = '@khamoi'),
  amount bigint not null default 100 check (amount = 100),
  created_at timestamptz not null default now()
);

alter table public.market_khamoi_reward_claims enable row level security;
revoke all on table public.market_khamoi_reward_claims from anon, authenticated;
grant select, insert, update, delete on table public.market_khamoi_reward_claims to service_role;

create table if not exists public.market_telegram_bot_sessions (
  telegram_id text primary key check (telegram_id ~ '^[0-9]{1,16}$'),
  user_id uuid references auth.users(id) on delete cascade,
  state text not null default 'idle' check (state in ('idle','awaiting_buy_price','awaiting_sell_price')),
  payload jsonb not null default '{}'::jsonb,
  expires_at timestamptz,
  updated_at timestamptz not null default now()
);

alter table public.market_telegram_bot_sessions enable row level security;
revoke all on table public.market_telegram_bot_sessions from anon, authenticated;
grant select, insert, update, delete on table public.market_telegram_bot_sessions to service_role;

create or replace function public.market_claim_khamoi_subscription_reward(
  p_user_id uuid,
  p_telegram_id text
)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_claim_id uuid;
  v_balance bigint;
begin
  if p_user_id is null or p_telegram_id is null
     or p_telegram_id !~ '^[0-9]{1,16}$' then
    raise exception using errcode = '22023', message = 'Invalid reward claim';
  end if;

  if not exists (
    select 1
    from public.market_telegram_accounts a
    where a.telegram_id = p_telegram_id
      and a.user_id = p_user_id
  ) then
    raise exception using errcode = '42501', message = 'Telegram account is not linked';
  end if;

  insert into public.market_khamoi_reward_claims(telegram_id,user_id,channel,amount)
  values (p_telegram_id,p_user_id,'@khamoi',100)
  on conflict do nothing
  returning id into v_claim_id;

  if v_claim_id is null then
    return jsonb_build_object('awarded',false,'reason','already_claimed');
  end if;

  insert into public.market_wallets(user_id,balance,reserved_balance,currency_code)
  values (p_user_id,0,0,'DEMO')
  on conflict (user_id) do nothing;

  update public.market_wallets
  set balance = balance + 100,
      updated_at = now()
  where user_id = p_user_id
    and currency_code = 'DEMO'
  returning balance into v_balance;

  if not found then
    raise exception using errcode = 'P0001', message = 'Wallet is unavailable';
  end if;

  insert into public.market_wallet_ledger(
    user_id,entry_type,amount,balance_after,description,actor_id,reason
  ) values (
    p_user_id,'telegram_reward',100,v_balance,
    'Бонус за подписку на канал @khamoi',p_user_id,'Однократная награда за подтверждённую подписку'
  );

  insert into public.market_notifications(user_id,notification_type,title,body,payload)
  values (
    p_user_id,'telegram_reward','Бонус начислен',
    'За подписку на @khamoi начислено 100 внутренних единиц.',
    jsonb_build_object('amount',100,'currency','DEMO','channel','@khamoi')
  );

  return jsonb_build_object(
    'awarded',true,'amount',100,'currency','DEMO','balance',v_balance
  );
end;
$function$;

revoke all on function public.market_claim_khamoi_subscription_reward(uuid,text) from public, anon, authenticated;
grant execute on function public.market_claim_khamoi_subscription_reward(uuid,text) to service_role;

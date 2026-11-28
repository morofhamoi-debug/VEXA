revoke all on table
  public.market_khamoi_reward_claims,
  public.market_telegram_bot_sessions,
  public.market_telegram_bot_updates
from public, anon, authenticated;

grant select, insert, update, delete on table
  public.market_khamoi_reward_claims,
  public.market_telegram_bot_sessions,
  public.market_telegram_bot_updates
to service_role;

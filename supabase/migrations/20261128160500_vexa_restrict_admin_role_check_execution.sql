revoke all on function private.market_is_admin(uuid) from public, anon, authenticated;
grant execute on function private.market_is_admin(uuid) to service_role;

revoke all on function public.market_admin_is_authorized(uuid) from public, anon, authenticated;
grant execute on function public.market_admin_is_authorized(uuid) to service_role;

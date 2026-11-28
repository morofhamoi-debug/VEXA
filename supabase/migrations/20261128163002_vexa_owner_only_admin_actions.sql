create or replace function private.market_is_owner(p_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $function$
  select exists (
    select 1
    from auth.users u
    where u.id = p_user_id
      and u.raw_app_meta_data ->> 'vexa_role' = 'OWNER'
  );
$function$;

create or replace function public.market_owner_is_authorized(p_actor_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $function$
begin
  return coalesce(private.market_is_owner(p_actor_id), false);
end;
$function$;

revoke all on function private.market_is_owner(uuid) from public, anon, authenticated;
grant execute on function private.market_is_owner(uuid) to service_role;

revoke all on function public.market_owner_is_authorized(uuid) from public, anon, authenticated;
grant execute on function public.market_owner_is_authorized(uuid) to service_role;

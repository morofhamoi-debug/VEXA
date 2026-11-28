create or replace function public.market_explicit_admin_is_authorized(p_actor_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $function$
  select exists (
    select 1
    from private.market_admins a
    where a.user_id = p_actor_id
  );
$function$;

revoke all on function public.market_explicit_admin_is_authorized(uuid)
  from public, anon, authenticated;
grant execute on function public.market_explicit_admin_is_authorized(uuid)
  to service_role;

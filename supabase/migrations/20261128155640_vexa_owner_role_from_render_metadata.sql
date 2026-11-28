create or replace function private.market_is_admin(p_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $function$
  select
    exists (
      select 1
      from private.market_admins a
      where a.user_id = p_user_id
    )
    or exists (
      select 1
      from auth.users u
      where u.id = p_user_id
        and u.raw_app_meta_data ->> 'vexa_role' = 'OWNER'
    );
$function$;

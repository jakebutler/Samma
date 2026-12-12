-- Management SQL invokes this last, after the unauthenticated HTTP probes.
create function samma.samma_self_test() returns boolean
language sql stable security invoker set search_path = '' as $$
  select
    (select count(*)=10 and bool_and(relrowsecurity and relforcerowsecurity)
       from pg_class where relnamespace='samma'::regnamespace and relkind='r')
    and not exists(select from pg_class c cross join pg_roles r
      where c.relnamespace='samma'::regnamespace and c.relkind='r'
        and r.rolname in ('anon','authenticated','service_role') and
          (has_table_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
           or has_any_column_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE,REFERENCES')))
    and (select count(*)=10 and bool_and(prosecdef and proconfig @> array['search_path=""']
      and pg_get_userbyid(proowner)=case when proname in ('samma_create_invite','samma_devices',
        'samma_redeem_invite','samma_remove_device') then 'samma_admin' else 'samma_api' end
      and has_function_privilege('authenticated',oid,'EXECUTE')
      and not has_function_privilege('anon',oid,'EXECUTE')
      and not has_function_privilege('service_role',oid,'EXECUTE'))
      from pg_proc where pronamespace='public'::regnamespace and starts_with(proname,'samma_'))
    and has_function_privilege('supabase_auth_admin','samma.before_user_created(jsonb)','EXECUTE')
$$;
revoke all on function samma.samma_self_test() from public,anon,authenticated,service_role;

create function samma.clear_redeemed_metadata() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  update auth.users u set raw_user_meta_data=u.raw_user_meta_data-'samma_invite'
    from samma.devices d where d.device_id=new.redeemed_by and u.id=d.auth_user_id
    and sha256(convert_to(u.raw_user_meta_data->>'samma_invite','UTF8'))=new.code_hash;
  return new;
end $$;
revoke all on function samma.clear_redeemed_metadata() from public,anon,authenticated,service_role;
create trigger clear_redeemed_metadata after update of redeemed_by on samma.invites
  for each row when (old.redeemed_by is null and new.redeemed_by is not null)
  execute function samma.clear_redeemed_metadata();

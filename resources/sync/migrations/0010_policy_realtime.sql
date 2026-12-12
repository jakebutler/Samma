alter table samma.libraries add column policy_rev bigint not null default 0;
grant update(policy,policy_rev) on samma.libraries to samma_api;

-- RLS must deny a subscription quietly, including ambiguous or removed sessions.
-- Reuse caller() so Cloud authentication rules apply here too.
create function samma.active_library() returns uuid
language plpgsql stable security definer set search_path = '' as $$
begin
  return (select l.library_id from samma.caller() c join samma.libraries l using(library_id)
    where l.state='active');
exception when insufficient_privilege then return null;
end $$;
grant create on schema samma to samma_admin;
alter function samma.active_library() owner to samma_admin;
revoke create on schema samma from samma_admin;
revoke all on function samma.active_library() from public,anon,authenticated,service_role;

do $realtime$
begin
  if to_regclass('realtime.messages') is not null then
    -- The policy references the helper by OID. Clients still have no schema usage.
    grant execute on function samma.active_library() to authenticated;
    -- Supabase owns this table (supabase_realtime_admin) and enables RLS on it.
    -- Only a table without RLS needs the ALTER, which then fails rather than
    -- installing a policy that would not apply.
    if not (select relrowsecurity from pg_class where oid='realtime.messages'::regclass) then
      alter table realtime.messages enable row level security;
    end if;
    create policy samma_receive on realtime.messages for select to authenticated using (
      extension='broadcast' and topic=(select realtime.topic())
      and topic='samma:lib:' || (select samma.active_library())
    );
  end if;
end $realtime$;

-- Run as the installer for Realtime's insert, without giving samma_api or
-- clients any write access to realtime.messages. Never broadcast item data.
create function samma.broadcast_change() returns trigger
language plpgsql security definer set search_path = '' as $$
declare me record; payload jsonb;
begin
  if to_regprocedure('realtime.send(jsonb,text,text,boolean)') is null then return null; end if;
  select * into me from samma.caller();
  if me.library_id <> new.library_id then return null; end if;
  if tg_table_name='writer_receipts' then
    payload := jsonb_build_object('seq',new.outcome->'last_seq','device_id',me.device_id);
  else
    payload := jsonb_build_object('policy_rev',new.policy_rev,'device_id',me.device_id);
  end if;
  perform realtime.send(payload,'changed','samma:lib:' || me.library_id,true);
  return null;
exception when others then
  -- Each trigger invocation has its own savepoint. Polling still works.
  return null;
end $$;
revoke all on function samma.broadcast_change() from public,anon,authenticated,service_role;

-- Exactly one receipt write per new batch, none for a replay. Only applied
-- items allocate a sequence. This works on both sides of the Cloud wrapper.
create trigger broadcast_push after insert or update on samma.writer_receipts
  for each row when (new.outcome @> '{"results":[{"outcome":"applied"}]}')
  execute function samma.broadcast_change();
create trigger broadcast_policy after update of policy_rev on samma.libraries
  for each row when (new.policy_rev > old.policy_rev)
  execute function samma.broadcast_change();

create function public.samma_set_policy(p_epoch int,p_expected_rev bigint,p_policy jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare me record; lib samma.libraries;
begin
  select * into me from samma.caller();
  -- As for push, charge the request before validating it. Own projects
  -- don't install cloud_write_allowed(), so resolve it only in Cloud mode.
  if (select mode='cloud' from samma.instance) then
    if not samma.cloud_write_allowed() then return '{"status":"rate_limited"}'; end if;
  end if;
  select * into strict lib from samma.libraries where library_id=me.library_id for update;
  if p_epoch is distinct from lib.epoch then return jsonb_build_object('status','stale_epoch','epoch',lib.epoch); end if;
  if lib.state in ('frozen','moved') then
    return jsonb_build_object('status','moved_or_frozen','state',lib.state,'moved_to',lib.moved_to);
  end if;
  if jsonb_typeof(p_policy) is distinct from 'object' or octet_length(p_policy::text)>4096 then
    return '{"status":"invalid_request","code":"invalid_policy"}';
  end if;
  if exists(select from jsonb_each(p_policy) where jsonb_typeof(value)<>'boolean') then
    return '{"status":"invalid_request","code":"invalid_policy"}';
  end if;
  if lib.policy_rev is distinct from p_expected_rev then
    return jsonb_build_object('status','conflict','policy',lib.policy,'policy_rev',lib.policy_rev);
  end if;
  update samma.libraries set policy=p_policy,policy_rev=policy_rev+1
    where library_id=me.library_id returning * into lib;
  return jsonb_build_object('status','ok','policy',lib.policy,'policy_rev',lib.policy_rev);
end $$;
grant create on schema public to samma_api;
alter function public.samma_set_policy(int,bigint,jsonb) owner to samma_api;
revoke create on schema public from samma_api;
revoke all on function public.samma_set_policy(int,bigint,jsonb) from public,anon,authenticated,service_role;
grant execute on function public.samma_set_policy(int,bigint,jsonb) to authenticated;

create or replace function public.samma_hello(p_epoch int, p_device jsonb, p_cursor bigint default null, p_chain text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare me record;
begin
  select * into me from samma.caller();
  if jsonb_typeof(p_device) is distinct from 'object' then return '{"status":"invalid_request"}'; end if;
  update samma.devices set name = coalesce(p_device->>'name',name),
    model = coalesce(p_device->>'model',model), app_version = coalesce(p_device->>'app_version',app_version),
    writer_version = coalesce((p_device->>'writer_version')::int,writer_version), last_seen_at = now()
    where device_id = me.device_id and library_id = me.library_id;
  return (select jsonb_build_object('status','ok','library_id',l.library_id,'instance_id',i.instance_id,
    'epoch',l.epoch,'state',l.state,'moved_to',l.moved_to,'schema_version',i.schema_version,
    'policy',l.policy,'policy_rev',l.policy_rev,
    'min_writer_version',i.min_writer_version,'last_seq',l.last_seq,'chain_head',l.chain_head,
    'device_id',me.device_id,'storage_bytes',
      (select coalesce(sum(pg_column_size(fields)),0) from samma.items where library_id = l.library_id)
      + (select coalesce(sum(octet_length(bytes)),0) from samma.blob_chunks where library_id = l.library_id),
    'cursor_ok',case when p_cursor is null then null when p_cursor = 0 then p_chain is not distinct from ''
      else p_cursor <= l.last_seq and exists(select from samma.changes c where c.library_id = l.library_id
        and c.seq = p_cursor and c.chain = p_chain) end)
    from samma.libraries l cross join samma.instance i where l.library_id = me.library_id);
exception when data_exception then return '{"status":"invalid_request"}';
end $$;

-- 0008 replaces the self-test whenever Cloud mode is activated. Install the
-- expanded check on upgrade and after that trigger on subsequent activations.
create function samma.install_policy_self_test() returns trigger
language plpgsql security invoker set search_path = '' as $install$
begin
  create or replace function samma.samma_self_test() returns boolean
  language sql stable security invoker set search_path = '' as $$
    select
      (select count(*)=10 and bool_and(relrowsecurity and relforcerowsecurity)
         from pg_class where relnamespace='samma'::regnamespace and relkind='r')
      and not exists(select from pg_class c cross join pg_roles r
        where c.relnamespace='samma'::regnamespace and c.relkind='r'
          and r.rolname in ('anon','authenticated','service_role') and
            (has_table_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
             or has_any_column_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE,REFERENCES')))
      and (select count(*)=(select case mode when 'cloud' then 14 else 11 end from samma.instance)
        and bool_and(prosecdef and proconfig @> array['search_path=""']
        and pg_get_userbyid(proowner)=case when proname in ('samma_create_invite','samma_devices',
          'samma_redeem_invite','samma_remove_device') then 'samma_admin'
          when proname in ('samma_cloud_load','samma_cloud_enroll','samma_erase_library')
          then (select pg_get_userbyid(relowner) from pg_class where oid='samma.instance'::regclass) else 'samma_api' end
        and has_function_privilege('authenticated',oid,'EXECUTE')=(proname<>'samma_cloud_load')
        and not has_function_privilege('anon',oid,'EXECUTE')
        and has_function_privilege('service_role',oid,'EXECUTE')=(proname='samma_cloud_load'))
        from pg_proc where pronamespace='public'::regnamespace and starts_with(proname,'samma_'))
      and has_function_privilege('supabase_auth_admin','samma.before_user_created(jsonb)','EXECUTE')
  $$;
  return new;
end $install$;
revoke all on function samma.install_policy_self_test() from public,anon,authenticated,service_role;
create trigger install_policy_self_test after update of mode,schema_version on samma.instance
  for each row when (new.schema_version=10) execute function samma.install_policy_self_test();

update samma.instance set schema_version=10 where schema_version<10;
notify pgrst,'reload schema';

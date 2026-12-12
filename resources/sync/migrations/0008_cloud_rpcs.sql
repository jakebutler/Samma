-- The own-project HTTP surface stays identical. Activate Cloud RPCs when the
-- operator initializes a Cloud instance, including a fresh ledger installation.
create function samma.install_cloud_rpcs() returns trigger
language plpgsql security invoker set search_path = '' as $activate$
begin
  execute $ddl$
create or replace function public.samma_cloud_enroll(p_device jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid(); sid uuid := (current_setting('request.jwt.claims',true)::jsonb->>'session_id')::uuid;
  lib samma.libraries; dev uuid;
begin
  if not exists(select from auth.users u join auth.sessions s on s.user_id=u.id
    where u.id=uid and s.id=sid and not u.is_anonymous and nullif(u.email,'') is not null
    and u.email_confirmed_at is not null) or
    current_setting('request.jwt.claims',true)::jsonb->>'is_anonymous'='true' then raise exception 'samma:email_required'; end if;
  if jsonb_typeof(p_device) is distinct from 'object' then raise exception 'samma:invalid_request'; end if;
  perform pg_advisory_xact_lock(hashtextextended(uid::text,2));
  if (select mode from samma.instance for share)<>'cloud' then raise exception 'samma:cloud_required'; end if;
  select * into lib from samma.libraries where owner_user_id=uid for update;
  if not found then
    if not (select enrollment_open from samma.instance) then raise exception 'samma:enrollment_closed'; end if;
    insert into samma.libraries(owner_user_id) values(uid) returning * into lib;
  end if;
  if lib.state='erased' then raise exception 'samma:library_erased'; end if;
  if not exists(select from auth.sessions where id=sid and user_id=uid) or exists(
    select from samma.devices where auth_session_id=sid and auth_user_id=uid and removed_at is not null
  ) then raise exception 'samma:not_a_device'; end if;
  select device_id into dev from samma.devices where library_id=lib.library_id and auth_user_id=uid
    and auth_session_id=sid and removed_at is null;
  if dev is null then
    insert into samma.devices(library_id,auth_user_id,auth_session_id,name,model,app_version)
      values(lib.library_id,uid,sid,left(p_device->>'name',200),left(p_device->>'model',100),
        left(p_device->>'app_version',100)) returning device_id into dev;
  end if;
  return jsonb_build_object('library_id',lib.library_id,'epoch',lib.epoch,'device_id',dev,
    'instance_id',(select instance_id from samma.instance));
end $$;

create or replace function samma.cloud_device_limit() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform from samma.libraries where library_id=new.library_id and state <> 'erased' for update;
  if not found then raise exception 'samma:library_erased'; end if;
  if (select count(*) from samma.devices where library_id=new.library_id and removed_at is null)
    >= (select library_device_limit from samma.instance) then raise exception 'samma:device_limit'; end if;
  return new;
end $$;
create or replace trigger cloud_device_limit before insert on samma.devices
  for each row execute function samma.cloud_device_limit();

create or replace function public.samma_erase_library(p_confirm boolean) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid(); lib samma.libraries;
  sid uuid := (current_setting('request.jwt.claims',true)::jsonb->>'session_id')::uuid;
begin
  if p_confirm is not true then raise exception 'samma:confirmation_required'; end if;
  select * into lib from samma.libraries where owner_user_id=uid for update;
  if not found or not exists(select from auth.sessions where id=sid and user_id=uid)
    or not exists(select from samma.devices where library_id=lib.library_id and auth_session_id=sid
      and auth_user_id=uid and removed_at is null) then raise exception 'samma:not_owner'; end if;
  if lib.state<>'erased' then
    update samma.libraries set epoch=epoch+1,state='erased',policy='{}',moved_to=null,
      last_seq=0,chain_head='' where library_id=lib.library_id returning * into lib;
    delete from samma.invites where library_id=lib.library_id;
    delete from samma.writer_receipts where library_id=lib.library_id;
    delete from samma.changes where library_id=lib.library_id;
    delete from samma.items where library_id=lib.library_id;
    delete from samma.blob_chunks where library_id=lib.library_id;
    delete from samma.blobs where library_id=lib.library_id;
    update samma.devices set removed_at=now() where library_id=lib.library_id
      and auth_user_id<>uid and removed_at is null;
    delete from samma.devices where library_id=lib.library_id and auth_user_id<>uid;
    update samma.devices set name=null,model=null,app_version=null where library_id=lib.library_id;
  end if;
  return jsonb_build_object('status','erased','epoch',lib.epoch,'owner_id',uid);
end $$;

-- Maintain an incremental logical footprint including receipts, history and incomplete uploads.
create or replace function samma.cloud_bound_device_metadata() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.name := left(new.name,200);
  new.model := left(new.model,100);
  new.app_version := left(new.app_version,100);
  return new;
end $$;
revoke all on function samma.cloud_bound_device_metadata() from public,anon,authenticated,service_role;
create or replace trigger cloud_device_metadata before insert or update on samma.devices
  for each row execute function samma.cloud_bound_device_metadata();

create or replace function samma.cloud_account_bytes() returns trigger
language plpgsql security definer set search_path = ''
set timezone='UTC' as $bytes$
declare delta bigint := 0; lib uuid; total bigint;
begin
  if tg_op <> 'DELETE' then
    lib := new.library_id;
    if tg_table_name='blob_chunks' then delta := 128+octet_length(new.bytes);
    else delta := octet_length(to_jsonb(new)::text)+64; end if;
  end if;
  if tg_op <> 'INSERT' then
    lib := old.library_id;
    if tg_table_name='blob_chunks' then delta := delta-128-octet_length(old.bytes);
    else delta := delta-octet_length(to_jsonb(old)::text)-64; end if;
  end if;
  update samma.libraries set used_bytes=used_bytes+delta where library_id=lib returning used_bytes into total;
  if delta>0 and total>(select library_byte_limit from samma.instance) then
    raise exception using errcode='SM007',message='samma:library_full';
  end if;
  return null;
end $bytes$;
do $$ declare tbl text;
begin
  foreach tbl in array array['items','changes','writer_receipts','blobs','blob_chunks'] loop
    execute format('create or replace trigger cloud_bytes after insert or update or delete on samma.%I
      for each row execute function samma.cloud_account_bytes()',tbl);
  end loop;
end $$;

create or replace function samma.cloud_write_allowed() returns boolean
language plpgsql security definer set search_path = '' as $$
declare lib uuid := samma.caller_library(); minute timestamptz := date_trunc('minute',clock_timestamp());
begin
  update samma.libraries set write_minute=minute,
    write_count=case when write_minute=minute then write_count+1 else 1 end
    where library_id=lib and state<>'erased' and (write_minute is distinct from minute or
      write_count<(select library_writes_per_minute from samma.instance));
  return found;
end $$;

-- Keep the shared protocol implementation private behind the Cloud write guard.
do $$ declare sig text;
begin
  foreach sig in array array['samma_push(integer,uuid,integer,bigint,text,jsonb)',
    'samma_put_blob_chunks(integer,text,bigint,integer,jsonb)'] loop
    if to_regprocedure('samma.'||sig) is null then
      execute 'alter function public.'||sig||' set schema samma';
      execute 'revoke all on function samma.'||sig||' from authenticated';
    end if;
  end loop;
end $$;
create or replace function public.samma_push(p_epoch int,p_writer_id uuid,p_writer_version int,
  p_batch_no bigint,p_request_hash text,p_items jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  if not samma.cloud_write_allowed() then return '{"status":"rate_limited"}'; end if;
  begin return samma.samma_push($1,$2,$3,$4,$5,$6);
  exception when sqlstate 'SM007' then return '{"status":"library_full"}'; end;
end $$;
create or replace function public.samma_put_blob_chunks(p_epoch int,p_hash text,p_size bigint,
  p_chunk_count int,p_chunks jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  if not samma.cloud_write_allowed() then return '{"status":"rate_limited"}'; end if;
  begin return samma.samma_put_blob_chunks($1,$2,$3,$4,$5);
  exception when sqlstate 'SM007' then return '{"status":"library_full"}'; end;
end $$;

create or replace function public.samma_cloud_load() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('database_bytes',n,'database_limit_bytes',500000000,
    'database_threshold',n>=350000000,'egress_limit_bytes',5000000000,'mau_limit',50000,
    'items',(select count(*) from samma.items),'changes',(select count(*) from samma.changes),
    'blobs',(select count(*) from samma.blobs),'blob_chunks',(select count(*) from samma.blob_chunks),
    'libraries',(select count(*) from samma.libraries where state<>'erased'),
    'devices',(select count(*) from samma.devices d join samma.libraries using(library_id)
      where removed_at is null and state<>'erased'),
    'active_devices_7d',(select count(*) from samma.devices d join samma.libraries using(library_id)
      where removed_at is null and state<>'erased' and last_seen_at>=now()-interval '7 days'))
  from pg_database_size(current_database()) n
$$;

revoke all on function samma.cloud_write_allowed(),samma.cloud_account_bytes(),samma.cloud_device_limit(),
  public.samma_push(int,uuid,int,bigint,text,jsonb),public.samma_put_blob_chunks(int,text,bigint,int,jsonb),
  public.samma_cloud_enroll(jsonb),public.samma_erase_library(boolean),public.samma_cloud_load()
  from public,anon,authenticated,service_role;
grant execute on function public.samma_cloud_enroll(jsonb),public.samma_erase_library(boolean),
  public.samma_push(int,uuid,int,bigint,text,jsonb),public.samma_put_blob_chunks(int,text,bigint,int,jsonb)
  to authenticated;
grant execute on function public.samma_cloud_load() to service_role;
grant execute on function samma.cloud_write_allowed() to samma_api;
grant create on schema public to samma_api;
alter function public.samma_push(int,uuid,int,bigint,text,jsonb) owner to samma_api;
alter function public.samma_put_blob_chunks(int,text,bigint,int,jsonb) owner to samma_api;
revoke create on schema public from samma_api;

-- Management SQL invokes this last, after the unauthenticated HTTP probes.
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
    and (select count(*)=13 and bool_and(prosecdef and proconfig @> array['search_path=""']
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
revoke all on function samma.samma_self_test() from public,anon,authenticated,service_role;


notify pgrst,'reload schema';

$ddl$;
  return new;
end $activate$;
revoke all on function samma.install_cloud_rpcs() from public,anon,authenticated,service_role;
create trigger install_cloud_rpcs after update of mode on samma.instance
  for each row when (new.mode='cloud') execute function samma.install_cloud_rpcs();
update samma.instance set mode=mode where mode='cloud';
update samma.instance set schema_version=8 where schema_version<8;

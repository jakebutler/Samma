-- Dedicated project: fail closed on an existing bucket or an extra permissive
-- policy. Policies on the same table are ORed, even across different names.
insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
values ('samma-attachments','samma-attachments',false,52428800,
  array['image/png','image/jpeg','image/gif','image/webp']);

alter table samma.instance add column attachment_byte_limit bigint not null default 67108864
  check (attachment_byte_limit > 0);
create table samma.attachments (
  library_id uuid not null references samma.libraries,
  hash text not null check (hash ~ '^[0-9a-f]{64}$'),
  size bigint not null check (size between 1 and 52428800),
  mime text not null check (mime in ('image/png','image/jpeg','image/gif','image/webp')),
  state text not null default 'reserved' check (state in ('reserved','stored')),
  reserved_by uuid not null, reserved_at timestamptz not null default now(),
  stored_at timestamptz, unreferenced_since timestamptz,
  purge_moved boolean not null default false,
  primary key(library_id,hash)
);
alter table samma.attachments enable row level security;
alter table samma.attachments force row level security;
create policy installer on samma.attachments to current_user using (true) with check (true);
create policy library_scope on samma.attachments to samma_api
  using (library_id = (select samma.caller_library()));
revoke all on samma.attachments from public,anon,authenticated,service_role;
grant select,insert,delete,update(state,reserved_by,reserved_at,stored_at,unreferenced_since,purge_moved)
  on samma.attachments to samma_api;
create index live_attachment_hash on samma.items(library_id,(fields->>'hash'))
  where entity='attachment' and deleted_at is null and length(fields->>'hash')=64;

-- Only the installer reads Auth and Storage. No schema/table grants on either
-- service for the RPC roles. The object lookup cannot name another library.
create function samma.attachment_caller(out library_id uuid,out device_id uuid)
returns record language plpgsql stable security definer set search_path = '' as $$
begin
  select * into library_id,device_id from samma.caller();
  if not exists(select from auth.sessions where user_id=auth.uid()
    and id=(auth.jwt()->>'session_id')::uuid and (not_after is null or not_after>now()))
  then raise exception 'samma:not_a_device' using errcode='42501'; end if;
exception when invalid_text_representation then
  raise exception 'samma:not_a_device' using errcode='42501';
end $$;

-- NULL means absent. A present row with missing/invalid size is never stored
-- or forgotten. A concurrent Storage delete can already hold the object lock
-- while probing RLS, so don't wait on it while holding the library lock.
create function samma.attachment_object(p_hash text) returns text
language plpgsql security definer set search_path = '' as $$
declare path text := samma.caller_library()::text || '/' || p_hash; bytes text;
begin
  select coalesce(metadata->>'size','') into bytes from storage.objects
    where bucket_id='samma-attachments' and name=path for key share nowait;
  return bytes;
exception when lock_not_available then return '';
end $$;

-- Moves can be installed on either side of this migration.
create function samma.attachment_importing(p_library_id uuid) returns boolean
language plpgsql stable security definer set search_path = '' as $$
declare importing boolean;
begin
  if to_regclass('samma.moves') is null then return false; end if;
  execute 'select exists(select from samma.moves where library_id=$1
    and role=''target'' and state=''importing'')' into importing using p_library_id;
  return importing;
end $$;

create function samma.attachment_writable(p_library_id uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists(select from samma.libraries where library_id=p_library_id
    and (state='active' or (state='frozen' and samma.attachment_importing(p_library_id))))
$$;

-- All writes serialize with push, erase and moves. The budget is charged per
-- RPC, never per row inspected by a Storage policy or per TUS chunk.
create function samma.attachment_write(p_epoch int,p_op text,
  out library_id uuid,out device_id uuid,out failure jsonb)
returns record language plpgsql security definer set search_path = '' as $$
declare lib samma.libraries;
begin
  select * into library_id,device_id from samma.attachment_caller();
  select * into strict lib from samma.libraries l where l.library_id=attachment_write.library_id for update;
  if p_epoch is distinct from lib.epoch then
    failure := jsonb_build_object('status','stale_epoch','epoch',lib.epoch);
  elsif p_op='purge_moved' and lib.state<>'moved' then
    failure := '{"status":"not_moved"}';
  elsif p_op='gc' and (lib.state<>'active' or samma.attachment_importing(lib.library_id)) then
    failure := '{"status":"ok","deletable":[]}';
  elsif (p_op='upload' and not samma.attachment_writable(lib.library_id))
    or (p_op='forget' and (lib.state='frozen' or samma.attachment_importing(lib.library_id))) then
    failure := jsonb_build_object('status','moved_or_frozen','state',lib.state,'moved_to',lib.moved_to);
  elsif (select mode='cloud' from samma.instance) then
    -- 0008 installs cloud_write_allowed only on Cloud.
    if not samma.cloud_write_allowed() then failure := '{"status":"rate_limited"}'; end if;
  end if;
end $$;

create function public.samma_attachment_reserve(p_epoch int,p_hash text,p_size bigint,p_mime text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare me record; a samma.attachments;
begin
  select * into me from samma.attachment_write(p_epoch,'upload');
  if me.failure is not null then return me.failure; end if;
  if p_hash is null or p_hash !~ '^[0-9a-f]{64}$' or p_size is null or p_size not between 1 and 52428800
    or p_mime is null or p_mime not in ('image/png','image/jpeg','image/gif','image/webp')
  then return '{"status":"invalid_request"}'; end if;
  select * into a from samma.attachments where library_id=me.library_id and hash=p_hash;
  if found then
    if a.size<>p_size or a.mime<>p_mime then return '{"status":"invalid_request"}'; end if;
    -- A collector may have stopped between Storage deletion and forget.
    if a.state='stored' and samma.attachment_object(p_hash) is null then
      update samma.attachments set state='reserved',reserved_by=me.device_id,reserved_at=now(),
        stored_at=null,unreferenced_since=null where library_id=me.library_id and hash=p_hash;
    else
      return jsonb_build_object('status','ok','state',a.state);
    end if;
  else
    if exists(select from samma.instance where mode='cloud' and attachment_byte_limit <
      p_size+(select coalesce(sum(size),0) from samma.attachments where library_id=me.library_id))
    then return '{"status":"library_full"}'; end if;
    insert into samma.attachments(library_id,hash,size,mime,reserved_by)
      values(me.library_id,p_hash,p_size,p_mime,me.device_id);
  end if;
  return '{"status":"ok","state":"reserved"}';
end $$;

create function public.samma_attachment_stored(p_epoch int,p_hash text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare me record; a samma.attachments;
begin
  select * into me from samma.attachment_write(p_epoch,'upload');
  if me.failure is not null then return me.failure; end if;
  select * into a from samma.attachments where library_id=me.library_id and hash=p_hash;
  if not found or samma.attachment_object(p_hash) is distinct from a.size::text
    then return '{"status":"not_found"}'; end if;
  if a.state='reserved' then
    update samma.attachments set state='stored',stored_at=now(),unreferenced_since=null
      where library_id=me.library_id and hash=p_hash;
  end if;
  return '{"status":"ok","state":"stored"}';
end $$;

create function public.samma_attachment_inventory(p_epoch int,p_after_hash text default null,p_limit int default 1000)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare me record; current_epoch int;
begin
  select * into me from samma.attachment_caller();
  select epoch into current_epoch from samma.libraries where library_id=me.library_id;
  if p_epoch is distinct from current_epoch then
    return jsonb_build_object('status','stale_epoch','epoch',current_epoch);
  end if;
  if p_after_hash !~ '^[0-9a-f]{64}$' or p_limit is null or p_limit<1
    then return '{"status":"invalid_request"}'; end if;
  return (with candidates as materialized (
    select hash,size,mime,state from samma.attachments where library_id=me.library_id
      and (p_after_hash is null or hash>p_after_hash) order by hash limit p_limit::bigint+1
  ), page as (select * from candidates order by hash limit p_limit)
  select jsonb_build_object('status','ok','items',coalesce(jsonb_agg(page order by hash),'[]'),
    'next_after_hash',case when (select count(*) from candidates)>p_limit then max(hash) end) from page);
end $$;

-- Push already catches SM001 inside the per-item savepoint. Check the resulting
-- fields (including clears), and reset the clock immediately even if the item is
-- deleted again before the next GC scan. Move imports copy manifests verbatim
-- while frozen, then verify the payloads before activating the destination.
create function samma.check_attachment_item() returns trigger
language plpgsql security definer set search_path = '' as $$
declare a samma.attachments;
begin
  if samma.attachment_importing(new.library_id)
    and exists(select from samma.libraries where library_id=new.library_id and state='frozen')
    then return new; end if;
  perform from samma.attachment_caller();
  if new.deleted_at is not null then return new; end if;
  select * into a from samma.attachments where library_id=new.library_id
    and hash=new.fields->>'hash' and state='stored';
  if not found or jsonb_typeof(new.fields->'hash') is distinct from 'string'
    or samma.attachment_object(a.hash) is distinct from a.size::text then
    raise exception using errcode='SM001',message='attachment_missing';
  end if;
  if a.unreferenced_since is not null then
    update samma.attachments set unreferenced_since=null where library_id=a.library_id and hash=a.hash;
  end if;
  return new;
end $$;
create trigger check_attachment_item before insert or update on samma.items
  for each row when (new.entity='attachment')
  execute function samma.check_attachment_item();

create function samma.attachment_referenced(a samma.attachments) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists(select from samma.items where library_id=a.library_id and entity='attachment'
    and deleted_at is null and length(fields->>'hash')=64 and fields->>'hash'=a.hash)
$$;

create function samma.attachment_deletable(a samma.attachments,p_grace_seconds int) returns boolean
language sql stable security definer set search_path = '' as $$
  select case when l.state='moved' then a.purge_moved
    when l.state='active' and not samma.attachment_importing(a.library_id) then
      ((a.state='reserved' and a.reserved_at < now()-interval '168 hours')
        or a.unreferenced_since < now()-make_interval(secs=>greatest(604800,p_grace_seconds)))
      and not samma.attachment_referenced(a)
    else false end from samma.libraries l where l.library_id=a.library_id
$$;

create function public.samma_attachment_gc(p_epoch int,p_grace_seconds int default 604800)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare me record;
begin
  select * into me from samma.attachment_write(p_epoch,'gc');
  if me.failure is not null then return me.failure; end if;
  update samma.attachments a set unreferenced_since=case when a.unreferenced_since is null then now() end
    where a.library_id=me.library_id and (a.unreferenced_since is null) <> samma.attachment_referenced(a);
  return (select jsonb_build_object('status','ok','deletable',coalesce(jsonb_agg(hash order by hash),'[]'))
    from samma.attachments a where library_id=me.library_id and samma.attachment_deletable(a,p_grace_seconds));
end $$;

create function public.samma_attachment_purge_moved(p_epoch int)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare me record;
begin
  select * into me from samma.attachment_write(p_epoch,'purge_moved');
  if me.failure is not null then return me.failure; end if;
  update samma.attachments set purge_moved=true where library_id=me.library_id and not purge_moved;
  return (select jsonb_build_object('status','ok','deletable',coalesce(jsonb_agg(hash order by hash),'[]'))
    from samma.attachments where library_id=me.library_id);
end $$;

create function public.samma_attachment_forget(p_epoch int,p_hash text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare me record; a samma.attachments;
begin
  select * into me from samma.attachment_write(p_epoch,'forget');
  if me.failure is not null then return me.failure; end if;
  select * into a from samma.attachments where library_id=me.library_id and hash=p_hash;
  if p_hash is null or p_hash !~ '^[0-9a-f]{64}$'
    or (a.hash is not null and samma.attachment_deletable(a,604800) is not true)
    or samma.attachment_object(p_hash) is not null then return '{"status":"invalid_request"}'; end if;
  delete from samma.attachments where library_id=me.library_id and hash=p_hash;
  return '{"status":"ok"}';
end $$;

-- The policy definer delegates mutations to the fenced API role. Recheck live
-- references after acquiring the same lock as push, never trust a stale GC list.
create function samma.attachment_mutation_allowed(p_library_id uuid,p_hash text,p_op text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare a samma.attachments;
begin
  perform from samma.libraries where library_id=p_library_id for update;
  if not found then return false; end if;
  select * into a from samma.attachments where library_id=p_library_id and hash=p_hash;
  if not found then return false; end if;
  if p_op='delete' then return samma.attachment_deletable(a,604800) is true; end if;
  -- The Storage permission probe may precede any bytes. When it supplies
  -- metadata.size, reject a body that exceeds or differs from its reservation.
  return p_op in ('insert','insert:'||a.size) and a.state='reserved'
    and samma.attachment_writable(p_library_id);
end $$;

create function samma.attachment_access(p_name text,p_op text) returns boolean
language plpgsql security definer set search_path = '' as $$
declare lib uuid; digest text;
begin
  select library_id into lib from samma.attachment_caller();
  digest := split_part(p_name,'/',2);
  if p_name is null or p_op is null or digest !~ '^[0-9a-f]{64}$' or p_name<>lib::text||'/'||digest
    then return false; end if;
  if p_op='select' then return true; end if;
  return samma.attachment_mutation_allowed(lib,digest,p_op);
exception when others then return false;
end $$;

grant create on schema public to samma_api;
grant create on schema samma to samma_api,samma_admin;
-- The installer and self-test must agree on every public signature.
create function samma.attachment_rpcs() returns text[]
language sql immutable security invoker set search_path = '' as $$
  select array['samma_attachment_reserve(int,text,bigint,text)',
    'samma_attachment_stored(int,text)','samma_attachment_inventory(int,text,int)',
    'samma_attachment_gc(int,int)','samma_attachment_forget(int,text)','samma_attachment_purge_moved(int)']
$$;
revoke all on function samma.attachment_rpcs() from public,anon,authenticated,service_role;

do $roles$
declare sig text;
begin
  foreach sig in array samma.attachment_rpcs() loop
    execute 'alter function public.'||sig||' owner to samma_api';
    execute 'revoke all on function public.'||sig||' from public,anon,authenticated,service_role';
    execute 'grant execute on function public.'||sig||' to authenticated';
  end loop;
  foreach sig in array array['attachment_write(int,text)','attachment_writable(uuid)',
    'attachment_deletable(samma.attachments,int)','attachment_referenced(samma.attachments)',
    'check_attachment_item()','attachment_mutation_allowed(uuid,text,text)'] loop
    execute 'alter function samma.'||sig||' owner to samma_api';
    execute 'revoke all on function samma.'||sig||' from public,anon,authenticated,service_role';
  end loop;
end $roles$;
alter function samma.attachment_access(text,text) owner to samma_admin;
revoke create on schema public from samma_api;
revoke create on schema samma from samma_api,samma_admin;
revoke all on function samma.attachment_caller(),samma.attachment_object(text),
  samma.attachment_importing(uuid),samma.attachment_access(text,text) from public,anon,authenticated,service_role;
grant execute on function samma.attachment_caller() to samma_api,samma_admin;
grant execute on function samma.attachment_object(text),samma.attachment_importing(uuid) to samma_api;
grant execute on function samma.attachment_mutation_allowed(uuid,text,text) to samma_admin;
-- Stored policy expressions resolve the function by OID. Clients still lack
-- USAGE on samma and cannot call this (or any private helper) by name.
grant execute on function samma.attachment_access(text,text) to authenticated;

create policy samma_attachment_read on storage.objects for select to authenticated
  using (bucket_id='samma-attachments' and samma.attachment_access(name,'select'));
create policy samma_attachment_insert on storage.objects for insert to authenticated
  with check (bucket_id='samma-attachments' and samma.attachment_access(name,
    'insert'||coalesce(':'||(metadata->>'size'),'')));
create policy samma_attachment_delete on storage.objects for delete to authenticated
  using (bucket_id='samma-attachments' and samma.attachment_access(name,'delete'));

-- Device removal must not try to delete a shared image. Older Storage schemas
-- have an FK to auth.users. Revoke the session even when the anonymous account
-- has to remain until its objects have been collected.
create or replace function samma.revoke_device_session() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  delete from auth.sessions where user_id=new.auth_user_id and id=new.auth_session_id;
  delete from auth.users where id=new.auth_user_id and is_anonymous and not exists (
    select from storage.objects where owner=new.auth_user_id or owner_id=new.auth_user_id::text);
  return new;
end $$;

-- Retire the row-level installer from 0010 (0012 pointed it at
-- verify_move_schema(); verify_sync_schema() includes those checks). 0008 and 0009 still install Cloud functions
-- in row triggers. Finalize once per statement, after *all* row triggers,
-- including on a later mode assignment or a schema-only upgrade.
drop trigger install_policy_self_test on samma.instance;
drop function samma.install_policy_self_test();

create function samma.verify_sync_schema() returns boolean
language sql stable security invoker set search_path = '' as $$
  with expected as (
    select unnest(samma.attachment_rpcs() || samma.move_rpcs() || array[
      'samma_hello(int,jsonb,bigint,text)','samma_push(int,uuid,int,bigint,text,jsonb)',
      'samma_pull(int,bigint,int,int)','samma_inventory(int,uuid,int)',
      'samma_get_blob(int,text,int,int)','samma_put_blob_chunks(int,text,bigint,int,jsonb)',
      'samma_create_invite()','samma_devices()','samma_redeem_invite(text,text)','samma_remove_device(uuid)',
      'samma_set_policy(int,bigint,jsonb)'
    ] || case when mode='cloud' then array['samma_cloud_load()','samma_cloud_enroll(jsonb)',
      'samma_erase_library(boolean)'] else array[]::text[] end) as sig from samma.instance
  ), helpers(sig,owner_name,definer,api_access) as (
    -- 0012's move helpers, as verify_move_schema() checks them.
    values
      ('samma_hello(int,jsonb,bigint,text)','samma_api',true,true),
      ('samma_set_policy(int,bigint,jsonb)','samma_api',true,true),
      ('push_batch(int,uuid,int,bigint,text,jsonb)','samma_api',true,true),
      ('device_redirect(jsonb)','samma_api',true,true),
      ('store_chunks(text,bigint,int,jsonb)','samma_api',true,true),
      ('move_digest(uuid,bigint)','samma_api',true,true),
      ('move_source(int,uuid)','samma_api',true,true),
      ('move_target(uuid,boolean)','samma_api',true,true),
      ('move_clear(uuid)','samma_api',true,true),
      ('move_rekey(uuid)','samma_admin',true,true),
      ('move_lock()',null,true,true),
      ('erase_moves()',null,true,false),
      ('move_rpcs()',null,false,false)
    union all
    select * from (values
      ('samma_push(int,uuid,int,bigint,text,jsonb)','samma_api',true,true),
      ('samma_put_blob_chunks(int,text,bigint,int,jsonb)','samma_api',true,true),
      ('cloud_write_allowed()',null,true,true)
    ) cloud_helpers where (select mode='cloud' from samma.instance)
  ), actual as (
    select * from pg_proc where pronamespace='public'::regnamespace and starts_with(proname,'samma_')
  ), tables as (
    select * from pg_class where relnamespace='samma'::regnamespace and relkind in ('r','p')
  )
  select
    (select count(*)=12 and array['instance','libraries','devices','writer_receipts','items','changes','blobs',
      'blob_chunks','schema_migrations','invites','moves','attachments'] <@ array_agg(relname::text)
      and bool_and(relrowsecurity and relforcerowsecurity) from tables)
    and not exists(select from tables c cross join pg_roles r
      where r.rolname in ('anon','authenticated','service_role') and
        (has_schema_privilege(r.oid,'samma','USAGE')
         or has_table_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         or has_any_column_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE,REFERENCES')))
    and not exists(select from expected where to_regprocedure('public.'||sig) is null)
    and (select count(*)=(select count(*) from expected)
      and bool_and(prosecdef and coalesce(proconfig @> array['search_path=""'],false)
        and pg_get_userbyid(proowner)=case when proname in ('samma_create_invite','samma_devices',
          'samma_redeem_invite','samma_remove_device') then 'samma_admin'
          when proname in ('samma_cloud_load','samma_cloud_enroll','samma_erase_library')
          then (select pg_get_userbyid(relowner) from pg_class where oid='samma.instance'::regclass) else 'samma_api' end
        and has_function_privilege('authenticated',oid,'EXECUTE')=(proname<>'samma_cloud_load')
        and not has_function_privilege('anon',oid,'EXECUTE')
        and has_function_privilege('service_role',oid,'EXECUTE')=(proname='samma_cloud_load'))
      from actual)
    and has_function_privilege('supabase_auth_admin','samma.before_user_created(jsonb)','EXECUTE')
    and not exists(select from helpers h left join pg_proc p on p.oid=to_regprocedure('samma.'||h.sig)
      where p.oid is null or pg_get_userbyid(p.proowner)<>coalesce(h.owner_name,
          (select pg_get_userbyid(relowner) from pg_class where oid='samma.instance'::regclass))
        or p.prosecdef<>h.definer or not coalesce(p.proconfig @> array['search_path=""'],false)
        or has_function_privilege('samma_api',p.oid,'EXECUTE')<>h.api_access)
    and not exists(select from pg_proc p cross join pg_roles r
      where p.pronamespace='samma'::regnamespace and r.rolname in ('anon','authenticated','service_role')
        and has_function_privilege(r.oid,p.oid,'EXECUTE')
        and not (r.rolname='authenticated' and p.oid in (
          to_regprocedure('samma.active_library()'),to_regprocedure('samma.attachment_access(text,text)'))))
    and exists(select from pg_attribute where attrelid='samma.items'::regclass
      and attname='withdrawn' and attnotnull and not attisdropped)
    and exists(select from pg_attribute where attrelid='samma.libraries'::regclass
      and attname='policy_rev' and attnotnull and not attisdropped)
    and not exists(select from unnest(array['item_snapshot(samma.items)','broadcast_change()',
      'revoke_device_session()','check_attachment_item()','active_library()','attachment_access(text,text)']) sig
      left join pg_proc p on p.oid=to_regprocedure('samma.'||sig)
      where p.oid is null or not p.prosecdef or not coalesce(p.proconfig @> array['search_path=""'],false)
        or p.proowner<>case when p.proname in ('active_library','attachment_access') then 'samma_admin'::regrole
          when p.proname='check_attachment_item' then 'samma_api'::regrole
          else (select relowner from pg_class where oid='samma.instance'::regclass) end)
    and (to_regclass('realtime.messages') is null or (
      has_function_privilege('authenticated','samma.active_library()','EXECUTE')
      and exists(select from pg_class where oid=to_regclass('realtime.messages') and relrowsecurity)
      and exists(select from pg_policies where schemaname='realtime' and tablename='messages'
        and policyname='samma_receive' and cmd='SELECT' and roles=array['authenticated']::name[]
        and permissive='PERMISSIVE' and qual=$receive$((extension = 'broadcast'::text) AND (topic = ( SELECT realtime.topic() AS topic)) AND (topic = ('samma:lib:'::text || ( SELECT samma.active_library() AS active_library))))$receive$)))
    and has_function_privilege('authenticated','samma.attachment_access(text,text)','EXECUTE')
    and exists(select from storage.buckets b where id='samma-attachments' and name=id and public is false
      and file_size_limit=52428800 and allowed_mime_types=array['image/png','image/jpeg','image/gif','image/webp']
      and coalesce(to_jsonb(b)->>'versioning_status','DISABLED')='DISABLED')
    and (select relrowsecurity from pg_class where oid='storage.objects'::regclass)
    and (select relrowsecurity from pg_class where oid='storage.buckets'::regclass)
    and not exists(select from pg_policy where polrelid='storage.buckets'::regclass)
    and (select count(*)=3 and bool_and(permissive='PERMISSIVE' and roles=array['authenticated']::name[]
      and case policyname
        when 'samma_attachment_read' then cmd='SELECT' and with_check is null and qual is not distinct from
          $read$((bucket_id = 'samma-attachments'::text) AND samma.attachment_access(name, 'select'::text))$read$
        when 'samma_attachment_insert' then cmd='INSERT' and qual is null and with_check is not distinct from
          $insert$((bucket_id = 'samma-attachments'::text) AND samma.attachment_access(name, ('insert'::text || COALESCE((':'::text || (metadata ->> 'size'::text)), ''::text))))$insert$
        when 'samma_attachment_delete' then cmd='DELETE' and with_check is null and qual is not distinct from
          $delete$((bucket_id = 'samma-attachments'::text) AND samma.attachment_access(name, 'delete'::text))$delete$
        else false end)
      from pg_policies where schemaname='storage' and tablename='objects')
$$;
revoke all on function samma.verify_sync_schema() from public,anon,authenticated,service_role;

create function samma.upgrade_storage_rpcs() returns trigger
language plpgsql security invoker set search_path = '' as $install$
begin
  if (select mode='cloud' from samma.instance) then
    create or replace function public.samma_erase_library(p_confirm boolean) returns jsonb
    language plpgsql security definer set search_path = '' as $$
    declare uid uuid := auth.uid(); lib samma.libraries; tbl name;
      sid uuid := (current_setting('request.jwt.claims',true)::jsonb->>'session_id')::uuid;
    begin
      if not coalesce(auth.jwt()->'amr' @> '[{"method":"otp"}]',false)
        or auth.jwt()->'amr' @> '[{"method":"password"}]' then raise exception 'samma:email_required'; end if;
      if p_confirm is not true then raise exception 'samma:confirmation_required'; end if;
      select * into lib from samma.libraries where owner_user_id=uid for update;
      if not found or not exists(select from auth.sessions where id=sid and user_id=uid)
        or not exists(select from samma.devices where library_id=lib.library_id and auth_session_id=sid
          and auth_user_id=uid and removed_at is null) then raise exception 'samma:not_owner'; end if;
      if lib.state<>'erased' then
        update samma.libraries set epoch=epoch+1,state='erased',erased_at=clock_timestamp(),policy='{}',policy_rev=0,moved_to=null,
          last_seq=0,chain_head='' where library_id=lib.library_id returning * into lib;
        -- Include future library data. Delete chunks before their parent blobs.
        -- The erased marker and owner devices are needed for a retry.
        for tbl in
          select c.relname from pg_catalog.pg_class c
          join pg_catalog.pg_attribute a on a.attrelid=c.oid
          where c.relnamespace='samma'::regnamespace and c.relkind in ('r','p')
            and not c.relispartition and c.relname not in ('libraries','devices')
            and a.attname='library_id' and not a.attisdropped
          order by c.relname='blobs',c.relname
        loop
          execute format('delete from samma.%I where library_id=$1',tbl) using lib.library_id;
        end loop;
        update samma.devices set removed_at=now() where library_id=lib.library_id
          and auth_user_id<>uid and removed_at is null;
        delete from samma.devices where library_id=lib.library_id and auth_user_id<>uid;
        update samma.devices set name=null,model=null,app_version=null where library_id=lib.library_id;
      end if;
      return jsonb_build_object('status','erased','epoch',lib.epoch,'owner_id',uid,'library_id',lib.library_id);
    end $$;
    revoke all on function public.samma_erase_library(boolean) from public,anon,authenticated,service_role;
    grant execute on function public.samma_erase_library(boolean) to authenticated;
  end if;

  create or replace function samma.samma_self_test() returns boolean
    language sql stable security invoker set search_path = '' as 'select samma.verify_sync_schema()';
  revoke all on function samma.samma_self_test() from public,anon,authenticated,service_role;
  return null;
end $install$;
revoke all on function samma.upgrade_storage_rpcs() from public,anon,authenticated,service_role;
create trigger upgrade_storage_rpcs after update of mode,schema_version on samma.instance
  for each statement execute function samma.upgrade_storage_rpcs();

-- The locked runner records this migration immediately after executing its body.
update samma.instance set schema_version=greatest(schema_version,(select max(version)+1 from samma.schema_migrations));
do $$ begin
  if samma.samma_self_test() is not true then raise exception 'samma:verification_failed'; end if;
end $$;
notify pgrst,'reload schema';

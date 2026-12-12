alter table samma.libraries add column erased_at timestamptz;
-- Older erased markers lack an exact timestamp. Require a sign-in after this upgrade.
update samma.libraries set erased_at=clock_timestamp() where state='erased';

create or replace function samma.revoke_device_session() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  delete from auth.sessions where user_id=new.auth_user_id and id=new.auth_session_id;
  delete from auth.users where id=new.auth_user_id and is_anonymous;
  return new;
end $$;

-- PostgreSQL runs same-event triggers in name order, after install_cloud_rpcs.
create function samma.upgrade_cloud_rpcs() returns trigger
language plpgsql security invoker set search_path = '' set timezone='UTC' as $upgrade$
begin
  execute $ddl$
create or replace function public.samma_cloud_enroll(p_device jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid(); sid uuid := (current_setting('request.jwt.claims',true)::jsonb->>'session_id')::uuid;
  lib samma.libraries; dev uuid;
begin
  if not coalesce(auth.jwt()->'amr' @> '[{"method":"otp"}]',false)
    or auth.jwt()->'amr' @> '[{"method":"password"}]' then raise exception 'samma:email_required'; end if;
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
  if lib.erased_at is not null and not exists(select from auth.sessions
    where id=sid and user_id=uid and created_at>lib.erased_at) then raise exception 'samma:library_erased'; end if;
  if lib.state='erased' then
    update samma.libraries set owner_user_id=null where library_id=lib.library_id;
    insert into samma.libraries(owner_user_id,erased_at) values(uid,lib.erased_at) returning * into lib;
  end if;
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

create or replace function public.samma_erase_library(p_confirm boolean) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid(); lib samma.libraries;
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
    update samma.libraries set epoch=epoch+1,state='erased',erased_at=clock_timestamp(),policy='{}',moved_to=null,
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

create or replace function samma.caller(out library_id uuid, out device_id uuid)
returns record language plpgsql stable security definer set search_path = '' as $$
begin
  select d.library_id, d.device_id into strict library_id, device_id
  from samma.devices d join samma.libraries l using (library_id)
  where not coalesce(current_setting('request.jwt.claims',true)::jsonb->'amr' @> '[{"method":"password"}]',false)
    and d.auth_user_id = (current_setting('request.jwt.claims', true)::jsonb->>'sub')::uuid
    and d.removed_at is null and l.state <> 'erased'
    and (d.auth_session_id is null or d.auth_session_id =
      (current_setting('request.jwt.claims', true)::jsonb->>'session_id')::uuid);
exception when no_data_found or too_many_rows or invalid_text_representation then
  raise exception 'samma:not_a_device' using errcode = '42501';
end $$;

drop trigger if exists cloud_bytes on samma.changes;
drop trigger if exists cloud_bytes on samma.writer_receipts;
create or replace function samma.cloud_account_bytes() returns trigger
language plpgsql security definer set search_path = '' set timezone='UTC' as $$
declare delta bigint := 0; lib uuid; total bigint;
begin
  if tg_op <> 'DELETE' then
    lib := new.library_id;
    if tg_table_name='blob_chunks' then delta := 128+octet_length(new.bytes);
    elsif tg_table_name<>'items' or to_jsonb(new)->>'deleted_at' is null then
      delta := octet_length(to_jsonb(new)::text)+64;
    end if;
  end if;
  if tg_op <> 'INSERT' then
    lib := old.library_id;
    if tg_table_name='blob_chunks' then delta := delta-128-octet_length(old.bytes);
    elsif tg_table_name<>'items' or to_jsonb(old)->>'deleted_at' is null then
      delta := delta-octet_length(to_jsonb(old)::text)-64;
    end if;
  end if;
  update samma.libraries set used_bytes=used_bytes+delta where library_id=lib returning used_bytes into total;
  if delta>0 and total>(select library_byte_limit from samma.instance) then
    raise exception using errcode='SM007',message='samma:library_full';
  end if;
  return null;
end $$;

update samma.libraries l set used_bytes=
  coalesce((select sum(octet_length(to_jsonb(i)::text)+64) from samma.items i
    where i.library_id=l.library_id and i.deleted_at is null),0)
  +coalesce((select sum(octet_length(to_jsonb(b)::text)+64) from samma.blobs b
    where b.library_id=l.library_id),0)
  +coalesce((select sum(128+octet_length(c.bytes)) from samma.blob_chunks c
    where c.library_id=l.library_id),0);
$ddl$;
  return new;
end $upgrade$;
revoke all on function samma.upgrade_cloud_rpcs() from public,anon,authenticated,service_role;
create trigger upgrade_cloud_rpcs after update of mode on samma.instance
  for each row when (new.mode='cloud') execute function samma.upgrade_cloud_rpcs();
update samma.instance set mode=mode where mode='cloud';
update samma.instance set schema_version=9 where schema_version<9;

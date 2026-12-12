create table samma.invites (
  code_hash bytea primary key,
  library_id uuid not null references samma.libraries,
  expires_at timestamptz not null default now() + interval '10 minutes',
  redeemed_by uuid references samma.devices
);
alter table samma.invites enable row level security;
alter table samma.invites force row level security;
create policy installer on samma.invites to current_user using (true) with check (true);
create policy manage_invites on samma.invites to samma_admin using (true) with check (true);
create policy hook_lookup on samma.invites for select to supabase_auth_admin using (true);
revoke all on samma.invites from public, anon, authenticated, service_role;
grant select, insert, update(redeemed_by) on samma.invites to samma_admin;
grant usage on schema samma to supabase_auth_admin;
grant select(code_hash,expires_at,redeemed_by) on samma.invites to supabase_auth_admin;

create function samma.before_user_created(event jsonb) returns jsonb
language sql stable security invoker set search_path = '' as $$
  select case when exists (
    select 1 from samma.invites where redeemed_by is null and expires_at > now()
      and code_hash = sha256(convert_to(event#>>'{user,user_metadata,samma_invite}', 'UTF8'))
  ) then '{}'::jsonb else '{"error":{"http_code":403,"message":"samma:invite_required"}}'::jsonb end
$$;
revoke all on function samma.before_user_created(jsonb) from public,anon,authenticated,service_role;
grant execute on function samma.before_user_created(jsonb) to supabase_auth_admin;

create function public.samma_create_invite() returns text
language plpgsql security definer set search_path = '' as $$
declare lib uuid := samma.caller_library(); code text;
begin
  perform pg_advisory_xact_lock(hashtextextended(lib::text, 1));
  if (select count(*) from samma.invites where library_id=lib and expires_at>now()
      and redeemed_by is null)>=5 then raise exception 'samma:invite_limit'; end if;
  code := left(encode(sha256(convert_to(gen_random_uuid()::text || gen_random_uuid()::text,'UTF8')),'hex'),32);
  insert into samma.invites(code_hash,library_id) values(sha256(convert_to(code,'UTF8')),lib);
  return code;
end $$;

create function public.samma_redeem_invite(p_code text,p_name text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare claims jsonb := current_setting('request.jwt.claims',true)::jsonb;
  uid uuid := (claims->>'sub')::uuid; sid uuid := (claims->>'session_id')::uuid;
  invite samma.invites%rowtype; device uuid;
begin
  if uid is null or sid is null or claims->>'is_anonymous' is distinct from 'true'
    then raise exception 'samma:invalid_invite'; end if;
  perform pg_advisory_xact_lock(hashtextextended(uid::text, 2));
  select * into invite from samma.invites where code_hash=sha256(convert_to(p_code,'UTF8')) for update;
  select device_id into device from samma.devices where auth_user_id=uid and auth_session_id=sid
    and library_id=invite.library_id and removed_at is null and device_id=invite.redeemed_by;
  if device is null then
    if invite.library_id is null or invite.expires_at<=now() or invite.redeemed_by is not null or
      exists(select 1 from samma.devices where auth_user_id=uid) then raise exception 'samma:invalid_invite'; end if;
    insert into samma.devices(library_id,auth_user_id,auth_session_id,name)
      values(invite.library_id,uid,sid,left(p_name,200)) returning device_id into device;
    update samma.invites set redeemed_by=device where code_hash=invite.code_hash;
  end if;
  return (select jsonb_build_object('instance_id',instance_id,'device_id',device,
    'library_id',l.library_id,'epoch',l.epoch) from samma.instance,samma.libraries l where l.library_id=invite.library_id);
end $$;

create function public.samma_devices() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare lib uuid := samma.caller_library();
begin
  return (select coalesce(jsonb_agg(jsonb_build_object('device_id',device_id,'name',name,
    'last_seen_at',last_seen_at) order by enrolled_at),'[]') from samma.devices
    where library_id=lib and removed_at is null);
end $$;
create function public.samma_remove_device(p_device_id uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare lib uuid := samma.caller_library();
begin
  update samma.devices set removed_at=now() where device_id=p_device_id and library_id=lib and removed_at is null;
  return '{"status":"ok"}';
end $$;
grant select on samma.instance to samma_admin;
create policy admin_read_instance on samma.instance for select to samma_admin using (true);
grant update(removed_at) on samma.devices to samma_admin;
create policy admin_remove on samma.devices for update to samma_admin using(true) with check(true);
grant create on schema public to samma_admin;
do $grants$
declare signature text;
begin
  foreach signature in array array['samma_create_invite()', 'samma_devices()',
    'samma_remove_device(uuid)','samma_redeem_invite(text,text)'] loop
    execute 'alter function public.' || signature || ' owner to samma_admin';
    execute 'revoke all on function public.' || signature || ' from public,anon,authenticated,service_role';
    execute 'grant execute on function public.' || signature || ' to authenticated';
  end loop;
end $grants$;
revoke create on schema public from samma_admin;
notify pgrst,'reload schema';

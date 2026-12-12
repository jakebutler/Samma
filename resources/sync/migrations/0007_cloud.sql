alter table samma.instance
  add column library_byte_limit bigint not null default 16777216 check (library_byte_limit > 0),
  add column library_writes_per_minute int not null default 120 check (library_writes_per_minute > 0),
  add column library_device_limit int not null default 16 check (library_device_limit > 0);
alter table samma.libraries
  add column owner_user_id uuid unique,
  add column used_bytes bigint not null default 0,
  add column write_minute timestamptz,
  add column write_count int not null default 0;

grant select(mode,enrollment_open) on samma.instance to supabase_auth_admin;
create policy hook_instance on samma.instance for select to supabase_auth_admin using (true);
create or replace function samma.before_user_created(event jsonb) returns jsonb
language plpgsql stable security invoker set search_path = '' as $$
declare u jsonb := event->'user'; cfg record;
begin
  select mode,enrollment_open into strict cfg from samma.instance;
  if cfg.mode='cloud' then
    if u->>'is_anonymous'='false' and nullif(u->>'email','') is not null
      and u#>>'{app_metadata,provider}'='email' then
      if cfg.enrollment_open then return '{}'; end if;
      return '{"error":{"http_code":403,"message":"samma:enrollment_closed"}}';
    end if;
    if u->>'is_anonymous' is distinct from 'true' then
      return '{"error":{"http_code":403,"message":"samma:email_required"}}';
    end if;
  end if;
  if exists(select from samma.invites where redeemed_by is null and expires_at>now()
    and code_hash=sha256(convert_to(u#>>'{user_metadata,samma_invite}','UTF8'))) then return '{}'; end if;
  return '{"error":{"http_code":403,"message":"samma:invite_required"}}';
end $$;

create function samma.revoke_device_session() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  delete from auth.sessions where user_id=new.auth_user_id and id=new.auth_session_id;
  if (select mode='own' from samma.instance) then
    delete from auth.users where id=new.auth_user_id and is_anonymous;
  end if;
  return new;
end $$;
revoke all on function samma.revoke_device_session() from public,anon,authenticated,service_role;
create trigger revoke_device_session after update of removed_at on samma.devices for each row
  when (old.removed_at is null and new.removed_at is not null) execute function samma.revoke_device_session();
update samma.instance set schema_version=7 where schema_version<7;

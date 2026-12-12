-- Test database only. Simulate Supabase's direct default grants on public RPCs.
do $$
declare r text;
begin
  foreach r in array array['anon','authenticated','service_role','supabase_auth_admin'] loop
    if not exists(select from pg_catalog.pg_roles where rolname = r) then
      execute format('create role %I nologin',r);
    end if;
  end loop;
end $$;
create schema auth;
create table auth.users(id uuid primary key, raw_user_meta_data jsonb);
create table auth.sessions(id uuid primary key,user_id uuid references auth.users);
create function auth.uid() returns uuid language sql stable set search_path = '' as $$
  select (nullif(current_setting('request.jwt.claims',true),'')::jsonb->>'sub')::uuid
$$;
revoke create on schema public from public;
grant usage on schema public to anon,authenticated,service_role;
alter default privileges in schema public grant execute on functions to anon,authenticated,service_role;
alter table auth.users add column email text, add column email_confirmed_at timestamptz,
  add column is_anonymous boolean not null default true;
alter table auth.sessions add column created_at timestamptz not null default clock_timestamp();
create function auth.jwt() returns jsonb language sql stable set search_path = '' as $$
  select nullif(current_setting('request.jwt.claims',true),'')::jsonb
$$;

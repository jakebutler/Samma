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

-- Realtime tests use a real RLS check, including for an attempted client send.
create schema realtime;
create table realtime.messages (
  topic text, event text, payload jsonb, private bool, extension text,
  inserted_at timestamptz default clock_timestamp()
);
alter table realtime.messages enable row level security;
grant usage on schema realtime to authenticated;
grant select,insert on realtime.messages to authenticated;
create function realtime.topic() returns text language sql stable set search_path = '' as $$
  select current_setting('realtime.topic',true)
$$;
create function realtime.send(payload jsonb,event text,topic text,private boolean) returns void
language sql set search_path = '' as $$
  insert into realtime.messages(topic,event,payload,private,extension)
    values($3,$2,$1,$4,'broadcast')
$$;

alter table auth.sessions add column not_after timestamptz;

-- The installer can inspect metadata. Requests run under the JWT role, with
-- actual row policies on objects. Model older projects' owner FK as well.
create schema storage;
create table storage.buckets (
  id text primary key, name text unique not null, public boolean default false,
  file_size_limit bigint, allowed_mime_types text[], versioning_status text default 'DISABLED'
);
create table storage.objects (
  id uuid primary key default gen_random_uuid(),
  bucket_id text references storage.buckets, name text, owner uuid references auth.users,
  owner_id text, metadata jsonb, unique(bucket_id,name)
);
alter table storage.buckets enable row level security;
alter table storage.objects enable row level security;
grant usage on schema storage to anon,authenticated,service_role;
grant select,insert,update,delete on storage.objects,storage.buckets to anon,authenticated,service_role;
create function storage.foldername(name text) returns text[] language sql immutable set search_path = '' as $$
  select parts[1:cardinality(parts)-1] from string_to_array(name,'/') as parts
$$;

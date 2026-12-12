begin;
create schema if not exists corvo_oauth;
revoke all on schema corvo_oauth from public, anon, authenticated;
create table if not exists corvo_oauth.pending_states (
  state text primary key, created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '10 minutes'
);
create table if not exists corvo_oauth.rate_limits (
  bucket text primary key, minute bigint not null, hits int not null
);
revoke all on all tables in schema corvo_oauth from public, anon, authenticated;
-- Only the service-role RPC can operate on the private tables through PostgREST.
create or replace function public.corvo_oauth_store(action text, value text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  m bigint := floor(extract(epoch from now()) / 60);
  count_now int;
  k text;
begin
  if action = 'limit' then
    foreach k in array array['global', value] loop
      exit when k is null;
      insert into corvo_oauth.rate_limits as r values(k,m,1)
      on conflict(bucket) do update set minute=m, hits=case when r.minute=m then least(r.hits+1,301) else 1 end
      returning hits into count_now;
      if count_now > (case when k='global' then 300 else 30 end) then return false; end if;
    end loop;
    delete from corvo_oauth.rate_limits where minute < m-1;
    delete from corvo_oauth.pending_states where expires_at <= now();
  elsif action = 'start' then
    insert into corvo_oauth.pending_states(state) values(value);
  elsif action = 'consume' then
    delete from corvo_oauth.pending_states where state=value and expires_at > now();
    return found;
  else return false;
  end if;
  return true;
end $$;
revoke all on function public.corvo_oauth_store(text,text) from public, anon, authenticated;
grant execute on function public.corvo_oauth_store(text,text) to service_role;
commit;

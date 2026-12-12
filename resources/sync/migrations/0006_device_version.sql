create or replace function public.samma_devices() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare lib uuid := samma.caller_library();
begin
  return (select coalesce(jsonb_agg(jsonb_build_object('device_id',device_id,'name',name,
    'app_version',app_version,'last_seen_at',last_seen_at) order by enrolled_at),'[]') from samma.devices
    where library_id=lib and removed_at is null);
end $$;
update samma.instance set schema_version = 6 where schema_version < 6;

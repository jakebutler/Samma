do $roles$
declare r text;
begin
  foreach r in array array['samma_api', 'samma_admin'] loop
    if not exists (select from pg_catalog.pg_roles where rolname = r) then
      execute format('create role %I nologin', r);
    end if;
    if exists (select from pg_catalog.pg_roles where rolname = r and
      (rolcanlogin or rolsuper or rolcreaterole or rolbypassrls)) then
      raise exception 'Unsafe properties on existing role %', r;
    end if;
    execute format('grant %I to %I', r, current_user);
  end loop;
end $roles$;

create schema samma;
revoke all on schema samma from public, anon, authenticated, service_role;
grant usage on schema samma to samma_api, samma_admin;

create table samma.instance (
  instance_id uuid primary key default gen_random_uuid(),
  schema_version int not null, mode text not null check (mode in ('own','cloud')),
  min_writer_version int not null default 1, enrollment_open boolean not null default true,
  created_at timestamptz not null default now()
);
create unique index one_instance on samma.instance ((true));
insert into samma.instance(schema_version, mode) values (1, 'own');

create table samma.libraries (
  library_id uuid primary key default gen_random_uuid(), epoch int not null default 1,
  state text not null default 'active' check (state in ('active','frozen','moved','erased')),
  moved_to jsonb, policy jsonb not null default '{}', last_seq bigint not null default 0,
  chain_head text not null default '', created_at timestamptz not null default now()
);
create table samma.devices (
  device_id uuid primary key default gen_random_uuid(), library_id uuid not null references samma.libraries,
  auth_user_id uuid not null, auth_session_id uuid, name text, model text,
  app_version text, writer_version int, enrolled_at timestamptz not null default now(),
  last_seen_at timestamptz, removed_at timestamptz
);
create index devices_user on samma.devices(auth_user_id) where removed_at is null;
create table samma.writer_receipts (
  library_id uuid not null references samma.libraries, writer_id uuid not null,
  last_batch_no bigint not null, request_hash text not null, outcome jsonb not null,
  at timestamptz not null default now(), primary key(library_id,writer_id)
);
create table samma.items (
  library_id uuid not null references samma.libraries, id uuid not null, entity text not null,
  seq bigint not null, lifecycle_rev bigint not null, deleted_at timestamptz,
  fields jsonb not null default '{}', field_revs jsonb not null default '{}', origin jsonb,
  created_at timestamptz not null default now(), primary key(library_id,id)
);
create unique index item_seq on samma.items(library_id,seq);
create index live_folder_names on samma.items using hash(lower(fields->>'name'))
  where entity = 'folder' and deleted_at is null;
create table samma.changes (
  library_id uuid not null references samma.libraries, seq bigint not null, item_id uuid not null,
  chain text not null, primary key(library_id,seq)
);
create table samma.blobs (
  library_id uuid not null references samma.libraries, hash text not null, size bigint not null,
  chunk_count int not null, complete boolean not null default false,
  created_at timestamptz not null default now(), primary key(library_id,hash)
);
create table samma.blob_chunks (
  library_id uuid not null, hash text not null, n int not null, bytes bytea not null,
  primary key(library_id,hash,n), foreign key(library_id,hash) references samma.blobs
);
create table samma.schema_migrations (
  version int primary key, name text not null, checksum text not null,
  applied_at timestamptz not null default now(), applied_by text not null
);

create function samma.caller(out library_id uuid, out device_id uuid)
returns record language plpgsql stable security definer set search_path = '' as $$
begin
  select d.library_id, d.device_id into strict library_id, device_id
  from samma.devices d join samma.libraries l using (library_id)
  where d.auth_user_id = (current_setting('request.jwt.claims', true)::jsonb->>'sub')::uuid
    and d.removed_at is null and l.state <> 'erased'
    and (d.auth_session_id is null or d.auth_session_id =
      (current_setting('request.jwt.claims', true)::jsonb->>'session_id')::uuid);
exception when no_data_found or too_many_rows or invalid_text_representation then
  raise exception 'samma:not_a_device' using errcode = '42501';
end $$;
create function samma.caller_library() returns uuid
language sql stable security definer set search_path = '' as $$
  select library_id from samma.caller()
$$;
create function samma.dev_enrol(p_library_id uuid, p_auth_user_id uuid, p_auth_session_id uuid, p_name text)
returns uuid language sql security definer set search_path = '' as $$
  insert into samma.devices(library_id,auth_user_id,auth_session_id,name)
  values ($1,$2,$3,$4) returning device_id
$$;
grant create on schema samma to samma_admin;
alter function samma.caller() owner to samma_admin;
alter function samma.caller_library() owner to samma_admin;
alter function samma.dev_enrol(uuid,uuid,uuid,text) owner to samma_admin;
revoke create on schema samma from samma_admin;

do $policies$
declare t text;
begin
  foreach t in array array['instance','libraries','devices','writer_receipts','items','changes',
                            'blobs','blob_chunks','schema_migrations'] loop
    execute format('alter table samma.%I enable row level security', t);
    execute format('alter table samma.%I force row level security', t);
    -- FORCE also applies to a non-superuser installing owner (including ledger writes).
    execute format('create policy installer on samma.%I to %I using (true) with check (true)', t,current_user);
    if t not in ('schema_migrations','instance') then
      execute format('create policy library_scope on samma.%I to samma_api
        using (library_id = (select samma.caller_library()))', t);
    end if;
  end loop;
end $policies$;
create policy read_instance on samma.instance for select to samma_api using (true);
create policy admin_libraries on samma.libraries for select to samma_admin using (true);
create policy admin_devices on samma.devices for select to samma_admin using (true);
create policy admin_enrol on samma.devices for insert to samma_admin with check (true);

revoke all on all tables in schema samma from public, anon, authenticated, service_role;
revoke all on all sequences in schema samma from public, anon, authenticated, service_role;
grant select on samma.libraries, samma.devices to samma_admin;
grant insert(library_id,auth_user_id,auth_session_id,name) on samma.devices to samma_admin;
grant select on samma.instance, samma.libraries, samma.writer_receipts, samma.items,
  samma.changes, samma.blobs, samma.blob_chunks to samma_api;
grant select(library_id,device_id,name,model,app_version,writer_version), update(name,model,app_version,writer_version,last_seen_at)
  on samma.devices to samma_api;
grant update(last_seq,chain_head) on samma.libraries to samma_api;
grant insert on samma.changes, samma.items, samma.writer_receipts, samma.blobs, samma.blob_chunks to samma_api;
grant update(seq,lifecycle_rev,deleted_at,fields,field_revs,origin) on samma.items to samma_api;
grant update(last_batch_no,request_hash,outcome,at) on samma.writer_receipts to samma_api;
grant update(complete) on samma.blobs to samma_api;
grant delete on samma.blob_chunks to samma_api;

-- Pure projections shared by push, pull and inventory.
create function samma.content_hash(i samma.items) returns text
language sql stable security definer set search_path = '' as $$
  select encode(sha256(convert_to(jsonb_build_object('entity',i.entity,
    'deleted',i.deleted_at is not null,'fields',i.fields)::text,'UTF8')), 'hex')
$$;
create function samma.item_snapshot(i samma.items) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('entity',i.entity,'seq',i.seq,'lifecycle_rev',i.lifecycle_rev,
    'deleted',i.deleted_at is not null,'fields',i.fields,'field_revs',i.field_revs,'origin',i.origin)
$$;

create function public.samma_hello(p_epoch int, p_device jsonb, p_cursor bigint default null, p_chain text default null)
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

create function public.samma_push(p_epoch int, p_writer_id uuid, p_writer_version int,
  p_batch_no bigint, p_request_hash text, p_items jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  me record;
  lib samma.libraries;
  receipt samma.writer_receipts;
  item jsonb;
  stored samma.items;
  item_id uuid;
  entity_name text;
  op text;
  additions jsonb;
  removals text[];
  touched text[];
  expected jsonb;
  merged jsonb;
  revisions jsonb;
  prior_seq bigint;
  new_seq bigint;
  parent uuid;
  base_name text;
  final_name text;
  suffix int;
  has_children boolean;
  is_conflict boolean;
  result jsonb;
  results jsonb := '[]';
begin
  select * into me from samma.caller();
  -- Serialize the receipt decision too: a racing retry must see the first commit.
  select * into strict lib from samma.libraries where library_id = me.library_id for update;
  if p_epoch is distinct from lib.epoch then return jsonb_build_object('status','stale_epoch','epoch',lib.epoch); end if;
  if lib.state in ('frozen','moved') then
    return jsonb_build_object('status','moved_or_frozen','state',lib.state,'moved_to',lib.moved_to);
  end if;
  if p_writer_version < (select min_writer_version from samma.instance) then return '{"status":"writer_too_old"}'; end if;
  if jsonb_typeof(p_items) is distinct from 'array' then return '{"status":"invalid_request"}'; end if;
  if jsonb_array_length(p_items) > 200 or pg_column_size(p_items) > 2097152 or exists(
    select from jsonb_array_elements(p_items) e,
    lateral jsonb_each(case when jsonb_typeof(e->'set') = 'object' then e->'set' else '{}' end) f
    where octet_length(f.value::text) > 65536
  ) then return '{"status":"too_large"}'; end if;
  if p_request_hash is null or p_request_hash !~ '^[0-9a-f]{64}$' or
     p_writer_version is null or p_writer_id is null or p_batch_no is null then return '{"status":"invalid_request"}'; end if;
  select * into receipt from samma.writer_receipts where library_id = lib.library_id and writer_id = p_writer_id;
  if p_batch_no = receipt.last_batch_no then
    if p_request_hash = receipt.request_hash then return receipt.outcome; end if;
    return '{"status":"batch_hash_mismatch"}';
  elsif p_batch_no < receipt.last_batch_no then
    return jsonb_build_object('status','batch_too_old','last_batch_no',receipt.last_batch_no);
  elsif p_batch_no <> coalesce(receipt.last_batch_no,0) + 1 then
    return jsonb_build_object('status','batch_out_of_order','expected_batch_no',coalesce(receipt.last_batch_no,0)+1);
  end if;

  for item in select value from jsonb_array_elements(p_items) loop
    <<apply_item>>
    begin
      op := item->>'op';
      entity_name := item->>'entity';
      item_id := (item->>'id')::uuid;
      expected := coalesce(item->'expected','{}');
      additions := coalesce(item->'set','{}');
      if item_id is null or jsonb_typeof(item->'entity') is distinct from 'string' or entity_name = ''
        or op is null or op not in ('create','patch','delete')
        or jsonb_typeof(additions) <> 'object' or jsonb_typeof(expected) <> 'object'
        or jsonb_typeof(expected->'fields') <> 'object' or jsonb_typeof(item->'clear') <> 'array'
        or item_id::text <> item->>'id'
        or exists(select from jsonb_array_elements(item->'clear') e where jsonb_typeof(e) <> 'string')
        or (op = 'create' and (expected->>'lifecycle_rev')::bigint is distinct from 0)
      then raise exception using errcode='SM001', message='invalid_request'; end if;
      removals := array(select jsonb_array_elements_text(item->'clear'));
      if additions ?| removals then raise exception using errcode='SM001', message='invalid_request'; end if;
      touched := case op when 'delete' then array[]::text[]
        when 'create' then array(select jsonb_object_keys(additions))
        else array(select jsonb_object_keys(additions) union select unnest(removals)) end;
      if exists (select from jsonb_each(additions) f where jsonb_typeof(f.value) = 'object'
        and f.value ? '$blob' and not exists(select from samma.blobs b where b.library_id = lib.library_id
          and b.hash = f.value->>'$blob' and b.complete and to_jsonb(b.size) = f.value->'size'))
      then raise exception using errcode='SM001', message='blob_missing'; end if;

      select * into stored from samma.items i where i.library_id = lib.library_id and i.id = item_id;
      prior_seq := coalesce(stored.seq,0);
      if stored.entity <> entity_name then raise exception using errcode='SM001', message='entity_mismatch'; end if;
      if stored.id is null and op <> 'create' then raise exception using errcode='SM001', message='not_found'; end if;
      merged := (coalesce(stored.fields,'{}') || additions) - removals;
      is_conflict := case op
        when 'create' then stored.id is not null and (stored.deleted_at is not null or stored.fields <> additions)
        when 'delete' then stored.deleted_at is null and stored.seq is distinct from (expected->>'seq')::bigint
        when 'patch' then stored.deleted_at is not null or stored.lifecycle_rev is distinct from (expected->>'lifecycle_rev')::bigint
          or exists(select from unnest(touched) k where coalesce((stored.field_revs->>k)::bigint,0)
            <> coalesce((expected->'fields'->>k)::bigint,0))
      end;
      if is_conflict then
        result := jsonb_build_object('outcome','conflict','server',samma.item_snapshot(stored));
        exit apply_item;
      end if;
      result := '{}';
      if entity_name = 'folder' and ((op = 'create' and stored.id is null)
        or (op = 'patch' and merged <> stored.fields) or (op = 'delete' and stored.deleted_at is null)) then
        select exists(select from samma.items i where i.library_id = lib.library_id and i.entity = 'folder'
          and i.deleted_at is null and i.fields->>'parent_id' = item_id::text) into has_children;
        if op = 'delete' then
          if has_children then raise exception using errcode='SM001', message='folder_graph'; end if;
        else
          if jsonb_typeof(merged->'name') is distinct from 'string' or merged->>'name' = '' or
            jsonb_typeof(merged->'parent_id') <> 'string' or jsonb_typeof(merged->'sort_order') <> 'number'
            or jsonb_typeof(merged->'default_key') <> 'string'
          then raise exception using errcode='SM001', message='folder_graph'; end if;
          begin
            parent := (merged->>'parent_id')::uuid;
          exception when invalid_text_representation then raise exception using errcode='SM001', message='folder_graph';
          end;
          if parent is not null and (parent = item_id or has_children or parent::text <> merged->>'parent_id'
            or not exists(select from samma.items i where i.library_id = lib.library_id and i.id = parent
              and i.entity = 'folder' and i.deleted_at is null and not (i.fields ? 'parent_id')))
          then raise exception using errcode='SM001', message='folder_graph'; end if;
          base_name := merged->>'name';
          final_name := base_name;
          suffix := 1;
          while exists(select from samma.items i where i.library_id = lib.library_id and i.id <> item_id
            and i.entity = 'folder' and i.deleted_at is null and lower(i.fields->>'name') = lower(final_name)) loop
            suffix := suffix + 1;
            final_name := base_name || ' (' || suffix || ')';
          end loop;
          if final_name <> base_name then
            merged := jsonb_set(merged,'{name}',to_jsonb(final_name));
            result := jsonb_build_object('fields',jsonb_build_object('name',final_name));
          end if;
        end if;
      end if;

      if (op = 'delete' and stored.deleted_at is not null) or (op = 'create' and stored.id is not null)
        or (op = 'patch' and merged = stored.fields) then
        select coalesce(jsonb_object_agg(k,coalesce(stored.field_revs->k,'0')), '{}') into revisions from unnest(touched) k;
        result := result || jsonb_build_object('outcome','equivalent','seq',stored.seq,
          'lifecycle_rev',stored.lifecycle_rev,'field_revs',revisions);
        exit apply_item;
      end if;

      new_seq := lib.last_seq + 1;
      select coalesce(jsonb_object_agg(k,new_seq),'{}') into revisions from unnest(touched) k;
      if op = 'create' then
        insert into samma.items(library_id,id,entity,seq,lifecycle_rev,fields,field_revs,origin)
        values (lib.library_id,item_id,entity_name,new_seq,new_seq,merged,revisions,item->'origin') returning * into stored;
      elsif op = 'patch' then
        update samma.items set seq = new_seq, fields = merged, field_revs = stored.field_revs || revisions,
          origin = item->'origin' where library_id = lib.library_id and id = item_id returning * into stored;
      else
        revisions := '{}';
        update samma.items set seq = new_seq, lifecycle_rev = new_seq, deleted_at = now(),
          fields = '{}', field_revs = '{}', origin = item->'origin'
          where library_id = lib.library_id and id = item_id returning * into stored;
      end if;
      insert into samma.changes(library_id,seq,item_id,chain)
      values(lib.library_id,new_seq,item_id,encode(sha256(convert_to(lib.chain_head || ':' || new_seq || ':' ||
        item_id || ':' || samma.content_hash(stored),'UTF8')),'hex')) returning chain into lib.chain_head;
      update samma.libraries set last_seq = new_seq,chain_head = lib.chain_head where library_id = lib.library_id;
      lib.last_seq := new_seq;
      result := result || jsonb_build_object('outcome','applied','seq',new_seq,'prior_seq',prior_seq,
        'lifecycle_rev',stored.lifecycle_rev,'field_revs',revisions);
    exception
      when sqlstate 'SM001' then result := jsonb_build_object('outcome','rejected','code',sqlerrm);
      when data_exception then result := '{"outcome":"rejected","code":"invalid_request"}';
    end apply_item;
    results := results || jsonb_build_array(result || jsonb_build_object('id',item->'id'));
  end loop;
  result := jsonb_build_object('status','ok','batch_no',p_batch_no,'results',results,'last_seq',lib.last_seq);
  insert into samma.writer_receipts(library_id,writer_id,last_batch_no,request_hash,outcome)
  values(lib.library_id,p_writer_id,p_batch_no,p_request_hash,result)
  on conflict(library_id,writer_id) do update set last_batch_no = excluded.last_batch_no,
    request_hash = excluded.request_hash, outcome = excluded.outcome, at = now();
  return result;
end $$;

create function public.samma_pull(p_epoch int,p_cursor bigint,p_max_items int default 500,p_max_bytes int default 4000000)
returns jsonb language sql stable security definer set search_path = '' as $$
  with me as materialized (select * from samma.caller()),
  head as materialized (select l.* from me join samma.libraries l using(library_id)),
  candidates as (
    select i as item,i.seq,pg_column_size(i.fields) as bytes from head join samma.items i using(library_id)
    where p_epoch = head.epoch and i.seq > p_cursor order by i.seq limit greatest(1,p_max_items)
  ), sized as (
    select *,row_number() over w as n,sum(bytes) over w as total from candidates
    window w as (order by seq rows unbounded preceding)
  ), page as (
    select coalesce(jsonb_agg(jsonb_build_object('id',(item).id) || samma.item_snapshot(item) order by seq),'[]') items,
      coalesce(max(seq),p_cursor) as cursor from sized where n = 1 or total <= p_max_bytes
  )
  select case when p_epoch is distinct from h.epoch then jsonb_build_object('status','stale_epoch','epoch',h.epoch)
    when p_cursor is null or p_cursor < 0 or p_max_items is null or p_max_bytes is null then '{"status":"invalid_request"}'
    else jsonb_build_object('status','ok','epoch',h.epoch,'last_seq',h.last_seq,'items',p.items,
      'next_cursor',p.cursor,'next_chain',case when p.cursor = 0 then '' else
        (select chain from samma.changes where library_id=h.library_id and seq=p.cursor) end,
      'more',exists(select from samma.items where library_id=h.library_id and seq > p.cursor)) end
  from head h cross join page p
$$;

create function public.samma_inventory(p_epoch int,p_after_id uuid default null,p_limit int default 1000)
returns jsonb language sql stable security definer set search_path = '' as $$
  with me as materialized (select * from samma.caller()),
  head as materialized (select l.* from me join samma.libraries l using(library_id)),
  candidates as materialized (
    select i.* from head join samma.items i using(library_id)
    where p_epoch = head.epoch and (p_after_id is null or i.id > p_after_id)
    order by i.id limit greatest(0,p_limit)::bigint + 1
  ), page as (
    select i::samma.items as item, id from candidates i order by id limit greatest(0,p_limit)
  )
  select case when p_epoch is distinct from h.epoch then jsonb_build_object('status','stale_epoch','epoch',h.epoch)
    when p_limit is null or p_limit < 1 then '{"status":"invalid_request"}'
    else jsonb_build_object('status','ok','last_seq',h.last_seq,'items',
      (select coalesce(jsonb_agg(jsonb_build_object('id',id,'entity',(item).entity,'seq',(item).seq,
        'lifecycle_rev',(item).lifecycle_rev,'deleted',(item).deleted_at is not null,
        'content_hash',samma.content_hash(item)) order by id),'[]') from page),
      'next_after_id',case when (select count(*) from candidates) > p_limit then
        (select id from page order by id desc limit 1) end) end from head h
$$;

create function public.samma_put_blob_chunks(p_epoch int,p_hash text,p_size bigint,p_chunk_count int,p_chunks jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  me record;
  lib samma.libraries;
  blob samma.blobs;
  chunk jsonb;
  idx int;
  payload bytea;
  missing jsonb;
  digest text;
begin
  select * into me from samma.caller();
  select * into strict lib from samma.libraries where library_id = me.library_id for update;
  if p_epoch is distinct from lib.epoch then return jsonb_build_object('status','stale_epoch','epoch',lib.epoch); end if;
  if lib.state in ('frozen','moved') then
    return jsonb_build_object('status','moved_or_frozen','state',lib.state,'moved_to',lib.moved_to);
  end if;
  if p_size > 52428800 then return '{"status":"too_large"}'; end if;
  if p_hash is null or p_hash !~ '^[0-9a-f]{64}$' or p_size is null or p_size < 0 or p_chunk_count is null
    or (p_chunk_count <> (p_size + 1048575) / 1048576 and not (p_size = 0 and p_chunk_count = 1))
    or jsonb_typeof(p_chunks) is distinct from 'array' then return '{"status":"invalid_request"}'; end if;

  insert into samma.blobs(library_id,hash,size,chunk_count) values(lib.library_id,p_hash,p_size,p_chunk_count)
    on conflict do nothing;
  select * into strict blob from samma.blobs where library_id=lib.library_id and hash=p_hash;
  if blob.size <> p_size or blob.chunk_count <> p_chunk_count then return '{"status":"invalid_request"}'; end if;
  for chunk in select value from jsonb_array_elements(p_chunks) loop
    idx := (chunk->>'n')::int;
    payload := decode(chunk->>'data','base64');
    if idx is null or idx < 0 or idx >= p_chunk_count or payload is null or
      octet_length(payload) <> least(1048576,p_size-idx::bigint*1048576) then
      raise exception using errcode='SM002', message='invalid chunk';
    end if;
    insert into samma.blob_chunks(library_id,hash,n,bytes) values(lib.library_id,p_hash,idx,payload)
      on conflict do nothing;
  end loop;
  select coalesce(jsonb_agg(n order by n),'[]') into missing from generate_series(0,p_chunk_count-1) s(n)
    where not exists(select from samma.blob_chunks c where c.library_id=lib.library_id and c.hash=p_hash and c.n=s.n);
  if missing = '[]' and not blob.complete then
    select encode(sha256(coalesce(string_agg(bytes,''::bytea order by n),''::bytea)),'hex') into digest
      from samma.blob_chunks where library_id=lib.library_id and hash=p_hash;
    if digest <> p_hash then
      delete from samma.blob_chunks where library_id=lib.library_id and hash=p_hash;
      delete from samma.blobs where library_id=lib.library_id and hash=p_hash;
      return '{"status":"invalid_request","code":"hash_mismatch"}';
    end if;
    update samma.blobs set complete=true where library_id=lib.library_id and hash=p_hash;
  end if;
  return jsonb_build_object('status','ok','complete',missing='[]','missing',missing);
exception when data_exception or sqlstate 'SM002' then return '{"status":"invalid_request"}';
end $$;

create function public.samma_get_blob(p_epoch int,p_hash text,p_from_chunk int default 0,p_max_chunks int default 4)
returns jsonb language sql stable security definer set search_path = '' as $$
  with me as materialized (select * from samma.caller())
  select case when p_epoch is distinct from l.epoch then jsonb_build_object('status','stale_epoch','epoch',l.epoch)
    when p_from_chunk is null or p_from_chunk < 0 or p_max_chunks is null or p_max_chunks < 0 then '{"status":"invalid_request"}'
    when b.hash is null then '{"status":"not_found"}'
    else jsonb_build_object('status','ok','size',b.size,'chunk_count',b.chunk_count,'chunks',
      (select coalesce(jsonb_agg(jsonb_build_object('n',c.n,'data',replace(encode(c.bytes,'base64'),chr(10),''))
        order by c.n),'[]') from (select n,bytes from samma.blob_chunks where library_id=l.library_id
        and hash=p_hash and n >= p_from_chunk order by n limit p_max_chunks) c)) end
  from me join samma.libraries l using(library_id)
  left join samma.blobs b on b.library_id=l.library_id and b.hash=p_hash and b.complete
$$;

grant delete on samma.blobs to samma_api;
revoke all on all functions in schema samma from public, anon, authenticated, service_role;
grant execute on function samma.caller(), samma.caller_library(), samma.content_hash(samma.items),
  samma.item_snapshot(samma.items) to samma_api;
grant execute on function samma.dev_enrol(uuid,uuid,uuid,text) to current_user;

-- Supabase may grant default EXECUTE directly to API roles as well as PUBLIC.
grant create on schema public to samma_api;
do $grants$
declare signature text;
begin
  foreach signature in array array['samma_hello(integer,jsonb,bigint,text)',
    'samma_push(integer,uuid,integer,bigint,text,jsonb)','samma_pull(integer,bigint,integer,integer)',
    'samma_inventory(integer,uuid,integer)','samma_put_blob_chunks(integer,text,bigint,integer,jsonb)',
    'samma_get_blob(integer,text,integer,integer)'] loop
    execute 'alter function public.' || signature || ' owner to samma_api';
    execute 'revoke all on function public.' || signature || ' from public,anon,authenticated,service_role';
    execute 'grant execute on function public.' || signature || ' to authenticated';
  end loop;
end $grants$;
revoke create on schema public from samma_api;

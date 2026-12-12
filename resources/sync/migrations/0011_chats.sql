-- A privacy tombstone is permanent, even when the create has not arrived yet.
alter table samma.items add column withdrawn boolean not null default false;
grant update(withdrawn) on samma.items to samma_api;

-- 0009 charges Cloud for the JSON size of live rows. ALTER TABLE adds the
-- same key to each existing row without firing the incremental byte trigger.
update samma.libraries l set used_bytes = used_bytes + octet_length(', "withdrawn": false') *
  (select count(*) from samma.items i where i.library_id = l.library_id and i.deleted_at is null)
where (select mode from samma.instance) = 'cloud';

create index conversation_forks on samma.items(library_id,(fields->>'fork_parent_id'))
  where entity = 'conversation';
create index conversation_messages on samma.items(library_id,(fields->>'conversation_id'))
  where entity = 'message';

-- Pull uses item_snapshot in its single SELECT. Keep the protocol content
-- hash (entity, deleted, fields) identical to the clients' chain calculation.
create or replace function samma.item_snapshot(i samma.items) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('entity',i.entity,'seq',i.seq,'lifecycle_rev',i.lifecycle_rev,
    'deleted',i.deleted_at is not null,'fields',i.fields,'field_revs',i.field_revs,'origin',i.origin)
    || case when i.withdrawn then '{"withdrawn":true}'::jsonb else '{}' end
$$;

create or replace function public.samma_inventory(p_epoch int,p_after_id uuid default null,p_limit int default 1000)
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
        'content_hash',samma.content_hash(item))
        || case when (item).withdrawn then '{"withdrawn":true}'::jsonb else '{}' end order by id),'[]') from page),
      'next_after_id',case when (select count(*) from candidates) > p_limit then
        (select id from page order by id desc limit 1) end) end from head h
$$;

-- 0008 moves the shared implementation into samma on Cloud activation.
-- Replace it in place, preserving its ACL, owner and the public Cloud guard.
do $migration$
declare push_schema text := case when
  to_regprocedure('samma.samma_push(integer,uuid,integer,bigint,text,jsonb)') is null
  then 'public' else 'samma' end;
begin
  execute 'create or replace function ' || push_schema || $push$.samma_push(p_epoch int, p_writer_id uuid, p_writer_version int,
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
  chat record;
  link_key text;
  link_id text;
  target record;
  root_seq bigint;
  withdrawn_ids uuid[];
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
      if op = 'withdraw' and entity_name is distinct from 'conversation' then
        raise exception using errcode='SM001', message='invalid_op';
      end if;
      item_id := (item->>'id')::uuid;
      expected := coalesce(item->'expected','{}');
      additions := coalesce(item->'set','{}');
      if item_id is null or jsonb_typeof(item->'entity') is distinct from 'string' or entity_name = ''
        or op is null or op not in ('create','patch','delete','withdraw')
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
      select * into stored from samma.items i where i.library_id = lib.library_id and i.id = item_id;
      prior_seq := coalesce(stored.seq,0);
      if stored.withdrawn and op <> 'withdraw' then
        raise exception using errcode='SM001', message='conversation_withdrawn';
      end if;
      if exists (select from jsonb_each(additions) f where jsonb_typeof(f.value) = 'object'
        and f.value ? '$blob' and not exists(select from samma.blobs b where b.library_id = lib.library_id
          and b.hash = f.value->>'$blob' and b.complete and to_jsonb(b.size) = f.value->'size'))
      then raise exception using errcode='SM001', message='blob_missing'; end if;

      if stored.entity <> entity_name then raise exception using errcode='SM001', message='entity_mismatch'; end if;
      if op = 'withdraw' then
        if stored.withdrawn then
          result := jsonb_build_object('outcome','equivalent','seq',stored.seq,
            'lifecycle_rev',stored.lifecycle_rev,'field_revs','{}'::jsonb,'withdrawn',array[item_id]);
          exit apply_item;
        end if;

        -- Read the whole subtree from one snapshot before clearing its links.
        -- Seed the root even when absent. Its seq goes in the operation receipt.
        withdrawn_ids := '{}';
        root_seq := lib.last_seq + 1;
        for target in
          with recursive conversations(id) as (
            select item_id
            union
            select i.id from conversations c join samma.items i on i.fields->>'fork_parent_id' = c.id::text
            where i.library_id = lib.library_id and i.entity = 'conversation'
          ), targets as (
            select id,'conversation' as entity from conversations
            union all
            select i.id,i.entity from conversations c join samma.items i on i.fields->>'conversation_id' = c.id::text
            where i.library_id = lib.library_id and i.entity = 'message'
          )
          select * from targets order by id <> item_id,id
        loop
          new_seq := lib.last_seq + 1;
          insert into samma.items(library_id,id,entity,seq,lifecycle_rev,deleted_at,withdrawn,origin)
            values(lib.library_id,target.id,target.entity,new_seq,new_seq,now(),true,item->'origin')
          on conflict(library_id,id) do update set seq=new_seq,lifecycle_rev=new_seq,deleted_at=now(),
            withdrawn=true,fields='{}',field_revs='{}',origin=excluded.origin returning * into stored;
          insert into samma.changes(library_id,seq,item_id,chain)
          values(lib.library_id,new_seq,target.id,encode(sha256(convert_to(lib.chain_head || ':' || new_seq || ':' ||
            target.id || ':' || samma.content_hash(stored),'UTF8')),'hex')) returning chain into lib.chain_head;
          lib.last_seq := new_seq;
          withdrawn_ids := array_append(withdrawn_ids,target.id);
        end loop;
        update samma.libraries set last_seq=lib.last_seq,chain_head=lib.chain_head where library_id=lib.library_id;
        result := jsonb_build_object('outcome','applied','seq',root_seq,'prior_seq',prior_seq,
          'lifecycle_rev',root_seq,'field_revs','{}'::jsonb,'withdrawn',withdrawn_ids);
        exit apply_item;
      end if;
      if stored.id is null and op <> 'create' then raise exception using errcode='SM001', message='not_found'; end if;
      merged := (coalesce(stored.fields,'{}') || additions) - removals;
      if entity_name in ('conversation','message') and
        (op = 'create' or (op = 'patch' and stored.deleted_at is null)) then
        link_key := case entity_name when 'message' then 'conversation_id' else 'fork_parent_id' end;
        if op = 'patch' and merged->link_key is distinct from stored.fields->link_key then
          raise exception using errcode='SM001', message='conversation_immutable';
        end if;
        link_id := (case when op = 'create' then additions else merged end)->>link_key;
        if entity_name = 'message' or (op = 'create' and link_id is not null) then
          begin
            parent := link_id::uuid;
          exception when invalid_text_representation then
            raise exception using errcode='SM001', message='conversation_missing';
          end;
          select i.withdrawn,i.deleted_at into chat from samma.items i
            where i.library_id = lib.library_id and i.id = parent and i.entity = 'conversation';
          if chat.withdrawn then raise exception using errcode='SM001', message='conversation_withdrawn'; end if;
          if not found or chat.deleted_at is not null or parent::text <> link_id then
            raise exception using errcode='SM001', message='conversation_missing';
          end if;
        end if;
      end if;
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
          -- Conforming writers use uuidv5(library, 'folder:default:' || key).
          -- Never turn a second identity for one built-in into a suffixed folder.
          if merged ? 'default_key' and exists(select from samma.items i
            where i.library_id=lib.library_id and i.entity='folder' and i.id<>item_id
              and i.deleted_at is null and i.fields->>'default_key'=merged->>'default_key')
          then raise exception using errcode='SM001', message='default_key_mismatch'; end if;
          base_name := merged->>'name';
          final_name := base_name;
          suffix := 1;
          while exists(select from samma.items i where i.library_id = lib.library_id and i.id <> item_id
            and i.entity = 'folder' and i.deleted_at is null and lower(i.fields->>'name') = lower(final_name)) loop
            suffix := suffix + 1;
            final_name := base_name || ' (' || suffix || ')';
          end loop;
          if final_name <> base_name then
            if not ('name' = any(touched)) then touched := array_append(touched,'name'); end if;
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
$push$;
end $migration$;

-- 0010 installs its self-test only when schema_version is 10. Keep that true
-- for later versions, or activating Cloud after this restores 0008's check.
drop trigger install_policy_self_test on samma.instance;
create trigger install_policy_self_test after update of mode,schema_version on samma.instance
  for each row when (new.schema_version>=10) execute function samma.install_policy_self_test();

update samma.instance set schema_version = 11 where schema_version < 11;

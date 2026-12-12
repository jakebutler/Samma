create or replace function public.samma_push(p_epoch int, p_writer_id uuid, p_writer_version int,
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

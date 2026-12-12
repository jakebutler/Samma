-- One lock order for pushes, moves and erase. A move belongs to the caller's
-- library on this instance. Its UUID alone never conveys any authority.
create table samma.moves (
  library_id uuid not null references samma.libraries on update cascade,
  move_id uuid not null,
  role text not null check (role in ('source','target')),
  state text not null,
  cutoff_seq bigint, source_epoch int, target jsonb,
  digest text, invites jsonb not null default '{}',
  started_at timestamptz not null default now(), finished_at timestamptz,
  primary key (library_id,move_id,role),
  check ((role='source' and state in ('frozen','moved','aborted'))
      or (role='target' and state in ('importing','activated','cancelled')))
);
create unique index one_open_move on samma.moves(library_id) where state in ('frozen','importing');
alter table samma.moves enable row level security;
alter table samma.moves force row level security;
create policy installer on samma.moves to current_user using (true) with check (true);
create policy library_scope on samma.moves to samma_api
  using (library_id=(select samma.caller_library()));
revoke all on samma.moves from public,anon,authenticated,service_role;
grant select,insert,update on samma.moves to samma_api;
grant update(state,epoch,moved_to) on samma.libraries to samma_api;
grant delete on samma.items,samma.changes,samma.writer_receipts to samma_api;

-- Only memberships, invites and the move ledger can accompany an empty
-- library through a re-key. Content FKs still prevent any nonempty re-key.
alter table samma.devices drop constraint devices_library_id_fkey,
  add foreign key (library_id) references samma.libraries on update cascade;
alter table samma.invites drop constraint invites_library_id_fkey,
  add foreign key (library_id) references samma.libraries on update cascade,
  add column move_id uuid, add column source_device_id uuid,
  add unique (library_id,move_id,source_device_id);
create policy library_scope on samma.invites to samma_api
  using (library_id=(select samma.caller_library()));
grant select,insert,delete on samma.invites to samma_api;

create or replace function public.samma_create_invite() returns text
language plpgsql security definer set search_path = '' as $$
declare lib uuid := samma.caller_library(); code text;
begin
  perform pg_advisory_xact_lock(hashtextextended(lib::text, 1));
  if (select count(*) from samma.invites where library_id=lib and move_id is null and expires_at>now()
      and redeemed_by is null)>=5 then raise exception 'samma:invite_limit'; end if;
  code := left(encode(sha256(convert_to(gen_random_uuid()::text || gen_random_uuid()::text,'UTF8')),'hex'),32);
  insert into samma.invites(code_hash,library_id) values(sha256(convert_to(code,'UTF8')),lib);
  return code;
end $$;

-- Like erase, only this small installer-owned check needs auth.sessions.
-- The other move operations use samma_api and the ordinary RLS policies.
create function samma.move_lock() returns samma.libraries
language plpgsql security definer set search_path = '' as $$
declare me record; lib samma.libraries; claims jsonb;
begin
  select * into me from samma.caller();
  select * into lib from samma.libraries where library_id=me.library_id for update;
  if not found or lib.state='erased' then
    raise exception 'samma:not_a_device' using errcode='42501';
  end if;
  if (select mode='cloud' from samma.instance) then
    claims := auth.jwt();
    if lib.owner_user_id is null or lib.owner_user_id is distinct from auth.uid()
      or claims->>'is_anonymous'='true'
      or not coalesce(claims->'amr' @> '[{"method":"otp"}]',false)
      or claims->'amr' @> '[{"method":"password"}]'
      or not exists(select from auth.sessions s join samma.devices d
        on d.auth_session_id=s.id and d.auth_user_id=s.user_id
        where s.id=(claims->>'session_id')::uuid and s.user_id=lib.owner_user_id
          and d.device_id=me.device_id and d.removed_at is null)
    then raise exception 'samma:not_owner' using errcode='42501'; end if;
  end if;
  return lib;
end $$;
revoke all on function samma.move_lock() from public,anon,authenticated,service_role;
grant execute on function samma.move_lock() to samma_api;

create function samma.erase_moves() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  delete from samma.moves where library_id=new.library_id;
  return null;
end $$;
revoke all on function samma.erase_moves() from public,anon,authenticated,service_role;
create trigger erase_moves after update of state on samma.libraries for each row
  when (new.state='erased') execute function samma.erase_moves();

-- Re-key the primary key in place. In particular the owner's unique user id,
-- erase fence and write budget stay attached. Never merge two memberships.
grant update(library_id) on samma.libraries to samma_admin;
create policy rekey_library on samma.libraries for update to samma_admin
  using (library_id=(select samma.caller_library())) with check (true);
create function samma.move_rekey(p_library_id uuid) returns void
language sql security definer set search_path = '' as $$
  update samma.libraries set library_id=$1 where library_id=samma.caller_library()
$$;
grant create on schema samma to samma_admin;
alter function samma.move_rekey(uuid) owner to samma_admin;
revoke create on schema samma from samma_admin;
revoke all on function samma.move_rekey(uuid) from public,anon,authenticated,service_role;
grant execute on function samma.move_rekey(uuid) to samma_api;

-- The only plaintext copy on a server is the source redirect. Each device
-- sees just its own code, including in the frozen/moved write responses.
create function samma.device_redirect(reply jsonb) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare id text; codes jsonb := reply#>'{moved_to,invites}';
begin
  if jsonb_typeof(codes)='object' then
    select device_id::text into id from samma.caller();
    return jsonb_set(reply,'{moved_to,invites}',case when codes ? id
      then jsonb_build_object(id,codes->id) else '{}'::jsonb end);
  end if;
  return reply;
end $$;

alter function public.samma_hello(int,jsonb,bigint,text) set schema samma;
revoke all on function samma.samma_hello(int,jsonb,bigint,text) from public,anon,authenticated,service_role;
create function public.samma_hello(p_epoch int,p_device jsonb,p_cursor bigint default null,p_chain text default null)
returns jsonb language sql security definer set search_path = '' as $$
  select samma.device_redirect(samma.samma_hello($1,$2,$3,$4))
$$;
-- 0010's policy write answers moved_or_frozen with the whole redirect too.
alter function public.samma_set_policy(int,bigint,jsonb) set schema samma;
revoke all on function samma.samma_set_policy(int,bigint,jsonb) from public,anon,authenticated,service_role;
create function public.samma_set_policy(p_epoch int,p_expected_rev bigint,p_policy jsonb)
returns jsonb language sql security definer set search_path = '' as $$
  select samma.device_redirect(samma.samma_set_policy($1,$2,$3))
$$;

-- Cloud's request guard wraps these two functions in schema samma. On own
-- projects move them back to public below, ready for a later Cloud install.
do $$
begin
  if (select mode='own' from samma.instance) then
    alter function public.samma_push(int,uuid,int,bigint,text,jsonb) set schema samma;
    alter function public.samma_put_blob_chunks(int,text,bigint,int,jsonb) set schema samma;
  end if;
end $$;
alter function samma.samma_push(int,uuid,int,bigint,text,jsonb) rename to push_batch;
revoke all on function samma.push_batch(int,uuid,int,bigint,text,jsonb) from public,anon,authenticated,service_role;
create function samma.samma_push(p_epoch int,p_writer_id uuid,p_writer_version int,
  p_batch_no bigint,p_request_hash text,p_items jsonb) returns jsonb
language sql security definer set search_path = '' as $$
  select samma.device_redirect(samma.push_batch($1,$2,$3,$4,$5,$6))
$$;

-- Share the original chunk validation and hash check between the normal
-- write guard and the importing guard. Neither path thaws the library.
create function samma.store_chunks(p_hash text,p_size bigint,p_chunk_count int,p_chunks jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  lib uuid := samma.caller_library();
  blob samma.blobs;
  chunk jsonb;
  idx int;
  payload bytea;
  missing jsonb;
  digest text;
begin
  if p_size > 52428800 then return '{"status":"too_large"}'; end if;
  if p_hash is null or p_hash !~ '^[0-9a-f]{64}$' or p_size is null or p_size < 0 or p_chunk_count is null
    or (p_chunk_count <> (p_size + 1048575) / 1048576 and not (p_size = 0 and p_chunk_count = 1))
    or jsonb_typeof(p_chunks) is distinct from 'array' then return '{"status":"invalid_request"}'; end if;

  insert into samma.blobs(library_id,hash,size,chunk_count) values(lib,p_hash,p_size,p_chunk_count)
    on conflict do nothing;
  select * into strict blob from samma.blobs where library_id=lib and hash=p_hash;
  if blob.size <> p_size or blob.chunk_count <> p_chunk_count then return '{"status":"invalid_request"}'; end if;
  for chunk in select value from jsonb_array_elements(p_chunks) loop
    idx := (chunk->>'n')::int;
    payload := decode(chunk->>'data','base64');
    if idx is null or idx < 0 or idx >= p_chunk_count or payload is null or
      octet_length(payload) <> least(1048576,p_size-idx::bigint*1048576) then
      raise exception using errcode='SM002', message='invalid chunk';
    end if;
    insert into samma.blob_chunks(library_id,hash,n,bytes) values(lib,p_hash,idx,payload)
      on conflict do nothing;
  end loop;
  select coalesce(jsonb_agg(n order by n),'[]') into missing from generate_series(0,p_chunk_count-1) s(n)
    where not exists(select from samma.blob_chunks c where c.library_id=lib and c.hash=p_hash and c.n=s.n);
  if missing = '[]' and not blob.complete then
    select encode(sha256(coalesce(string_agg(bytes,''::bytea order by n),''::bytea)),'hex') into digest
      from samma.blob_chunks where library_id=lib and hash=p_hash;
    if digest <> p_hash then
      delete from samma.blob_chunks where library_id=lib and hash=p_hash;
      delete from samma.blobs where library_id=lib and hash=p_hash;
      return '{"status":"invalid_request","code":"hash_mismatch"}';
    end if;
    update samma.blobs set complete=true where library_id=lib and hash=p_hash;
  end if;
  return jsonb_build_object('status','ok','complete',missing='[]','missing',missing);
exception when data_exception or sqlstate 'SM002' then return '{"status":"invalid_request"}';
end $$;

create or replace function samma.samma_put_blob_chunks(p_epoch int,p_hash text,p_size bigint,
  p_chunk_count int,p_chunks jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare lib samma.libraries; id uuid := samma.caller_library();
begin
  select * into strict lib from samma.libraries where library_id=id for update;
  if p_epoch is distinct from lib.epoch then return jsonb_build_object('status','stale_epoch','epoch',lib.epoch); end if;
  if lib.state in ('frozen','moved') then
    return samma.device_redirect(jsonb_build_object('status','moved_or_frozen','state',lib.state,'moved_to',lib.moved_to));
  end if;
  return samma.store_chunks(p_hash,p_size,p_chunk_count,p_chunks);
end $$;

grant create on schema samma to samma_api;
alter function samma.samma_push(int,uuid,int,bigint,text,jsonb) owner to samma_api;
revoke all on function samma.samma_push(int,uuid,int,bigint,text,jsonb),
  samma.samma_put_blob_chunks(int,text,bigint,int,jsonb) from public,anon,authenticated,service_role;
do $$
begin
  if (select mode='own' from samma.instance) then
    alter function samma.samma_push(int,uuid,int,bigint,text,jsonb) set schema public;
    alter function samma.samma_put_blob_chunks(int,text,bigint,int,jsonb) set schema public;
    grant execute on function public.samma_push(int,uuid,int,bigint,text,jsonb),
      public.samma_put_blob_chunks(int,text,bigint,int,jsonb) to authenticated;
  end if;
end $$;

-- Both sides use the chain at the cutoff, including before the destination
-- publishes a head. UUID order and bytewise hash order are locale independent.
create function samma.move_digest(p_library_id uuid,p_cutoff_seq bigint) returns jsonb
language sql stable security definer set search_path = '' as $$
  with item_lines as (
    select count(*) n, string_agg(i.id::text || ':' || i.entity || ':' || i.seq || ':' ||
      i.lifecycle_rev || ':' || (i.deleted_at is not null)::text || ':' || i.field_revs::text ||
      ':' || samma.content_hash(i) || ':' || i.withdrawn::text || E'\n','' order by i.id) lines
    from samma.items i where i.library_id=$1 and i.seq<=$2
  ), blob_lines as (
    select count(*) n, string_agg('blob:' || hash || ':' || size || E'\n','' order by hash collate "C") lines
    from samma.blobs where library_id=$1 and complete
  )
  select jsonb_build_object('status','ok','cutoff_seq',$2,'items',i.n,'blobs',b.n,
    'digest',encode(sha256(convert_to(coalesce(i.lines,'') || 'chain:' ||
      coalesce((select chain from samma.changes where library_id=$1 and seq=$2),'') ||
      E'\n' || coalesce(b.lines,''),'UTF8')),'hex'))
  from item_lines i cross join blob_lines b
$$;

create function public.samma_move_freeze(p_epoch int,p_move_id uuid,p_target jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare lib samma.libraries := samma.move_lock(); m samma.moves;
begin
  select * into m from samma.moves where library_id=lib.library_id and move_id=p_move_id and role='source';
  if m.state in ('frozen','moved') then
    return jsonb_build_object('status','ok','epoch',m.source_epoch,'cutoff_seq',m.cutoff_seq,'chain_head',lib.chain_head);
  end if;
  if lib.state='frozen' or m.state='aborted' or exists(select from samma.moves
    where library_id=lib.library_id and move_id=p_move_id and role='target') then return '{"status":"move_conflict"}'; end if;
  if p_epoch is distinct from lib.epoch then return jsonb_build_object('status','stale_epoch','epoch',lib.epoch); end if;
  if lib.state<>'active' then return '{"status":"not_active"}'; end if;
  if p_move_id is null or jsonb_typeof(p_target) is distinct from 'object' then return '{"status":"invalid_request"}'; end if;
  update samma.libraries set epoch=epoch+1,state='frozen' where library_id=lib.library_id returning * into lib;
  insert into samma.moves(library_id,move_id,role,state,cutoff_seq,source_epoch,target)
    values(lib.library_id,p_move_id,'source','frozen',lib.last_seq,lib.epoch,
      jsonb_build_object('mode',p_target->>'mode','instance_id',p_target->>'instance_id','url',p_target->>'url'));
  return jsonb_build_object('status','ok','epoch',lib.epoch,'cutoff_seq',lib.last_seq,'chain_head',lib.chain_head);
end $$;

create function samma.move_source(p_epoch int,p_move_id uuid,out id uuid,out cutoff bigint,out error jsonb)
language plpgsql security definer set search_path = '' as $$
declare lib samma.libraries := samma.move_lock();
begin
  id := lib.library_id;
  if p_epoch is distinct from lib.epoch then
    error := jsonb_build_object('status','stale_epoch','epoch',lib.epoch);
    return;
  end if;
  select cutoff_seq into cutoff from samma.moves where library_id=id and move_id=p_move_id
    and role='source' and state='frozen';
  if not found or lib.state<>'frozen' then error := '{"status":"not_frozen"}'; end if;
end $$;

create function public.samma_move_export(p_epoch int,p_move_id uuid,p_after_seq bigint,p_limit int default 500)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare src record;
begin
  select * into src from samma.move_source(p_epoch,p_move_id);
  if src.error is not null then return src.error; end if;
  if p_limit is null or p_limit<1 or p_after_seq is null or p_after_seq<0 then return '{"status":"invalid_request"}'; end if;
  -- One cursor for both streams. Every change has a seq, even when the item's
  -- current version is on a later page. Bound the page by import bytes too.
  return (
    with candidates as materialized (
      select c.seq,to_jsonb(c)-'library_id' as change,
        case when i.id is not null then to_jsonb(i)-'library_id' end as item
      from samma.changes c left join samma.items i using(library_id,seq)
      where c.library_id=src.id and c.seq>p_after_seq and c.seq<=src.cutoff
      order by c.seq limit least(p_limit,500)
    ), sized as (
      select *,sum(octet_length(change::text)+coalesce(octet_length(item::text),0)+4)
        over (order by seq) as bytes from candidates
    )
    select jsonb_build_object('status','ok',
      'items',coalesce(jsonb_agg(item order by seq) filter (where item is not null),'[]'),
      'changes',coalesce(jsonb_agg(change order by seq),'[]'),
      'next_after_seq',case when max(seq)<src.cutoff then max(seq) end)
    from sized where bytes<=4194304 or seq=p_after_seq+1
  );
end $$;

create function public.samma_move_receipts(p_epoch int,p_move_id uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare src record;
begin
  select * into src from samma.move_source(p_epoch,p_move_id);
  if src.error is not null then return src.error; end if;
  return (select jsonb_build_object('status','ok','receipts',
    coalesce(jsonb_agg(to_jsonb(r)-'library_id'-'at' order by writer_id),'[]'))
    from samma.writer_receipts r where library_id=src.id);
end $$;

create function public.samma_move_blobs(p_epoch int,p_move_id uuid,p_after_hash text default null,p_limit int default 500)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare src record;
begin
  select * into src from samma.move_source(p_epoch,p_move_id);
  if src.error is not null then return src.error; end if;
  if p_limit is null or p_limit<1 then return '{"status":"invalid_request"}'; end if;
  return (
    with candidates as materialized (
      select hash collate "C" as hash,size,chunk_count from samma.blobs where library_id=src.id and complete
        and (p_after_hash is null or hash collate "C">p_after_hash) order by hash limit p_limit::bigint+1
    ), page as (select * from candidates order by hash limit p_limit)
    select jsonb_build_object('status','ok','blobs',coalesce(jsonb_agg(page order by hash),'[]'),
      'next_after_hash',case when (select count(*) from candidates)>p_limit then max(hash) end) from page
  );
end $$;

create function public.samma_move_digest(p_epoch int,p_move_id uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare src record; result jsonb;
begin
  select * into src from samma.move_source(p_epoch,p_move_id);
  if src.error is not null then return src.error; end if;
  result := samma.move_digest(src.id,src.cutoff) || (select jsonb_build_object('policy',policy,
    'policy_rev',policy_rev) from samma.libraries where library_id=src.id);
  update samma.moves set digest=result->>'digest' where library_id=src.id and move_id=p_move_id and role='source';
  return result;
end $$;

create function public.samma_move_finish(p_epoch int,p_move_id uuid,p_moved_to jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare lib samma.libraries := samma.move_lock(); m samma.moves; redirect jsonb;
begin
  select * into m from samma.moves where library_id=lib.library_id and move_id=p_move_id and role='source';
  if m.state='moved' then return '{"status":"ok"}'; end if;
  if p_epoch is distinct from lib.epoch then return jsonb_build_object('status','stale_epoch','epoch',lib.epoch); end if;
  if m.state is distinct from 'frozen' or lib.state<>'frozen' then return '{"status":"not_frozen"}'; end if;
  -- Finishing is irreversible. Keep a malformed or misdirected pointer
  -- retryable, and never publish arbitrary nested metadata with a code.
  if jsonb_typeof(p_moved_to) is distinct from 'object' or p_moved_to->>'move_id' is distinct from p_move_id::text
    or not (p_moved_to @> jsonb_strip_nulls(m.target))
    or coalesce(p_moved_to->>'mode','') not in ('own','cloud')
    or exists(select from unnest(array['instance_id','url','publishable_key','invites_expire_at']) k
      where jsonb_typeof(p_moved_to->k) is distinct from 'string' or p_moved_to->>k='')
    or jsonb_typeof(p_moved_to->'region') not in ('string','null')
    or jsonb_typeof(p_moved_to->'library_name') not in ('string','null')
    or jsonb_typeof(p_moved_to->'invites') is distinct from 'object'
    then return '{"status":"invalid_request"}'; end if;
  if exists(select from jsonb_each(p_moved_to->'invites')
    where jsonb_typeof(value)<>'string' or value='""'::jsonb)
    then return '{"status":"invalid_request"}'; end if;
  select jsonb_object_agg(key,value) into redirect from jsonb_each(p_moved_to)
    where key in ('move_id','mode','instance_id','url','publishable_key','region','library_name','invites','invites_expire_at');
  update samma.libraries set state='moved',moved_to=redirect where library_id=lib.library_id;
  update samma.moves set state='moved',finished_at=now()
    where library_id=lib.library_id and move_id=p_move_id and role='source';
  return '{"status":"ok"}';
end $$;

create function public.samma_move_abort(p_epoch int,p_move_id uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare lib samma.libraries := samma.move_lock(); m samma.moves;
begin
  select * into m from samma.moves where library_id=lib.library_id and move_id=p_move_id and role='source';
  if m.state='aborted' then return jsonb_build_object('status','ok','epoch',m.source_epoch+1); end if;
  if p_epoch is distinct from lib.epoch then return jsonb_build_object('status','stale_epoch','epoch',lib.epoch); end if;
  if m.state is distinct from 'frozen' or lib.state<>'frozen' then return '{"status":"not_frozen"}'; end if;
  update samma.libraries set state='active',epoch=epoch+1 where library_id=lib.library_id;
  update samma.moves set state='aborted',finished_at=now()
    where library_id=lib.library_id and move_id=p_move_id and role='source';
  return jsonb_build_object('status','ok','epoch',lib.epoch+1);
end $$;

create function samma.move_clear(lib uuid) returns void
language sql security definer set search_path = '' as $$
  delete from samma.writer_receipts where library_id=lib;
  delete from samma.changes where library_id=lib;
  delete from samma.items where library_id=lib;
  delete from samma.blob_chunks where library_id=lib;
  delete from samma.blobs where library_id=lib
$$;

create function public.samma_move_purge(p_move_id uuid,p_confirm boolean) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare lib samma.libraries := samma.move_lock();
begin
  if p_confirm is not true then return '{"status":"confirmation_required"}'; end if;
  if lib.state<>'moved' or not exists(select from samma.moves where library_id=lib.library_id
    and move_id=p_move_id and role='source' and state='moved') then return '{"status":"not_moved"}'; end if;
  perform samma.move_clear(lib.library_id);
  delete from samma.invites where library_id=lib.library_id and redeemed_by is null;
  return '{"status":"ok"}';
end $$;

create function public.samma_move_adopt(p_move_id uuid,p_library_id uuid,p_source jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare lib samma.libraries := samma.move_lock(); m samma.moves; dev uuid;
begin
  select device_id into dev from samma.caller();
  if p_move_id is null or p_library_id is null or jsonb_typeof(p_source) is distinct from 'object'
    then return '{"status":"invalid_request"}'; end if;
  select * into m from samma.moves where library_id=lib.library_id and move_id=p_move_id and role='target';
  if found then
    -- An old adopt retry must never reopen a cancelled import, including
    -- after another move has started using this library.
    if p_library_id<>lib.library_id then return '{"status":"library_exists"}'; end if;
    return jsonb_build_object('status','ok','library_id',lib.library_id,'device_id',dev,
      'epoch',(m.target->>'adopt_epoch')::int);
  end if;
  if exists(select from samma.moves where library_id=lib.library_id and move_id=p_move_id)
    then return '{"status":"library_exists"}'; end if;
  if lib.state='moved' or lib.last_seq<>0
    or exists(select from samma.items where library_id=lib.library_id)
    or exists(select from samma.blobs where library_id=lib.library_id)
    or exists(select from samma.writer_receipts where library_id=lib.library_id)
    or exists(select from samma.changes where library_id=lib.library_id)
    then return '{"status":"not_empty"}'; end if;
  if lib.state='frozen' and (exists(select from samma.moves where library_id=lib.library_id
      and state in ('frozen','importing')) or not exists(select from samma.moves
      where library_id=lib.library_id and state='cancelled')) then return '{"status":"library_exists"}'; end if;
  if lib.library_id<>p_library_id then
    begin
      perform samma.move_rekey(p_library_id);
    exception when unique_violation then return '{"status":"library_exists"}';
    end;
  end if;
  update samma.libraries set state='frozen' where library_id=p_library_id;
  insert into samma.moves(library_id,move_id,role,state,target)
    values(p_library_id,p_move_id,'target','importing',
      jsonb_build_object('mode',p_source->>'mode','instance_id',p_source->>'instance_id',
        'url',p_source->>'url','adopt_epoch',lib.epoch));
  return jsonb_build_object('status','ok','library_id',p_library_id,'device_id',dev,'epoch',lib.epoch);
end $$;

create function samma.move_target(p_move_id uuid,p_charge boolean,out id uuid,out error jsonb)
language plpgsql security definer set search_path = '' as $$
declare lib samma.libraries := samma.move_lock();
begin
  id := lib.library_id;
  if lib.state<>'frozen' or not exists(select from samma.moves where library_id=id
    and move_id=p_move_id and role='target' and state='importing') then
    error := '{"status":"not_importing"}';
  elsif p_charge and (select mode='cloud' from samma.instance) then
    if not samma.cloud_write_allowed() then error := '{"status":"rate_limited"}'; end if;
  end if;
end $$;

-- Keep the budget charge outside the savepoint. A differing duplicate (even
-- inside one page) or a quota refusal rolls back the entire page.
create function public.samma_move_import(p_move_id uuid,p_items jsonb,p_changes jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare dst record; i samma.items; c samma.changes;
begin
  select * into dst from samma.move_target(p_move_id,true);
  if dst.error is not null then return dst.error; end if;
  if jsonb_typeof(p_items) is distinct from 'array' or jsonb_typeof(p_changes) is distinct from 'array'
    then return '{"status":"invalid_request"}'; end if;
  if jsonb_array_length(p_items)>500 or octet_length(p_items::text)+octet_length(p_changes::text)>4194304
    then return '{"status":"too_large"}'; end if;
  begin
    for i in select * from jsonb_populate_recordset(null::samma.items,p_items) loop
      i.library_id := dst.id;
      -- Omitted means false. The digest at activation still covers the flag.
      i.withdrawn := coalesce(i.withdrawn,false);
      if i.seq<1 or i.lifecycle_rev not between 1 and i.seq or jsonb_typeof(i.fields)<>'object'
        or jsonb_typeof(i.field_revs)<>'object' then raise exception using errcode='SM008',message='mismatch'; end if;
      insert into samma.items select i.* on conflict do nothing;
      if not found and not exists(select from samma.items s
        where s.library_id=dst.id and s.id=i.id and s is not distinct from i)
        then raise exception using errcode='SM008',message='mismatch'; end if;
    end loop;
    for c in select * from jsonb_populate_recordset(null::samma.changes,p_changes) loop
      c.library_id := dst.id;
      if c.seq<1 or c.chain !~ '^[0-9a-f]{64}$'
        then raise exception using errcode='SM008',message='mismatch'; end if;
      insert into samma.changes select c.* on conflict do nothing;
      if not found and not exists(select from samma.changes s
        where s.library_id=dst.id and s.seq=c.seq and s is not distinct from c)
        then raise exception using errcode='SM008',message='mismatch'; end if;
    end loop;
    return '{"status":"ok"}';
  exception
    when sqlstate 'SM007' then return '{"status":"library_full"}';
    when sqlstate 'SM008' or data_exception or not_null_violation then return '{"status":"mismatch"}';
  end;
end $$;

create function public.samma_move_import_receipts(p_move_id uuid,p_receipts jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare dst record; r record;
begin
  select * into dst from samma.move_target(p_move_id,true);
  if dst.error is not null then return dst.error; end if;
  if jsonb_typeof(p_receipts) is distinct from 'array' then return '{"status":"invalid_request"}'; end if;
  begin
    for r in select * from jsonb_to_recordset(p_receipts)
      as x(writer_id uuid,last_batch_no bigint,request_hash text,outcome jsonb) loop
      insert into samma.writer_receipts(library_id,writer_id,last_batch_no,request_hash,outcome)
        values(dst.id,r.writer_id,r.last_batch_no,r.request_hash,r.outcome) on conflict do nothing;
      if not found and not exists(select from samma.writer_receipts s
        where s.library_id=dst.id and s.writer_id=r.writer_id and s.last_batch_no=r.last_batch_no
          and s.request_hash=r.request_hash and s.outcome=r.outcome)
        then raise exception using errcode='SM008',message='mismatch'; end if;
    end loop;
    return '{"status":"ok"}';
  exception
    when sqlstate 'SM007' then return '{"status":"library_full"}';
    when sqlstate 'SM008' or data_exception or not_null_violation then return '{"status":"mismatch"}';
  end;
end $$;

create function public.samma_move_put_blob_chunks(p_move_id uuid,p_hash text,p_size bigint,
  p_chunk_count int,p_chunks jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare dst record; result jsonb;
begin
  select * into dst from samma.move_target(p_move_id,true);
  if dst.error is not null then return dst.error; end if;
  begin
    result := samma.store_chunks(p_hash,p_size,p_chunk_count,p_chunks);
    if result->>'status'='ok' then return '{"status":"ok"}'; end if;
    return result;
  exception when sqlstate 'SM007' then return '{"status":"library_full"}'; end;
end $$;

create function public.samma_move_digest_target(p_move_id uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare dst record; cutoff bigint;
begin
  select * into dst from samma.move_target(p_move_id,false);
  if dst.error is not null then return dst.error; end if;
  select coalesce(max(seq),0) into cutoff from samma.changes where library_id=dst.id;
  return samma.move_digest(dst.id,cutoff);
end $$;

create function public.samma_move_create_invites(p_move_id uuid,p_device_ids uuid[]) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare dst record; dev uuid; code text; stored_hash bytea; expiry timestamptz; codes jsonb := '{}'; hashes jsonb := '{}';
begin
  select * into dst from samma.move_target(p_move_id,false);
  if dst.error is not null then return dst.error; end if;
  if p_device_ids is null or array_position(p_device_ids,null) is not null then return '{"status":"invalid_request"}'; end if;
  for dev in select distinct unnest(p_device_ids) loop
    -- We cannot recover plaintext from a digest after a lost response.
    -- Replace the outstanding code atomically without extending its life.
    delete from samma.invites where library_id=dst.id and move_id=p_move_id
      and source_device_id=dev and redeemed_by is null returning expires_at into expiry;
    if not found and exists(select from samma.invites where library_id=dst.id
      and move_id=p_move_id and source_device_id=dev) then continue; end if;
    code := left(encode(sha256(convert_to(gen_random_uuid()::text || gen_random_uuid()::text,'UTF8')),'hex'),32);
    insert into samma.invites(code_hash,library_id,expires_at,move_id,source_device_id)
      values(sha256(convert_to(code,'UTF8')),dst.id,coalesce(expiry,now()+interval '30 days'),p_move_id,dev)
      returning code_hash into stored_hash;
    codes := codes || jsonb_build_object(dev,code);
    hashes := hashes || jsonb_build_object(dev,encode(stored_hash,'hex'));
  end loop;
  update samma.moves set invites=invites || hashes where library_id=dst.id and move_id=p_move_id and role='target';
  return jsonb_build_object('status','ok','invites',codes);
end $$;

create function public.samma_move_activate(p_move_id uuid,p_source_digest text,p_cutoff_seq bigint,
  p_chain_head text,p_epoch int,p_policy jsonb default null,p_policy_rev bigint default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare lib samma.libraries := samma.move_lock(); m samma.moves; head text; cutoff bigint; n bigint;
begin
  select * into m from samma.moves where library_id=lib.library_id and move_id=p_move_id and role='target';
  if m.state='activated' then return jsonb_build_object('status','ok','epoch',m.source_epoch); end if;
  if m.state is distinct from 'importing' or lib.state<>'frozen' then return '{"status":"not_importing"}'; end if;
  -- A matching head alone cannot prove that intermediate cursor checkpoints
  -- arrived. Require a gapless chain and its latest item for every identity.
  select count(*),coalesce(max(seq),0) into n,cutoff from samma.changes where library_id=lib.library_id;
  select chain into head from samma.changes where library_id=lib.library_id and seq=cutoff;
  if cutoff is distinct from p_cutoff_seq or n<>cutoff or p_chain_head is distinct from coalesce(head,'')
    or p_epoch is null or p_epoch<1 or p_source_digest is null
    or (p_policy is not null and (jsonb_typeof(p_policy)<>'object' or p_policy_rev is null or p_policy_rev<0
      or exists(select from jsonb_each(p_policy) where jsonb_typeof(value)<>'boolean')))
    or (samma.move_digest(lib.library_id,cutoff)->>'digest') is distinct from p_source_digest
    or exists(select from samma.blobs where library_id=lib.library_id and not complete)
    or exists(
      select from (select item_id,max(seq) seq from samma.changes where library_id=lib.library_id group by item_id) c
      full join (select id,seq from samma.items where library_id=lib.library_id) i
        on i.id=c.item_id and i.seq=c.seq where i.id is null or c.item_id is null
    ) then return '{"status":"digest_mismatch"}'; end if;
  update samma.libraries set state='active',epoch=p_epoch,last_seq=p_cutoff_seq,chain_head=p_chain_head,
    policy=coalesce(p_policy,policy),policy_rev=coalesce(p_policy_rev,policy_rev)
    where library_id=lib.library_id;
  update samma.moves set state='activated',source_epoch=p_epoch,cutoff_seq=p_cutoff_seq,
    digest=p_source_digest,finished_at=now() where library_id=lib.library_id and move_id=p_move_id and role='target';
  return jsonb_build_object('status','ok','epoch',p_epoch);
end $$;

create function public.samma_move_cancel(p_move_id uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare lib samma.libraries := samma.move_lock(); m samma.moves;
begin
  select * into m from samma.moves where library_id=lib.library_id and move_id=p_move_id and role='target';
  if m.state='activated' then return '{"status":"already_activated"}'; end if;
  if m.state='cancelled' then return '{"status":"ok"}'; end if;
  if m.state is distinct from 'importing' or lib.state<>'frozen' then return '{"status":"not_importing"}'; end if;
  perform samma.move_clear(lib.library_id);
  delete from samma.invites where library_id=lib.library_id and move_id=p_move_id;
  update samma.moves set state='cancelled',invites='{}',finished_at=now()
    where library_id=lib.library_id and move_id=p_move_id and role='target';
  return '{"status":"ok"}';
end $$;

create function public.samma_move_status(p_move_id uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare lib samma.libraries := samma.move_lock(); m samma.moves; result jsonb;
begin
  select * into m from samma.moves where library_id=lib.library_id and move_id=p_move_id;
  if not found then return '{"status":"not_found"}'; end if;
  result := jsonb_build_object('status','ok','role',m.role,'state',m.state);
  if m.role='target' then
    result := result || jsonb_build_object('pending_device_ids',(
      select coalesce(jsonb_agg(source_device_id order by source_device_id),'[]')
        from samma.invites where library_id=lib.library_id and move_id=p_move_id and redeemed_by is null));
  end if;
  return result;
end $$;

-- Keep a single signature list for the grants and the management self-test.
create function samma.move_rpcs() returns text[]
language sql immutable security invoker set search_path = '' as $$
  select array[
    'samma_move_freeze(int,uuid,jsonb)','samma_move_export(int,uuid,bigint,int)',
    'samma_move_receipts(int,uuid)','samma_move_blobs(int,uuid,text,int)',
    'samma_move_digest(int,uuid)','samma_move_finish(int,uuid,jsonb)',
    'samma_move_abort(int,uuid)','samma_move_purge(uuid,boolean)',
    'samma_move_adopt(uuid,uuid,jsonb)','samma_move_import(uuid,jsonb,jsonb)',
    'samma_move_import_receipts(uuid,jsonb)','samma_move_put_blob_chunks(uuid,text,bigint,int,jsonb)',
    'samma_move_digest_target(uuid)','samma_move_create_invites(uuid,uuid[])',
    'samma_move_activate(uuid,text,bigint,text,int,jsonb,bigint)','samma_move_cancel(uuid)','samma_move_status(uuid)'
  ]
$$;
revoke all on function samma.move_rpcs() from public,anon,authenticated,service_role;
grant create on schema public to samma_api;
do $$
declare sig text;
begin
  foreach sig in array array['device_redirect(jsonb)','store_chunks(text,bigint,int,jsonb)',
    'move_digest(uuid,bigint)','move_source(int,uuid)','move_target(uuid,boolean)','move_clear(uuid)'] loop
    execute 'alter function samma.' || sig || ' owner to samma_api';
    execute 'revoke all on function samma.' || sig || ' from public,anon,authenticated,service_role';
  end loop;
  foreach sig in array samma.move_rpcs() || array['samma_hello(int,jsonb,bigint,text)',
    'samma_set_policy(int,bigint,jsonb)'] loop
    execute 'alter function public.' || sig || ' owner to samma_api';
    execute 'revoke all on function public.' || sig || ' from public,anon,authenticated,service_role';
    execute 'grant execute on function public.' || sig || ' to authenticated';
  end loop;
end $$;
revoke create on schema samma,public from samma_api;

-- 0008 reinstalls its older self-test on every Cloud mode assignment. Install
-- this version after both Cloud triggers, including on an own-to-Cloud switch.
create function samma.verify_move_schema() returns boolean
language sql stable security invoker set search_path = '' as $$
  with expected as (
    select unnest(samma.move_rpcs() || array[
      'samma_hello(int,jsonb,bigint,text)','samma_push(int,uuid,int,bigint,text,jsonb)',
      'samma_set_policy(int,bigint,jsonb)','samma_pull(int,bigint,int,int)','samma_inventory(int,uuid,int)',
      'samma_get_blob(int,text,int,int)','samma_put_blob_chunks(int,text,bigint,int,jsonb)',
      'samma_create_invite()','samma_devices()','samma_redeem_invite(text,text)','samma_remove_device(uuid)'
    ] || case when mode='cloud' then array['samma_cloud_load()','samma_cloud_enroll(jsonb)',
      'samma_erase_library(boolean)'] else array[]::text[] end) as sig from samma.instance
  ), helpers(sig,owner_name,definer,api_access) as (
    values
      ('samma_hello(int,jsonb,bigint,text)','samma_api',true,true),
      ('samma_set_policy(int,bigint,jsonb)','samma_api',true,true),
      ('push_batch(int,uuid,int,bigint,text,jsonb)','samma_api',true,true),
      ('device_redirect(jsonb)','samma_api',true,true),
      ('store_chunks(text,bigint,int,jsonb)','samma_api',true,true),
      ('move_digest(uuid,bigint)','samma_api',true,true),
      ('move_source(int,uuid)','samma_api',true,true),
      ('move_target(uuid,boolean)','samma_api',true,true),
      ('move_clear(uuid)','samma_api',true,true),
      ('move_rekey(uuid)','samma_admin',true,true),
      ('move_lock()',null,true,true),
      ('erase_moves()',null,true,false),
      ('move_rpcs()',null,false,false),
      ('verify_move_schema()',null,false,false)
    union all
    select * from (values
      ('samma_push(int,uuid,int,bigint,text,jsonb)','samma_api',true,true),
      ('samma_put_blob_chunks(int,text,bigint,int,jsonb)','samma_api',true,true),
      ('cloud_write_allowed()',null,true,true)
    ) cloud_helpers where (select mode='cloud' from samma.instance)
  ), actual as (
    select * from pg_proc where pronamespace='public'::regnamespace and starts_with(proname,'samma_')
  )
  select
    (select count(*)=11 and bool_and(relrowsecurity and relforcerowsecurity)
       from pg_class where relnamespace='samma'::regnamespace and relkind='r')
    and not exists(select from pg_class c cross join pg_roles r
      where c.relnamespace='samma'::regnamespace and c.relkind='r'
        and r.rolname in ('anon','authenticated','service_role') and
          (has_table_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
           or has_any_column_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE,REFERENCES')))
    and (select count(*) from actual)=(select count(*) from expected)
    and not exists(select from expected where to_regprocedure('public.'||sig) is null)
    and (select bool_and(prosecdef and coalesce(proconfig @> array['search_path=""'],false)
      and pg_get_userbyid(proowner)=case when proname in ('samma_create_invite','samma_devices',
        'samma_redeem_invite','samma_remove_device') then 'samma_admin'
        when proname in ('samma_cloud_load','samma_cloud_enroll','samma_erase_library')
        then (select pg_get_userbyid(relowner) from pg_class where oid='samma.instance'::regclass) else 'samma_api' end
      and has_function_privilege('authenticated',oid,'EXECUTE')=(proname<>'samma_cloud_load')
      and not has_function_privilege('anon',oid,'EXECUTE')
      and has_function_privilege('service_role',oid,'EXECUTE')=(proname='samma_cloud_load')) from actual)
    and not exists(select from helpers h left join pg_proc p on p.oid=to_regprocedure('samma.'||h.sig)
      where p.oid is null or pg_get_userbyid(p.proowner)<>coalesce(h.owner_name,
          (select pg_get_userbyid(relowner) from pg_class where oid='samma.instance'::regclass))
        or p.prosecdef<>h.definer or not coalesce(p.proconfig @> array['search_path=""'],false)
        or has_function_privilege('samma_api',p.oid,'EXECUTE')<>h.api_access)
    and not exists(select from pg_proc p cross join pg_roles r where p.pronamespace='samma'::regnamespace
      and r.rolname in ('anon','authenticated','service_role') and has_function_privilege(r.oid,p.oid,'EXECUTE')
      and not (p.oid='samma.active_library()'::regprocedure and r.rolname='authenticated'))
    and has_function_privilege('supabase_auth_admin','samma.before_user_created(jsonb)','EXECUTE')
$$;
-- 0010's trigger reinstalls its self-test after 0008's on every Cloud mode
-- assignment and schema_version update. Extend it to install this check.
create or replace function samma.install_policy_self_test() returns trigger
language plpgsql security invoker set search_path = '' as $$
begin
  create or replace function samma.samma_self_test() returns boolean
  language sql stable security invoker set search_path = '' as 'select samma.verify_move_schema()';
  return new;
end $$;
revoke all on function samma.verify_move_schema(),samma.install_policy_self_test()
  from public,anon,authenticated,service_role;
-- Publish the new self-test on existing installs without re-running the
-- Cloud mode triggers (including the full byte-accounting backfill in 0009).
create or replace function samma.samma_self_test() returns boolean
language sql stable security invoker set search_path = '' as 'select samma.verify_move_schema()';
update samma.instance set schema_version=12 where schema_version<12;
notify pgrst,'reload schema';

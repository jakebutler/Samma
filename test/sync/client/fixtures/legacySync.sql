-- Local schema shared by v1 through v3. The version-specific columns and tables
-- are installed by the upgrade test before any journal rows are copied in.
CREATE TABLE sync_meta (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1), version INTEGER NOT NULL, schema_cookie INTEGER NOT NULL);
CREATE TABLE sync_binding (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1), library_id TEXT NOT NULL,
  instance_id TEXT NOT NULL, epoch INTEGER NOT NULL, device_id TEXT NOT NULL,
  writer_id TEXT NOT NULL, cursor INTEGER NOT NULL DEFAULT 0, chain TEXT NOT NULL DEFAULT '',
  next_batch_no INTEGER NOT NULL DEFAULT 1, state TEXT NOT NULL DEFAULT 'active',
  space_id INTEGER NOT NULL, generation INTEGER NOT NULL DEFAULT 0,
  backend TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE sync_membership (
  entity TEXT NOT NULL, local_id INTEGER NOT NULL, item_id TEXT NOT NULL,
  library_id TEXT NOT NULL, PRIMARY KEY (entity, item_id, library_id),
  UNIQUE (entity, local_id, library_id)
);
CREATE TABLE sync_dirty (
  entity TEXT NOT NULL, item_id TEXT NOT NULL, generation INTEGER NOT NULL DEFAULT 1,
  fields_changed TEXT NOT NULL DEFAULT '[]', deleted INTEGER NOT NULL DEFAULT 0,
  retry_group TEXT, held_reason TEXT, blob_retry_generation INTEGER, generated_fields TEXT,
  restore_tombstone INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (entity, item_id)
);
CREATE TABLE sync_ops (
  batch_no INTEGER NOT NULL, writer_id TEXT NOT NULL, request_hash TEXT NOT NULL,
  request_bytes TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('frozen','sent','done')),
  items TEXT NOT NULL, outcome TEXT, PRIMARY KEY (writer_id, batch_no)
);
CREATE TABLE sync_shadow (
  entity TEXT NOT NULL, item_id TEXT NOT NULL, seq INTEGER NOT NULL DEFAULT 0,
  lifecycle_rev INTEGER NOT NULL DEFAULT 0, field_revs TEXT NOT NULL DEFAULT '{}',
  fields TEXT NOT NULL DEFAULT '{}', unknown TEXT NOT NULL DEFAULT '{}',
  deleted INTEGER NOT NULL DEFAULT 0, origin TEXT, known_seq INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (entity, item_id)
);
CREATE INDEX sync_shadow_parent ON sync_shadow (
  CASE entity WHEN 'folder' THEN json_extract(fields,'$.parent_id') WHEN 'note' THEN json_extract(fields,'$.folder_id') END
) WHERE deleted=0;
CREATE TABLE sync_history (
  seq INTEGER PRIMARY KEY, item_id TEXT NOT NULL, snapshot TEXT NOT NULL, chain TEXT
);
CREATE INDEX sync_history_item ON sync_history(item_id,seq);
CREATE TABLE sync_inbox (
  item_id TEXT PRIMARY KEY, entity TEXT NOT NULL, raw TEXT NOT NULL,
  waiting_for TEXT NOT NULL DEFAULT '[]', attempts INTEGER NOT NULL DEFAULT 0, reason TEXT
);
CREATE TABLE sync_deferred_links (
  entity TEXT NOT NULL, item_id TEXT NOT NULL, field TEXT NOT NULL, parent_id TEXT NOT NULL,
  PRIMARY KEY (entity, item_id, field)
);
CREATE TABLE sync_blobs (
  hash TEXT PRIMARY KEY, state TEXT NOT NULL, size INTEGER NOT NULL,
  data BLOB, encoding TEXT NOT NULL DEFAULT 'json'
);
CREATE TABLE sync_blob_chunks (
  hash TEXT NOT NULL, n INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY(hash, n)
);
CREATE TABLE sync_cancelled_creates (
  entity TEXT NOT NULL,item_id TEXT NOT NULL,generated_fields TEXT,PRIMARY KEY(entity,item_id)
);
CREATE TABLE sync_evicted (
  entity TEXT NOT NULL, item_id TEXT NOT NULL, PRIMARY KEY (entity, item_id)
);
CREATE TABLE sync_decisions (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, item_id TEXT NOT NULL, detail TEXT NOT NULL,
  created_at TEXT NOT NULL, resolved_at TEXT
);
CREATE INDEX sync_shadow_known_seq ON sync_shadow(known_seq);
CREATE TABLE sync_binding_clock (id INTEGER PRIMARY KEY CHECK(id=1), tick INTEGER NOT NULL);

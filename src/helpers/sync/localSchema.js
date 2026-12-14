const SYNC_SCHEMA_VERSION = 12;
function repairMemberAccounts(db) {
  for (const entity of ["folder", "note"]) {
    db.exec(`UPDATE ${entity}s AS r SET account_id=(SELECT account_id FROM sync_binding)
      WHERE r.account_id IS NULL AND EXISTS (
        SELECT 1 FROM sync_membership m JOIN sync_binding b USING(library_id)
        JOIN spaces p ON p.id=b.space_id AND p.account_id=b.account_id
        WHERE p.kind='private' AND p.deleted_at IS NULL AND r.space_id=p.id
          AND m.entity='${entity}' AND m.local_id=r.id AND m.item_id=r.client_${entity}_id)`);
  }
}
function createSyncSchema(database) {
  const db = database.db || database;
  const versioned = db.prepare("SELECT 1 FROM sqlite_master WHERE name='sync_meta'").get();
  if (versioned) {
    const { version, schema_cookie } =
      db.prepare("SELECT * FROM sync_meta WHERE singleton=1").get() || {};
    if (
      version === SYNC_SCHEMA_VERSION &&
      schema_cookie === db.pragma("schema_version", { simple: true }) &&
      db
        .pragma("table_info(sync_membership)")
        .some((column) => column.name === "transcript_edition")
    )
      return;
    if (version > SYNC_SCHEMA_VERSION) throw new Error("sync_schema_too_new");
  }
  db.transaction(() => {
    require("./actionSchema").ensureActionColumns(db);
    // Reinstall every sync-owned trigger atomically, including obsolete bodies.
    for (const { name } of db
      .prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name GLOB 'sync_*'")
      .all())
      db.exec('DROP TRIGGER "' + name.replaceAll('"', '""') + '"');
    const needsHistory = !db.prepare("SELECT 1 FROM sqlite_master WHERE name='sync_history'").get();
    db.exec(`
      CREATE TABLE IF NOT EXISTS sync_meta (
        singleton INTEGER PRIMARY KEY CHECK(singleton=1), version INTEGER NOT NULL, schema_cookie INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS sync_moves (
        move_id TEXT PRIMARY KEY, direction TEXT NOT NULL, state TEXT NOT NULL,
        target TEXT NOT NULL, step TEXT NOT NULL, cutoff_seq INTEGER, digest TEXT, error TEXT,
        started_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sync_binding (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1), library_id TEXT NOT NULL,
        instance_id TEXT NOT NULL, epoch INTEGER NOT NULL, device_id TEXT NOT NULL,
        writer_id TEXT NOT NULL, cursor INTEGER NOT NULL DEFAULT 0, chain TEXT NOT NULL DEFAULT '',
        next_batch_no INTEGER NOT NULL DEFAULT 1, state TEXT NOT NULL DEFAULT 'active',
        space_id INTEGER NOT NULL, generation INTEGER NOT NULL DEFAULT 0,
        backend TEXT NOT NULL DEFAULT '{}'
      );
      CREATE TABLE IF NOT EXISTS sync_membership (
        entity TEXT NOT NULL, local_id INTEGER NOT NULL, item_id TEXT NOT NULL,
        library_id TEXT NOT NULL, PRIMARY KEY (entity, item_id, library_id),
        UNIQUE (entity, local_id, library_id)
      );
      CREATE TABLE IF NOT EXISTS sync_dirty (
        entity TEXT NOT NULL, item_id TEXT NOT NULL, generation INTEGER NOT NULL DEFAULT 1,
        fields_changed TEXT NOT NULL DEFAULT '[]', deleted INTEGER NOT NULL DEFAULT 0,
        retry_group TEXT, held_reason TEXT,
        PRIMARY KEY (entity, item_id)
      );
      CREATE TABLE IF NOT EXISTS sync_ops (
        batch_no INTEGER NOT NULL, writer_id TEXT NOT NULL, request_hash TEXT NOT NULL,
        request_bytes TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('frozen','sent','done')),
        items TEXT NOT NULL, outcome TEXT, PRIMARY KEY (writer_id, batch_no)
      );
      CREATE TABLE IF NOT EXISTS sync_shadow (
        entity TEXT NOT NULL, item_id TEXT NOT NULL, seq INTEGER NOT NULL DEFAULT 0,
        lifecycle_rev INTEGER NOT NULL DEFAULT 0, field_revs TEXT NOT NULL DEFAULT '{}',
        fields TEXT NOT NULL DEFAULT '{}', unknown TEXT NOT NULL DEFAULT '{}',
        deleted INTEGER NOT NULL DEFAULT 0, origin TEXT,
        PRIMARY KEY (entity, item_id)
      );
      CREATE INDEX IF NOT EXISTS sync_shadow_parent ON sync_shadow (
        CASE entity WHEN 'folder' THEN json_extract(fields,'$.parent_id') WHEN 'note' THEN json_extract(fields,'$.folder_id') END
      ) WHERE deleted=0;
      CREATE TABLE IF NOT EXISTS sync_history (
        seq INTEGER PRIMARY KEY, item_id TEXT NOT NULL, snapshot TEXT NOT NULL, chain TEXT
      );
      CREATE INDEX IF NOT EXISTS sync_history_item ON sync_history(item_id,seq);
      CREATE TABLE IF NOT EXISTS sync_inbox (
        item_id TEXT PRIMARY KEY, entity TEXT NOT NULL, raw TEXT NOT NULL,
        waiting_for TEXT NOT NULL DEFAULT '[]', attempts INTEGER NOT NULL DEFAULT 0, reason TEXT
      );
      CREATE TABLE IF NOT EXISTS sync_deferred_links (
        entity TEXT NOT NULL, item_id TEXT NOT NULL, field TEXT NOT NULL, parent_id TEXT NOT NULL,
        PRIMARY KEY (entity, item_id, field)
      );
      CREATE TABLE IF NOT EXISTS sync_blobs (
        hash TEXT PRIMARY KEY, state TEXT NOT NULL, size INTEGER NOT NULL,
        data BLOB, encoding TEXT NOT NULL DEFAULT 'json'
      );
      CREATE TABLE IF NOT EXISTS sync_blob_chunks (
        hash TEXT NOT NULL, n INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY(hash, n)
      );
      CREATE TABLE IF NOT EXISTS sync_transcript_editions (
        id INTEGER PRIMARY KEY, item_id TEXT NOT NULL UNIQUE, note_id TEXT NOT NULL,
        fields TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS sync_editions_by_note ON sync_transcript_editions(note_id);
      -- v11: keep existing files and in-flight uploads when upgrading an earlier preview.
      CREATE TABLE IF NOT EXISTS sync_attachments (
        hash TEXT PRIMARY KEY, size INTEGER NOT NULL, mime TEXT NOT NULL, local_path TEXT,
        state TEXT NOT NULL CHECK(state IN ('local','uploading','stored','missing','downloaded')),
        upload_url TEXT, upload_offset INTEGER NOT NULL DEFAULT 0,
        error TEXT, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS sync_note_attachments (
        note_id TEXT NOT NULL, ref TEXT NOT NULL, hash TEXT NOT NULL, size INTEGER NOT NULL,
        mime TEXT NOT NULL, origin_device TEXT NOT NULL,
        item_id TEXT NOT NULL UNIQUE, PRIMARY KEY(note_id,ref)
      );
      CREATE INDEX IF NOT EXISTS sync_attachment_hash ON sync_note_attachments(hash);
      CREATE TRIGGER sync_attachment_unbind AFTER DELETE ON sync_binding BEGIN
        DELETE FROM sync_note_attachments;
        DELETE FROM sync_attachments;
      END;
      CREATE TRIGGER sync_attachment_rebind AFTER UPDATE OF library_id ON sync_binding
        WHEN OLD.library_id<>NEW.library_id BEGIN
        DELETE FROM sync_note_attachments;
        DELETE FROM sync_attachments;
      END;
      -- A move preserves the library and its cached files. The old TUS
      -- endpoint belongs to the source project and the original session.
      CREATE TRIGGER sync_attachment_move AFTER UPDATE OF instance_id,device_id ON sync_binding
        WHEN OLD.instance_id<>NEW.instance_id OR OLD.device_id<>NEW.device_id BEGIN
        UPDATE sync_attachments SET state='local',upload_url=NULL,upload_offset=0,
          updated_at=CURRENT_TIMESTAMP WHERE state='uploading';
      END;
      CREATE TABLE IF NOT EXISTS sync_cancelled_creates (
        entity TEXT NOT NULL,item_id TEXT NOT NULL,PRIMARY KEY(entity,item_id)
      );
      CREATE TABLE IF NOT EXISTS sync_evicted (
        entity TEXT NOT NULL, item_id TEXT NOT NULL, PRIMARY KEY (entity, item_id)
      );
      CREATE TABLE IF NOT EXISTS sync_decisions (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, item_id TEXT NOT NULL, detail TEXT NOT NULL,
        created_at TEXT NOT NULL, resolved_at TEXT
      );
    `);
    if (!db.pragma("table_info(sync_binding)").some((c) => c.name === "account_id")) {
      db.exec(`ALTER TABLE sync_binding ADD COLUMN account_id TEXT;
        UPDATE sync_binding SET account_id=(SELECT account_id FROM spaces WHERE id=space_id);`);
    }
    if (!db.pragma("table_info(sync_binding)").some((c) => c.name === "reason"))
      db.exec("ALTER TABLE sync_binding ADD COLUMN reason TEXT");
    if (db.pragma("table_info(sync_binding)").some((c) => c.name === "claim_split")) {
      db.exec(`UPDATE sync_binding SET state='suspended',reason='account_change' WHERE claim_split<>0 OR state='claim_split';
        ALTER TABLE sync_binding DROP COLUMN claim_split;`);
    }
    if (!db.pragma("table_info(sync_evicted)").some((c) => c.name === "action"))
      db.exec(
        "ALTER TABLE sync_evicted ADD COLUMN action TEXT CHECK(action IN ('detach','delete'))"
      );
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='sync_folder_aliases'").get()) {
      // Older claims could leave a frozen retirement or reparent pending. Require
      // explicit import before this Mac can publish under the new contract.
      db.exec(`UPDATE sync_binding SET state='suspended',reason='account_change'
          WHERE state='active' AND EXISTS (SELECT 1 FROM sync_folder_aliases);
        UPDATE sync_evicted SET action='detach' WHERE entity='folder'
          AND item_id IN (SELECT old_id FROM sync_folder_aliases);
        DROP TABLE sync_folder_aliases;`);
    }
    if (!db.pragma("table_info(sync_shadow)").some((c) => c.name === "known_seq")) {
      db.exec(`ALTER TABLE sync_shadow ADD COLUMN known_seq INTEGER NOT NULL DEFAULT 0;
        UPDATE sync_shadow SET known_seq=max(seq,lifecycle_rev,
          coalesce((SELECT max(value) FROM json_each(sync_shadow.field_revs)),0));
        CREATE INDEX sync_shadow_known_seq ON sync_shadow(known_seq);`);
    }
    if (!db.pragma("table_info(sync_dirty)").some((c) => c.name === "retry_group")) {
      db.exec(
        "ALTER TABLE sync_dirty ADD COLUMN retry_group TEXT; ALTER TABLE sync_dirty ADD COLUMN held_reason TEXT"
      );
    }
    if (!db.pragma("table_info(sync_dirty)").some((c) => c.name === "blob_retry_generation"))
      db.exec("ALTER TABLE sync_dirty ADD COLUMN blob_retry_generation INTEGER");
    if (!db.pragma("table_info(sync_dirty)").some((c) => c.name === "generated_fields"))
      db.exec("ALTER TABLE sync_dirty ADD COLUMN generated_fields TEXT");
    if (!db.pragma("table_info(sync_cancelled_creates)").some((c) => c.name === "generated_fields"))
      db.exec("ALTER TABLE sync_cancelled_creates ADD COLUMN generated_fields TEXT");
    if (!db.pragma("table_info(sync_membership)").some((c) => c.name === "restored_from"))
      db.exec("ALTER TABLE sync_membership ADD COLUMN restored_from TEXT");
    if (!db.pragma("table_info(sync_membership)").some((c) => c.name === "transcript_edition")) {
      // A v6 reader already advanced past unknown pointers. Replay them with
      // the fields it could actually see as the base, preserving local edits.
      db.exec(`ALTER TABLE sync_membership ADD COLUMN transcript_edition TEXT;
        ALTER TABLE sync_membership ADD COLUMN transcript_dirty INTEGER NOT NULL DEFAULT 0;
        CREATE INDEX sync_transcript_pending ON sync_membership(local_id) WHERE transcript_dirty;
        UPDATE sync_membership SET transcript_dirty=1 WHERE entity='note'
          AND local_id IN (SELECT id FROM notes WHERE transcript IS NOT NULL);
        INSERT OR IGNORE INTO sync_inbox(item_id,entity,reason,raw)
          SELECT item_id,'note','missing_transcript_edition',
            json_object('id',item_id,'entity','note','seq',seq,'_mergeBase',
              json_object('fields',json_remove(fields,'$.transcript_edition'),
                          'field_revs',json_remove(field_revs,'$.transcript_edition')))
          FROM sync_shadow JOIN sync_membership USING(entity,item_id)
          WHERE entity='note' AND NOT deleted AND json_type(fields,'$.transcript_edition')='text';`);
    }
    if (!db.pragma("table_info(sync_dirty)").some((c) => c.name === "withdraw"))
      db.exec("ALTER TABLE sync_dirty ADD COLUMN withdraw INTEGER NOT NULL DEFAULT 0");
    if (!db.pragma("table_info(sync_shadow)").some((c) => c.name === "withdrawn"))
      db.exec("ALTER TABLE sync_shadow ADD COLUMN withdrawn INTEGER NOT NULL DEFAULT 0");
    if (!db.pragma("table_info(sync_dirty)").some((c) => c.name === "restore_tombstone"))
      db.exec("ALTER TABLE sync_dirty ADD COLUMN restore_tombstone INTEGER NOT NULL DEFAULT 0");
    if (!db.pragma("table_info(sync_binding)").some((c) => c.name === "policy_rev"))
      db.exec(`ALTER TABLE sync_binding ADD COLUMN policy TEXT NOT NULL DEFAULT '{}';
        ALTER TABLE sync_binding ADD COLUMN policy_rev INTEGER;
        ALTER TABLE sync_binding ADD COLUMN purge_history INTEGER NOT NULL DEFAULT 0;`);
    if (!db.pragma("table_info(sync_dirty)").some((c) => c.name === "purge"))
      db.exec("ALTER TABLE sync_dirty ADD COLUMN purge INTEGER NOT NULL DEFAULT 0");
    db.exec(`CREATE TRIGGER IF NOT EXISTS sync_release_hold AFTER UPDATE OF generation ON sync_dirty
      WHEN OLD.held_reason IS NOT NULL AND OLD.held_reason NOT IN ('policy_paused','undo_window')
      BEGIN UPDATE sync_dirty SET held_reason=NULL WHERE entity=NEW.entity AND item_id=NEW.item_id; END`);
    db.exec(`CREATE TRIGGER IF NOT EXISTS sync_pause_history AFTER INSERT ON sync_dirty
      WHEN NEW.entity='dictation' AND NOT NEW.purge AND
        (SELECT json_extract(policy,'$.dictation_history') FROM sync_binding)=0
      BEGIN UPDATE sync_dirty SET held_reason='policy_paused' WHERE entity=NEW.entity AND item_id=NEW.item_id; END`);
    if (!db.pragma("table_info(folders)").some((c) => c.name === "default_key")) {
      db.exec("ALTER TABLE folders ADD COLUMN default_key TEXT");
      db.exec(`UPDATE folders SET default_key=coalesce(
        (SELECT json_extract(s.fields,'$.default_key') FROM sync_shadow s
         WHERE s.entity='folder' AND s.item_id=folders.client_folder_id),lower(name))
        WHERE is_default=1 AND (lower(name) IN ('personal','meetings','videos') OR EXISTS
          (SELECT 1 FROM sync_shadow WHERE entity='folder' AND item_id=folders.client_folder_id
           AND json_extract(fields,'$.default_key') IS NOT NULL))`);
    }
    db.exec(`CREATE TRIGGER IF NOT EXISTS sync_folder_seed_key AFTER INSERT ON folders
      WHEN NEW.is_default=1 AND NEW.default_key IS NULL AND lower(NEW.name) IN ('personal','meetings','videos')
      BEGIN UPDATE folders SET default_key=lower(NEW.name) WHERE id=NEW.id; END;
      CREATE TABLE IF NOT EXISTS sync_binding_clock (id INTEGER PRIMARY KEY CHECK(id=1), tick INTEGER NOT NULL);
      INSERT OR IGNORE INTO sync_binding_clock VALUES (1,0);`);
    for (const event of [
      "INSERT",
      "UPDATE OF library_id, instance_id, epoch, writer_id, space_id, account_id, state, device_id",
    ]) {
      db.exec(`CREATE TRIGGER IF NOT EXISTS sync_generation_${event.split(" ")[0]} AFTER ${event} ON sync_binding
        BEGIN UPDATE sync_binding_clock SET tick=tick+1;
        UPDATE sync_binding SET generation=(SELECT tick FROM sync_binding_clock); END`);
    }
    if (needsHistory) require("./history").seedHistory(db);
    const journal = require("./journal");
    // Pre-versioned detachments did not record their origin. Leave existing
    // editor rows in place until an explicit import can select them by identity.
    if (!versioned)
      db.exec(`UPDATE sync_evicted SET action='detach' WHERE action IS NULL AND NOT EXISTS
        (SELECT 1 FROM sync_membership m WHERE m.entity=sync_evicted.entity AND m.item_id=sync_evicted.item_id);
        UPDATE sync_binding SET state='suspended',reason='account_change' WHERE state='active'
          AND EXISTS (SELECT 1 FROM sync_evicted WHERE action='detach');`);
    db.exec(`UPDATE sync_binding SET state='suspended',reason='account_change'
      WHERE state='active' AND NOT EXISTS (SELECT 1 FROM spaces p WHERE p.id=sync_binding.space_id
        AND p.deleted_at IS NULL AND (p.kind<>'private' OR p.account_id IS sync_binding.account_id))`);
    const binding = db.prepare("SELECT library_id,account_id,state FROM sync_binding").get();
    if (binding) {
      repairMemberAccounts(db);
      journal.installTriggers(db);
    }
    if (binding?.state === "active") {
      const misplaced = ["note", "folder"].flatMap((entity) =>
        db
          .prepare(
            `SELECT m.entity,m.item_id,p.kind,p.account_id FROM sync_membership m
          JOIN ${entity}s r ON r.id=m.local_id LEFT JOIN spaces p ON p.id=r.space_id
          WHERE m.entity=? AND m.library_id=? AND
            (p.kind IS NOT 'private' OR p.account_id IS NOT ? OR p.deleted_at IS NOT NULL)`
          )
          .all(entity, binding.library_id, binding.account_id)
      );
      if (misplaced.some((row) => row.kind === "private" && row.account_id !== binding.account_id))
        db.exec("UPDATE sync_binding SET state='suspended',reason='account_change'");
      else
        for (const row of misplaced)
          db.prepare(
            "INSERT OR REPLACE INTO sync_evicted(entity,item_id,action) VALUES (?,?,'delete')"
          ).run(row.entity, row.item_id);
    }
    db.prepare("INSERT OR REPLACE INTO sync_meta VALUES (1,?,?)").run(
      SYNC_SCHEMA_VERSION,
      db.pragma("schema_version", { simple: true })
    );
  })();
}
module.exports = { repairMemberAccounts, createSyncSchema, initialize: createSyncSchema };

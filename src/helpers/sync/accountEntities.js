// These editor tables belong to an account directly. A word/trigger's editor
// UUID stays local; membership maps its integer row to the library identity.
const chat = require("./chatEntities");
const entities = {
  dictation: {
    table: "transcriptions",
    column: "client_transcription_id",
    plural: "dictations",
    fields: {
      text: "text",
      raw_text: "raw_text",
      provider: "provider",
      model: "model",
      audio_duration_ms: "audio_duration_ms",
      status: "status",
      created_at: "created_at",
    },
    required: ["text"],
  },
  dictionary_word: {
    table: "custom_dictionary",
    column: "client_dict_id",
    plural: "dictionaryWords",
    key: "word",
    prefix: "dict:",
    fields: { word: "word", source: "source" },
    required: ["word"],
  },
  snippet: {
    table: "snippets",
    column: "client_snippet_id",
    plural: "snippets",
    key: "trigger",
    prefix: "snippet:",
    fields: { trigger: "trigger", body: "replacement" },
    required: ["trigger", "body"],
  },
  template: {
    table: "actions",
    column: "client_id",
    plural: "templates",
    fields: {
      kind: "kind",
      name: "name",
      description: "description",
      prompt: "prompt",
      sections: "sections",
      icon: "icon",
      sort_order: "sort_order",
      output: "output",
    },
    required: ["name", "prompt"],
  },
  ...chat.entities,
};

// Rows from before attribution belong to the signed-out user when no account has
// ever used this device (database.js reads them the same way).
const LEGACY_OWNED_SQL = "NOT EXISTS (SELECT 1 FROM device_accounts)";
function legacyOwned(db) {
  return !db.prepare("SELECT 1 FROM device_accounts LIMIT 1").get();
}
function importRows(db, entity, accountId) {
  if (chat.entities[entity]) return chat.importRows(db, entity, accountId);
  const { table } = entities[entity];
  const eligible =
    entity === "template"
      ? "(is_builtin=0 OR builtin_edited=1)"
      : `deleted_at IS NULL AND (account_id IS NOT NULL OR legacy_unattributed=0 OR ${LEGACY_OWNED_SQL})`;
  return db
    .prepare(`SELECT * FROM ${table} WHERE account_id IS ? AND ${eligible} ORDER BY id`)
    .all(accountId);
}

function identitySql(entity, row, library) {
  const { key, prefix, column } = entities[entity];
  if (entity === "template")
    return `CASE WHEN ${row}.is_builtin THEN sync_reentry_id(${library},'builtin:' || ${row}.translation_key) ELSE ${row}.client_id END`;
  if (!key) return `${row}.${column}`;
  return availableLifeSql(
    entity,
    `sync_reentry_id(${library},'${prefix}' || fold_key(${row}.${key}))`,
    library
  );
}
function nextLife(db, entity, previous, library) {
  const sql = availableLifeSql(
    entity,
    "sync_reentry_id(@library,'reentry:' || @previous)",
    "@library"
  );
  return db.prepare(`SELECT ${sql} AS id`).get({ library, previous }).id;
}
function availableLifeSql(entity, start, library) {
  return `(WITH RECURSIVE lives(id,depth) AS (
    SELECT ${start},0
    UNION ALL SELECT sync_reentry_id(${library},'reentry:' || id),depth+1 FROM lives
      WHERE EXISTS (SELECT 1 FROM sync_shadow WHERE entity='${entity}' AND item_id=id AND deleted)
        OR EXISTS (SELECT 1 FROM sync_dirty WHERE entity='${entity}' AND item_id=id AND deleted)
        OR EXISTS (SELECT 1 FROM sync_cancelled_creates WHERE entity='${entity}' AND item_id=id)
  ) SELECT id FROM lives ORDER BY depth DESC LIMIT 1)`;
}
function itemIdentity(db, entity, localId, library) {
  return db
    .prepare(
      `SELECT ${identitySql(entity, "r", "@library")} AS id FROM ${entities[entity].table} r WHERE r.id=@localId`
    )
    .get({ library, localId })?.id;
}

function installAccountTriggers(db) {
  chat.installChatTriggers(db);
  for (const [entity, spec] of Object.entries(entities)) {
    if (chat.entities[entity]) continue;
    const { table, key } = spec;
    const template = entity === "template";
    const eligible = template ? "1" : "(NEW.account_id IS NOT NULL OR NEW.legacy_unattributed=0)";
    const live = template ? "1" : "NEW.deleted_at IS NULL";
    const member = `entity='${entity}' AND local_id=OLD.id AND library_id=(SELECT library_id FROM sync_binding)`;
    const suspend = `UPDATE sync_binding SET state='suspended',reason='account_change' WHERE state='active'
      AND EXISTS (SELECT 1 FROM sync_membership WHERE ${member});`;
    const detach = `INSERT OR REPLACE INTO sync_evicted(entity,item_id,action)
      SELECT entity,item_id,'detach' FROM sync_membership WHERE ${member};`;
    const userScope =
      "EXISTS (SELECT 1 FROM sync_binding WHERE state IN ('active','suspended') AND OLD.account_id IS account_id)";
    const retire = (condition = "1") => `INSERT INTO sync_dirty(entity,item_id,deleted)
        SELECT entity,item_id,1 FROM sync_membership WHERE ${member} AND (${condition})
        ON CONFLICT(entity,item_id) DO UPDATE SET generation=generation+1,deleted=1;
      UPDATE sync_membership SET local_id=-rowid WHERE ${member} AND (${condition});`;
    const enroll = (
      condition
    ) => `INSERT OR IGNORE INTO sync_membership(entity,local_id,item_id,library_id)
      SELECT '${entity}',NEW.id,${identitySql(entity, "NEW", "b.library_id")},b.library_id FROM sync_binding b
      WHERE b.state='active' AND NEW.account_id IS b.account_id AND ${eligible} AND ${live} AND (${condition});`;
    const dirty = `INSERT INTO sync_dirty(entity,item_id)
      SELECT m.entity,m.item_id FROM sync_membership m JOIN sync_binding b USING(library_id)
      WHERE b.state IN ('active','suspended') AND m.entity='${entity}' AND m.local_id=NEW.id AND NEW.account_id IS b.account_id
      ON CONFLICT(entity,item_id) DO UPDATE SET generation=generation+1,deleted=0;`;
    const changed = Object.values(spec.fields)
      .map((col) => `OLD.${col} IS NOT NEW.${col}`)
      .join(" OR ");
    db.exec(`CREATE TRIGGER IF NOT EXISTS sync_${table}_account_move BEFORE UPDATE OF account_id ON ${table}
      WHEN OLD.account_id IS NOT NEW.account_id BEGIN ${suspend} END;
      CREATE TRIGGER IF NOT EXISTS sync_${table}_account_erase BEFORE DELETE ON ${table} WHEN sync_origin()='account_change'
      BEGIN ${suspend} ${detach} END;
      CREATE TRIGGER IF NOT EXISTS sync_${table}_insert AFTER INSERT ON ${table} WHEN sync_origin()='user'
      BEGIN ${enroll(template ? "NEW.is_builtin=0 OR NEW.builtin_edited=1" : "1")} ${dirty} END;
      CREATE TRIGGER IF NOT EXISTS sync_${table}_edit AFTER UPDATE ON ${table}
      WHEN sync_origin()='user' AND ${userScope} AND NEW.account_id IS OLD.account_id AND ${live}
        AND (${changed} ${template ? "" : "OR OLD.deleted_at IS NOT NULL"})
      BEGIN
        ${key ? retire(`fold_key(OLD.${key}) IS NOT fold_key(NEW.${key})`) : ""}
        ${enroll(template ? "NEW.is_builtin AND OLD.builtin_edited=0" : key ? `OLD.deleted_at IS NOT NULL OR (fold_key(OLD.${key}) IS NOT fold_key(NEW.${key}))` : "0")}
        ${dirty}
        ${template ? "UPDATE actions SET builtin_edited=1 WHERE id=NEW.id AND is_builtin AND builtin_edited=0;" : ""}
      END;
      CREATE TRIGGER IF NOT EXISTS sync_${table}_remove BEFORE DELETE ON ${table}
        WHEN sync_origin()='user' AND ${userScope} BEGIN ${retire()} END;
      CREATE TRIGGER IF NOT EXISTS sync_${table}_maintenance_remove BEFORE DELETE ON ${table}
        WHEN sync_origin()='maintenance' BEGIN ${detach} END;`);
    if (!template)
      db.exec(`CREATE TRIGGER IF NOT EXISTS sync_${table}_trash BEFORE UPDATE OF deleted_at ON ${table}
        WHEN NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL AND sync_origin()='user'
        AND ${userScope} BEGIN ${retire()} END;
      CREATE TRIGGER IF NOT EXISTS sync_${table}_maintenance_trash BEFORE UPDATE OF deleted_at ON ${table}
        WHEN NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL AND sync_origin()='maintenance' BEGIN ${detach} END;`);
  }
}
module.exports = {
  entities,
  importRows,
  legacyOwned,
  itemIdentity,
  nextLife,
  installAccountTriggers,
};

const { uuidv4, uuidv5 } = require("./ids");
const connections = new WeakMap();
const sqlite = (db) => db.db || db;
function registerJournal(database, { origin = "user" } = {}) {
  const db = sqlite(database);
  if (connections.has(db)) return connections.get(db);
  const exists = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sync_binding'")
    .get();
  const context = {
    origin,
    bound: exists && !!db.prepare("SELECT 1 FROM sync_binding WHERE state='active'").get(),
  };
  connections.set(db, context);
  db.function("fold_key", { deterministic: true }, require("../foldKey").foldKey);
  db.function("sync_reentry_id", uuidv5);
  db.function("sync_fresh_id", uuidv4);
  db.function("sync_origin", () => context.origin);
  db.function("sync_queue_departure", (entity, itemId, from, to) => {
    if (!context.departures) return 0;
    context.departures.push({ entity, itemId, from, to });
    return 1;
  });
  // SQLite UDFs cannot re-enter a busy better-sqlite3 connection. Binding
  // triggers pass their SQL-computed state; no-argument callers read the cache.
  db.function("sync_bound", { varargs: true }, (...args) => {
    if (args.length) context.bound = !!args[0];
    return context.bound ? 1 : 0;
  });
  return context;
}
function setDefaultOrigin(database, origin) {
  registerJournal(database).origin = origin;
}
function withOrigin(database, origin, fn) {
  const db = sqlite(database);
  const context = registerJournal(db);
  const previous = context.origin;
  // Nested editor helpers inherit the outer account operation.
  if (previous === "account_change") origin = previous;
  const parentDepartures = context.departures;
  const departures = ["maintenance", "private_rehome"].includes(origin) ? [] : null;
  context.departures = departures;
  context.origin = origin;
  try {
    return db.transaction(() => {
      const value = fn();
      if (value && typeof value.then === "function")
        throw new Error("withOrigin must be synchronous");
      if (departures?.length) {
        if (parentDepartures) {
          for (const move of departures) parentDepartures.push(move);
        } else finishDepartures(db, departures);
      }
      return value;
    })();
  } finally {
    context.origin = previous;
    context.departures = parentDepartures;
    // Binding-trigger callbacks are JS state, so restore the cache after a
    // rolled-back transaction too. This query runs outside a SQLite callback.
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='sync_binding'").get()) {
      context.bound = !!db.prepare("SELECT 1 FROM sync_binding WHERE state='active'").get();
    }
  }
}
function markDirty(database, entity, itemId, deleted = false) {
  const db = sqlite(database);
  db.prepare(
    `INSERT INTO sync_dirty(entity,item_id,generation,deleted)
    SELECT ?,?,1,? WHERE EXISTS (SELECT 1 FROM sync_membership m JOIN sync_binding b
      ON m.library_id=b.library_id WHERE m.entity=? AND m.item_id=? AND b.state='active')
    ON CONFLICT(entity,item_id) DO UPDATE SET generation=generation+1, deleted=excluded.deleted`
  ).run(entity, itemId, deleted ? 1 : 0, entity, itemId);
}
function addMembership(database, entity, localId, itemId, libraryId) {
  sqlite(database)
    .prepare(
      `INSERT INTO sync_membership(entity,local_id,item_id,library_id) VALUES (?,?,?,?)
    ON CONFLICT(entity,item_id,library_id) DO UPDATE SET local_id=excluded.local_id`
    )
    .run(entity, localId, itemId, libraryId);
}
function activeBinding(db) {
  // Startup repairs can run before the sync tables exist. Read current SQL
  // state here too, since a different handle may have bound this database.
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='sync_binding'").get()) return;
  return db
    .prepare("SELECT library_id,space_id,account_id FROM sync_binding WHERE state='active'")
    .get();
}
function eligibleSpace(db, binding, spaceId) {
  return !!db
    .prepare(
      "SELECT 1 FROM spaces WHERE id=? AND kind='private' AND account_id IS ? AND deleted_at IS NULL"
    )
    .get(spaceId, binding.account_id);
}
// The setter checks whether the account switch changes the binding's scope.
// Claims and repairs suspend through the row triggers only when they affect it.
function withAccountChange(db, fn, { rescopingBinding = false, deleting = false } = {}) {
  return withOrigin(db, "account_change", () => {
    if (rescopingBinding)
      db.prepare(
        "UPDATE sync_binding SET state='suspended',reason='account_change' WHERE state='active'"
      ).run();
    const value = fn();
    if (deleting) forgetMissingAccountRows(db);
    return value;
  });
}
function forgetMissingAccountRows(db) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='sync_binding'").get()) return;
  for (const entity of ["note", "folder"])
    db.prepare(
      `INSERT OR REPLACE INTO sync_evicted(entity,item_id,action)
      SELECT m.entity,m.item_id,'detach' FROM sync_membership m JOIN sync_binding b USING(library_id)
      WHERE b.state='suspended' AND m.entity=? AND m.local_id>=0 AND NOT EXISTS
        (SELECT 1 FROM ${entity}s r WHERE r.id=m.local_id AND r.client_${entity}_id=m.item_id)
        AND NOT EXISTS (SELECT 1 FROM sync_dirty d WHERE d.entity=m.entity AND d.item_id=m.item_id AND d.deleted)
        AND NOT EXISTS (SELECT 1 FROM sync_cancelled_creates c WHERE c.entity=m.entity AND c.item_id=m.item_id)
        AND NOT EXISTS (SELECT 1 FROM sync_shadow s WHERE s.entity=m.entity AND s.item_id=m.item_id AND s.deleted)`
    ).run(entity);
}
function detachLocal(db, entity, itemId) {
  db.prepare(
    "INSERT OR REPLACE INTO sync_evicted(entity,item_id,action) VALUES (?,?,'detach')"
  ).run(entity, itemId);
}
function isProtectedMember(db, entity, localId) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='sync_binding'").get()) return false;
  return !!db
    .prepare(
      `SELECT 1 FROM sync_membership m JOIN sync_binding b USING(library_id)
    WHERE b.state IN ('active','suspended') AND m.entity=? AND m.local_id=?`
    )
    .get(entity, localId);
}
// An explicit return must leave the old suppression (and any frozen delete)
// attached to the previous server identity.
function reenrollId(db, binding, entity, localId, itemId) {
  const evicted = db
    .prepare("SELECT action FROM sync_evicted WHERE entity=? AND item_id=?")
    .get(entity, itemId);
  if (evicted?.action === "detach") {
    db.prepare("DELETE FROM sync_evicted WHERE entity=? AND item_id=?").run(entity, itemId);
    return itemId;
  }
  if (!evicted) return itemId;
  const fresh = uuidv5(binding.library_id, "reentry:" + itemId);
  db.prepare(`UPDATE ${entity}s SET client_${entity}_id=? WHERE id=?`).run(fresh, localId);
  return fresh;
}
// Called in the space retirement transaction. The destination is now the
// user's bound Private, including rows that already lived there.
function syncSpaceMoved(db, fromId, toId, arrivals) {
  const binding = activeBinding(db);
  if (!binding || binding.space_id !== fromId || !eligibleSpace(db, binding, toId)) return;
  if (fromId !== toId) db.prepare("UPDATE sync_binding SET space_id=?").run(toId);
  for (const entity of ["note", "folder"]) {
    const link = entity === "note" ? "folder_id" : "parent_folder_id";
    const rows = db.prepare(
      `SELECT id,client_${entity}_id AS item_id,${link} AS parent FROM ${entity}s
       WHERE space_id=? AND deleted_at IS NULL AND client_${entity}_id IS NOT NULL
       ${arrivals ? "AND id IN (SELECT value FROM json_each(?))" : ""}`
    );
    if (arrivals && entity === "folder") {
      // Include parents of selected folders. The graph permits one nesting level.
      for (const row of rows.all(toId, JSON.stringify([...arrivals.folder]))) {
        if (row.parent != null) arrivals.folder.add(row.parent);
      }
    }
    for (const row of rows.all(
      toId,
      ...(arrivals ? [JSON.stringify([...arrivals[entity]])] : [])
    )) {
      const itemId = reenrollId(db, binding, entity, row.id, row.item_id);
      addMembership(db, entity, row.id, itemId, binding.library_id);
      markDirty(db, entity, itemId);
      if (arrivals && entity === "note" && row.parent != null) arrivals.folder.add(row.parent);
    }
  }
}
// Within the same account, enrolment follows the last member note to its new Private.
function finishDepartures(db, departures) {
  const binding = activeBinding(db);
  if (!binding) return;
  const moves = departures.filter((move) => move.from === binding.space_id);
  const last = moves.findLast(
    ({ entity, itemId }) =>
      entity === "note" &&
      db
        .prepare("SELECT 1 FROM sync_membership WHERE entity='note' AND item_id=? AND local_id>=0")
        .get(itemId)
  );
  if (!last || !eligibleSpace(db, binding, last.to)) return;
  if (
    db
      .prepare(
        `SELECT 1 FROM notes n JOIN sync_membership m ON m.entity='note' AND m.local_id=n.id
    WHERE n.space_id=? AND n.deleted_at IS NULL AND m.library_id=? LIMIT 1`
      )
      .get(binding.space_id, binding.library_id)
  )
    return;
  const arrivals = { note: new Set(), folder: new Set() };
  for (const { entity, itemId, to } of moves) {
    if (to !== last.to) continue;
    const row = db
      .prepare(`SELECT id FROM ${entity}s WHERE client_${entity}_id=? AND space_id=?`)
      .get(itemId, to);
    if (row) arrivals[entity].add(row.id);
  }
  syncSpaceMoved(db, binding.space_id, last.to, arrivals);
}
function installTriggers(database) {
  const db = sqlite(database);
  registerJournal(db);
  // Follow the note's journal, including hard deletes, a move out of scope
  // and an undo before freeze. A detached account must publish no deletes.
  for (const event of ["INSERT", "UPDATE OF deleted"]) {
    db.exec(`CREATE TRIGGER IF NOT EXISTS sync_note_files_${event.split(" ")[0]}
      AFTER ${event} ON sync_dirty WHEN NEW.entity='note' AND
        ${event === "INSERT" ? "NEW.deleted=1" : "OLD.deleted<>NEW.deleted"} BEGIN
        INSERT INTO sync_dirty(entity,item_id,deleted)
          SELECT 'attachment',item_id,NEW.deleted FROM sync_note_attachments WHERE note_id=NEW.item_id
          ON CONFLICT(entity,item_id) DO UPDATE SET generation=generation+1,deleted=excluded.deleted;
      END`);
  }
  db.exec(`CREATE TRIGGER IF NOT EXISTS sync_detach_note_files AFTER INSERT ON sync_evicted
    WHEN NEW.entity='note' AND NEW.action='detach' BEGIN
      DELETE FROM sync_dirty WHERE entity='attachment' AND item_id IN
        (SELECT item_id FROM sync_note_attachments WHERE note_id=NEW.item_id);
      DELETE FROM sync_membership WHERE entity='attachment' AND item_id IN
        (SELECT item_id FROM sync_note_attachments WHERE note_id=NEW.item_id);
      DELETE FROM sync_note_attachments WHERE note_id=NEW.item_id;
    END`);
  db.exec(`CREATE TRIGGER IF NOT EXISTS sync_detach_local AFTER INSERT ON sync_evicted WHEN NEW.action='detach' BEGIN
    DELETE FROM sync_dirty WHERE entity=NEW.entity AND item_id=NEW.item_id AND NOT purge;
    DELETE FROM sync_membership WHERE entity=NEW.entity AND item_id=NEW.item_id;
    DELETE FROM sync_cancelled_creates WHERE entity=NEW.entity AND item_id=NEW.item_id;
    DELETE FROM sync_deferred_links WHERE entity=NEW.entity AND item_id=NEW.item_id;
    END`);
  db.exec(`CREATE TRIGGER IF NOT EXISTS sync_evict_member AFTER INSERT ON sync_evicted
    WHEN NEW.action='delete' AND EXISTS (SELECT 1 FROM sync_membership
      WHERE entity=NEW.entity AND item_id=NEW.item_id AND local_id>=0)
    BEGIN
      INSERT INTO sync_dirty(entity,item_id,deleted) VALUES (NEW.entity,NEW.item_id,1)
        ON CONFLICT(entity,item_id) DO UPDATE SET generation=generation+1,deleted=1;
      DELETE FROM sync_deferred_links WHERE entity=NEW.entity AND item_id=NEW.item_id;
      UPDATE sync_membership SET local_id=-rowid WHERE entity=NEW.entity AND item_id=NEW.item_id;
    END`);
  require("./accountEntities").installAccountTriggers(db);
  require("./adapters/person").installTriggers(db);
  require("./adapters/voiceSample").installTriggers(db);
  // A recording can outlive an ordinary note acknowledgement. Keep this intent
  // until stop (or the next process) even if sync_dirty has already drained.
  db.exec(`CREATE TRIGGER IF NOT EXISTS sync_transcript_enroll AFTER INSERT ON sync_membership
    WHEN NEW.entity='note' AND sync_origin()<>'remote'
      AND EXISTS (SELECT 1 FROM notes WHERE id=NEW.local_id AND transcript IS NOT NULL)
    BEGIN UPDATE sync_membership SET transcript_dirty=1 WHERE rowid=NEW.rowid; END;
    CREATE TRIGGER IF NOT EXISTS sync_transcript_edit AFTER UPDATE OF transcript ON notes
    WHEN sync_origin()='user' AND NEW.transcript IS NOT OLD.transcript
    BEGIN UPDATE sync_membership SET transcript_dirty=1
      WHERE entity='note' AND local_id=NEW.id AND item_id=NEW.client_note_id; END;
    CREATE TRIGGER IF NOT EXISTS sync_transcript_detach AFTER DELETE ON sync_membership
    WHEN OLD.entity='note'
    BEGIN
      DELETE FROM sync_dirty WHERE entity='transcript_edition' AND item_id IN
        (SELECT item_id FROM sync_transcript_editions WHERE note_id=OLD.item_id);
      DELETE FROM sync_membership WHERE entity='transcript_edition' AND item_id IN
        (SELECT item_id FROM sync_transcript_editions WHERE note_id=OLD.item_id);
      DELETE FROM sync_transcript_editions WHERE note_id=OLD.item_id;
    END`);
  const boundOrMemberSpace = `(space_id=OLD.id OR EXISTS (SELECT 1 FROM sync_membership m
    LEFT JOIN notes n ON m.entity='note' AND m.local_id=n.id
    LEFT JOIN folders f ON m.entity='folder' AND m.local_id=f.id
    WHERE m.library_id=sync_binding.library_id AND coalesce(n.space_id,f.space_id)=OLD.id))`;
  const suspendSpace = `UPDATE sync_binding SET state='suspended',reason='account_change'
    WHERE state='active' AND ${boundOrMemberSpace};`;
  db.exec(`CREATE TRIGGER IF NOT EXISTS sync_space_rescoped BEFORE UPDATE OF account_id ON spaces
    WHEN NEW.kind='private' AND OLD.account_id IS NOT NEW.account_id BEGIN ${suspendSpace} END;
    CREATE TRIGGER IF NOT EXISTS sync_account_space_delete BEFORE DELETE ON spaces
    WHEN sync_origin()='account_change' BEGIN ${suspendSpace} END;
    CREATE TRIGGER IF NOT EXISTS sync_account_space_update BEFORE UPDATE OF kind,deleted_at,workspace_id ON spaces
    WHEN sync_origin()='account_change' AND (NEW.kind IS NOT OLD.kind OR NEW.deleted_at IS NOT OLD.deleted_at
      OR NEW.workspace_id IS NOT OLD.workspace_id) BEGIN ${suspendSpace} END`);
  for (const event of ["INSERT", "UPDATE", "DELETE"])
    db.exec(`
    CREATE TRIGGER IF NOT EXISTS sync_binding_${event.toLowerCase()} AFTER ${event} ON sync_binding
    BEGIN SELECT sync_bound((SELECT COUNT(*) FROM sync_binding WHERE state='active')); END`);
  for (const [table, entity, id] of [
    ["notes", "note", "client_note_id"],
    ["folders", "folder", "client_folder_id"],
  ]) {
    const column = entity === "note" ? "folder_id" : "parent_folder_id";
    const member = `EXISTS (SELECT 1 FROM sync_membership m WHERE m.entity='${entity}'
      AND m.local_id=OLD.id AND m.item_id=OLD.${id} AND m.library_id=sync_binding.library_id)`;
    db.exec(`CREATE TRIGGER IF NOT EXISTS sync_${table}_account_move BEFORE UPDATE OF space_id,account_id,${column} ON ${table}
      WHEN sync_origin()='account_change' AND (NEW.space_id IS NOT OLD.space_id OR NEW.account_id IS NOT OLD.account_id
        OR NEW.${column} IS NOT OLD.${column})
      BEGIN UPDATE sync_binding SET state='suspended',reason='account_change' WHERE state='active' AND ${member}; END;
      CREATE TRIGGER IF NOT EXISTS sync_${table}_account_delete BEFORE DELETE ON ${table}
      WHEN sync_origin()='account_change'
      BEGIN
        UPDATE sync_binding SET state='suspended',reason='account_change' WHERE state='active' AND ${member};
        INSERT OR REPLACE INTO sync_evicted(entity,item_id,action)
          SELECT '${entity}',OLD.${id},'detach' FROM sync_binding WHERE ${member};
      END`);
    for (const op of ["INSERT", "UPDATE", "DELETE"]) {
      const row = op === "DELETE" ? "OLD" : "NEW";
      const itemId =
        op === "UPDATE" ? `(SELECT ${id} FROM ${table} WHERE id=NEW.id)` : `${row}.${id}`;
      const eligible = `EXISTS (SELECT 1 FROM spaces p,sync_binding b
        WHERE (p.account_id IS b.account_id OR (b.state='suspended' AND sync_origin()='user'))
          AND p.id=${row}.space_id AND p.kind='private' AND p.deleted_at IS NULL)`;
      const entering = op === "UPDATE" ? "AND NEW.space_id IS NOT OLD.space_id" : "";
      const deleted = op === "DELETE" ? "1" : "(NEW.deleted_at IS NOT NULL)";
      const rehome =
        op !== "UPDATE"
          ? ""
          : `OR (sync_origin()='private_rehome' AND NEW.deleted_at IS NULL
        AND NEW.space_id=(SELECT space_id FROM sync_binding WHERE state='active') ${entering})`;
      // Server tombstones are permanent. A row brought back into the library
      // after leaving starts a fresh identity. Until then its destination
      // keeps the original local row and all of its contents.
      const reenter =
        op === "UPDATE"
          ? `
        UPDATE ${table} SET ${id}=sync_reentry_id((SELECT library_id FROM sync_binding),'reentry:' || NEW.${id})
        WHERE id=NEW.id AND NEW.space_id IS NOT OLD.space_id AND NEW.space_id=(SELECT space_id FROM sync_binding WHERE state='active')
          AND EXISTS (SELECT 1 FROM sync_evicted WHERE entity='${entity}' AND item_id=NEW.${id});`
          : "";
      const enroll =
        op !== "DELETE"
          ? `
        INSERT OR IGNORE INTO sync_membership(entity,local_id,item_id,library_id)
          SELECT '${entity}',NEW.id,${itemId},library_id FROM sync_binding WHERE state='active'
            AND space_id=NEW.space_id AND ${itemId} IS NOT NULL ${entering}
            ;`
          : "";
      // A new or rehomed member may use folders that predate the binding.
      // Enroll only the folders it needs, so its placement works on other Macs.
      const parent = entity === "note" ? "NEW.folder_id" : "NEW.parent_folder_id";
      const requiredFolders = `FROM folders f JOIN sync_binding b ON f.space_id=b.space_id
        JOIN spaces p ON p.id=b.space_id AND p.kind='private' AND p.account_id IS b.account_id AND p.deleted_at IS NULL
        WHERE b.state='active' AND f.space_id=NEW.space_id AND f.deleted_at IS NULL AND f.client_folder_id IS NOT NULL
          AND EXISTS (SELECT 1 FROM sync_membership child WHERE child.entity='${entity}' AND child.local_id=NEW.id
            AND child.library_id=b.library_id AND child.item_id=${itemId})
          AND f.id IN (${parent},(SELECT parent_folder_id FROM folders WHERE id=${parent}))
          AND NOT EXISTS (SELECT 1 FROM sync_membership m WHERE m.entity='folder' AND m.local_id=f.id)
          AND NOT EXISTS (SELECT 1 FROM sync_evicted e WHERE e.entity='folder'
            AND e.item_id=f.client_folder_id AND e.action<>'detach')`;
      // As in reenrollId: a detached folder returns under its own identity,
      // so its suppression must go or remote edits to it would be skipped.
      const enrollParents =
        op === "DELETE"
          ? ""
          : `
        DELETE FROM sync_evicted WHERE entity='folder' AND action='detach'
          AND item_id IN (SELECT f.client_folder_id ${requiredFolders});
        INSERT OR IGNORE INTO sync_dirty(entity,item_id) SELECT 'folder',f.client_folder_id ${requiredFolders};
        INSERT OR IGNORE INTO sync_membership(entity,local_id,item_id,library_id)
          SELECT 'folder',f.id,f.client_folder_id,b.library_id ${requiredFolders};`;
      db.exec(`DROP TRIGGER IF EXISTS sync_${table}_${op.toLowerCase()};
        CREATE TRIGGER sync_${table}_${op.toLowerCase()} AFTER ${op} ON ${table}
        WHEN (sync_origin()='user' ${rehome}) AND ${eligible}
        BEGIN
        ${reenter}
        ${enroll}
        ${enrollParents}
        INSERT INTO sync_dirty(entity,item_id,generation,deleted)
          SELECT '${entity}',m.item_id,1,${deleted} FROM sync_membership m JOIN sync_binding b USING(library_id)
          WHERE m.entity='${entity}' AND m.local_id=${row}.id AND m.item_id=${itemId}
          ON CONFLICT(entity,item_id) DO UPDATE SET generation=generation+1,deleted=excluded.deleted;
        END`);
    }
    // A frozen delete may already have committed. Preserve the restored row
    // under a fresh identity while that immutable request settles.
    const restoreChildren =
      entity === "folder"
        ? ["note", "folder"]
            .map(
              (child) => `
        INSERT INTO sync_dirty(entity,item_id)
          SELECT m.entity,m.item_id FROM sync_membership m JOIN ${child}s r
            ON r.id=m.local_id AND r.client_${child}_id=m.item_id
          JOIN sync_binding b USING(library_id)
          WHERE m.entity='${child}' AND r.${child === "note" ? "folder_id" : "parent_folder_id"}=NEW.id
            AND r.deleted_at IS NULL
          ON CONFLICT(entity,item_id) DO UPDATE SET generation=generation+1;`
            )
            .join("")
        : "";
    db.exec(`CREATE TRIGGER IF NOT EXISTS sync_${table}_restore AFTER UPDATE OF deleted_at ON ${table}
      WHEN sync_origin()='user' AND OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS NULL
        AND EXISTS (SELECT 1 FROM sync_membership m JOIN sync_binding b USING(library_id)
          JOIN spaces p ON p.id=NEW.space_id
          WHERE m.entity='${entity}' AND m.local_id=NEW.id AND m.item_id=NEW.${id}
            AND p.kind='private' AND p.deleted_at IS NULL AND (p.account_id IS b.account_id OR b.state='suspended'))
        AND (EXISTS (SELECT 1 FROM sync_shadow WHERE entity='${entity}' AND item_id=OLD.${id} AND deleted)
          OR EXISTS (SELECT 1 FROM sync_ops o,json_each(o.request_bytes) i WHERE o.state<>'done'
            AND json_extract(i.value,'$.op')='delete' AND json_extract(i.value,'$.id')=OLD.${id}
            AND json_extract(i.value,'$.entity')='${entity}'))
      BEGIN
        UPDATE sync_membership SET local_id=-rowid WHERE entity='${entity}' AND item_id=OLD.${id};
        UPDATE ${table} SET ${id}=sync_fresh_id()
          WHERE id=NEW.id;
        INSERT INTO sync_membership(entity,local_id,item_id,library_id,restored_from)
          SELECT '${entity}',NEW.id,r.${id},b.library_id,OLD.${id} FROM ${table} r,sync_binding b WHERE r.id=NEW.id;
        INSERT INTO sync_dirty(entity,item_id)
          SELECT '${entity}',${id} FROM ${table} WHERE id=NEW.id;
        ${restoreChildren}
      END`);
    // BEFORE prevents any AFTER trigger on this move from journaling a delete.
    db.exec(`CREATE TRIGGER IF NOT EXISTS sync_${table}_foreign_private BEFORE UPDATE OF space_id ON ${table}
      WHEN NEW.space_id IS NOT OLD.space_id
      BEGIN
        UPDATE sync_binding SET state='suspended',reason='account_change'
        WHERE state='active' AND EXISTS (SELECT 1 FROM spaces p WHERE p.id=NEW.space_id
          AND p.kind='private' AND p.account_id IS NOT sync_binding.account_id)
          AND EXISTS (SELECT 1 FROM sync_membership m WHERE m.entity='${entity}'
            AND m.local_id=OLD.id AND m.library_id=sync_binding.library_id);
      END`);
    db.exec(`CREATE TRIGGER IF NOT EXISTS sync_${table}_evict AFTER UPDATE OF space_id ON ${table}
      WHEN NEW.space_id IS NOT OLD.space_id
      BEGIN
        INSERT OR REPLACE INTO sync_evicted(entity,item_id,action)
          SELECT m.entity,m.item_id,'delete' FROM sync_membership m JOIN sync_binding b USING(library_id)
          WHERE (b.state='active' OR (b.state='suspended' AND sync_origin()='user'
            AND EXISTS (SELECT 1 FROM spaces p WHERE p.id=OLD.space_id AND p.kind='private')
            AND NOT EXISTS (SELECT 1 FROM spaces p WHERE p.id=NEW.space_id AND p.kind='private' AND p.account_id IS NOT b.account_id)))
            AND m.entity='${entity}' AND m.local_id=NEW.id
          AND ((sync_origin()='user' AND NEW.space_id IS NOT b.space_id)
            OR NOT EXISTS (SELECT 1 FROM spaces p WHERE p.id=NEW.space_id AND p.kind='private'
              AND p.deleted_at IS NULL AND p.account_id IS b.account_id));
      END`);
    db.exec(`CREATE TRIGGER IF NOT EXISTS sync_${table}_space_changed AFTER UPDATE OF kind,deleted_at ON spaces
      WHEN NEW.kind IS NOT 'private' OR NEW.deleted_at IS NOT NULL
      BEGIN
        INSERT OR REPLACE INTO sync_evicted(entity,item_id,action)
          SELECT m.entity,m.item_id,'delete' FROM sync_membership m JOIN sync_binding b USING(library_id)
          JOIN ${table} r ON r.id=m.local_id WHERE b.state='active' AND m.entity='${entity}' AND r.space_id=NEW.id;
      END`);
    db.exec(`CREATE TRIGGER IF NOT EXISTS sync_${table}_maintenance_departure AFTER UPDATE OF space_id ON ${table}
      WHEN sync_origin() IN ('maintenance','private_rehome') AND NEW.space_id IS NOT OLD.space_id
        AND EXISTS (SELECT 1 FROM sync_binding WHERE state='active' AND space_id=OLD.space_id)
      BEGIN SELECT sync_queue_departure('${entity}',OLD.${id},OLD.space_id,NEW.space_id); END`);
    db.exec(`CREATE TRIGGER IF NOT EXISTS sync_${table}_cancel_link AFTER UPDATE OF ${column} ON ${table}
      WHEN sync_origin()='user' AND EXISTS (SELECT 1 FROM sync_membership WHERE entity='${entity}' AND local_id=NEW.id)
      BEGIN DELETE FROM sync_deferred_links WHERE entity='${entity}' AND item_id=NEW.${id}; END`);
  }
}
module.exports = {
  withAccountChange,
  activeBinding,
  eligibleSpace,
  reenrollId,
  detachLocal,
  syncSpaceMoved,
  isProtectedMember,
  hasJournal: (db) => connections.has(db),
  registerJournal,
  setDefaultOrigin,
  withOrigin,
  markDirty,
  addMembership,
  installTriggers,
};

const { withOrigin, addMembership, markDirty, eligibleSpace } = require("../journal");
const FIELDS = ["name", "parent_id", "sort_order", "default_key"];
function rawDb(db) {
  return db.db || db;
}
function readRow(database, id) {
  return rawDb(database).prepare("SELECT * FROM folders WHERE client_folder_id=?").get(id);
}
function ownedParent(db, binding, id) {
  return db
    .prepare(
      `SELECT f.* FROM folders f JOIN spaces p ON p.id=f.space_id
    JOIN sync_membership m ON m.entity='folder' AND m.local_id=f.id AND m.item_id=f.client_folder_id
    WHERE m.library_id=? AND m.item_id=? AND p.kind='private' AND p.account_id IS ? AND p.deleted_at IS NULL`
    )
    .get(binding.library_id, id, binding.account_id);
}
function deferredParent(db, entity, id) {
  return db
    .prepare("SELECT parent_id FROM sync_deferred_links WHERE entity=? AND item_id=?")
    .get(entity, id)?.parent_id;
}
function setDeferred(db, entity, id, field, parentId) {
  if (parentId)
    db.prepare(
      "INSERT OR REPLACE INTO sync_deferred_links(entity,item_id,field,parent_id) VALUES (?,?,?,?)"
    ).run(entity, id, field, parentId);
  else db.prepare("DELETE FROM sync_deferred_links WHERE entity=? AND item_id=?").run(entity, id);
}
function resolveDeferred(database, binding) {
  const db = rawDb(database);
  return withOrigin(db, "remote", () => {
    for (const link of db.prepare("SELECT * FROM sync_deferred_links").all()) {
      const { entity, item_id: id, parent_id: parentId } = link;
      if (!["note", "folder"].includes(entity)) continue;
      const parent = ownedParent(db, binding, parentId);
      const gone =
        parent?.deleted_at ||
        db
          .prepare("SELECT 1 FROM sync_shadow WHERE entity='folder' AND item_id=? AND deleted=1")
          .get(parentId);
      if (!parent && !gone) continue;
      const column = entity === "note" ? "folder_id" : "parent_folder_id";
      const changed = db
        .prepare(
          `UPDATE ${entity}s SET ${column}=?,account_id=? WHERE client_${entity}_id=? AND deleted_at IS NULL AND id IN (
        SELECT m.local_id FROM sync_membership m WHERE m.entity=? AND m.item_id=? AND m.library_id=?)
        AND (? OR space_id=?)
        AND space_id IN (SELECT id FROM spaces WHERE kind='private' AND account_id IS ? AND deleted_at IS NULL)`
        )
        .run(
          gone ? null : parent.id,
          binding.account_id,
          id,
          entity,
          id,
          binding.library_id,
          gone ? 1 : 0,
          parent?.space_id ?? null,
          binding.account_id
        );
      if (!gone && !changed.changes) continue;
      setDeferred(db, entity, id, link.field, null);
      if (changed.changes && gone) markDirty(db, entity, id);
    }
  });
}
function toFields(database, row) {
  if (!row) return {};
  const fields = { name: row.name, sort_order: row.sort_order };
  if (row.parent_folder_id != null) {
    const parent = rawDb(database)
      .prepare("SELECT client_folder_id FROM folders WHERE id=?")
      .get(row.parent_folder_id);
    if (parent) fields.parent_id = parent.client_folder_id;
  }
  if (row.parent_folder_id == null) {
    const waiting = deferredParent(rawDb(database), "folder", row.client_folder_id);
    if (waiting) fields.parent_id = waiting;
  }
  if (row.is_default && row.default_key) fields.default_key = row.default_key;
  return fields;
}
function ensureOwned(db, binding, entity, row, id) {
  if (!eligibleSpace(db, binding, row ? row.space_id : binding.space_id))
    throw new Error("outside_bound_space");
  if (!row) return;
  const owned = db
    .prepare(
      "SELECT 1 FROM sync_membership WHERE entity=? AND item_id=? AND library_id=? AND local_id=?"
    )
    .get(entity, id, binding.library_id, row.id);
  if (!owned) throw new Error("local_identity_collision");
}
function inbox(database, item, reason, waitingFor = []) {
  rawDb(database)
    .prepare(
      `INSERT INTO sync_inbox(item_id,entity,raw,reason,waiting_for,attempts)
    VALUES (?,?,?,?,?,1) ON CONFLICT(item_id) DO UPDATE SET
    raw=CASE WHEN json_type(sync_inbox.raw,'$._mergeBase')='object'
      THEN json_set(excluded.raw,'$._mergeBase',json_extract(sync_inbox.raw,'$._mergeBase'))
      ELSE excluded.raw END,reason=excluded.reason,
    waiting_for=excluded.waiting_for,attempts=attempts+1`
    )
    .run(item.id, item.entity, JSON.stringify(item), reason, JSON.stringify(waitingFor));
}
function applyItem({ db: database, binding, item, now }) {
  const db = rawDb(database);
  return withOrigin(db, "remote", () => {
    let row = readRow(db, item.id);
    if (!row) ensureOwned(db, binding, "folder", row, item.id);
    if (!row && !item.deleted && item.fields.default_key) {
      // Built-in folders already exist before binding. A pulled default adopts
      // only its unbound built-in row; unrelated notes keep their membership.
      const seeded = db
        .prepare(
          `SELECT f.* FROM folders f WHERE is_default=1 AND default_key=? AND deleted_at IS NULL
        AND space_id=? AND NOT EXISTS (SELECT 1 FROM sync_membership m WHERE m.entity='folder' AND m.local_id=f.id)`
        )
        .get(item.fields.default_key, binding.space_id);
      if (seeded) {
        db.prepare("UPDATE folders SET client_folder_id=?,account_id=? WHERE id=?").run(
          item.id,
          binding.account_id,
          seeded.id
        );
        addMembership(db, "folder", seeded.id, item.id, binding.library_id);
        row = readRow(db, item.id);
      }
    }
    ensureOwned(db, binding, "folder", row, item.id);
    if (item.deleted) {
      setDeferred(db, "folder", item.id, "parent_id", null);
      if (row) {
        const notes = db
          .prepare(
            `SELECT n.client_note_id FROM notes n JOIN sync_membership m
          ON m.entity='note' AND m.local_id=n.id AND m.library_id=? JOIN folders f ON n.folder_id=f.id
          JOIN spaces p ON p.id=n.space_id
          WHERE f.id=? AND p.kind='private' AND p.deleted_at IS NULL AND p.account_id IS ?
          AND n.deleted_at IS NULL`
          )
          .all(binding.library_id, row.id, binding.account_id);
        withOrigin(db, "merge", () => {
          const unfile = db.prepare(
            "UPDATE notes SET folder_id=NULL,account_id=? WHERE client_note_id=?"
          );
          for (const note of notes) {
            unfile.run(binding.account_id, note.client_note_id);
            markDirty(db, "note", note.client_note_id);
          }
        });
        db.prepare(
          "UPDATE folders SET account_id=?,deleted_at=?,parent_folder_id=NULL WHERE id=?"
        ).run(binding.account_id, now(), row.id);
      } else {
        const inserted = db
          .prepare(
            "INSERT INTO folders(name,client_folder_id,deleted_at,space_id,account_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?)"
          )
          .run(
            `Deleted folder ${item.id}`,
            item.id,
            now(),
            binding.space_id,
            binding.account_id,
            now(),
            now()
          );
        addMembership(db, "folder", Number(inserted.lastInsertRowid), item.id, binding.library_id);
      }
      db.prepare("DELETE FROM sync_inbox WHERE item_id=?").run(item.id);
      return { applied: true };
    }
    const fields = item.fields;
    if (
      typeof fields.name !== "string" ||
      !fields.name ||
      (fields.sort_order != null && typeof fields.sort_order !== "number")
    ) {
      throw new Error("invalid_folder_fields");
    }
    const parentId = fields.parent_id;
    let parent = parentId ? ownedParent(db, binding, parentId) : null;
    if (parentId && (!parent || parent.deleted_at)) {
      if (
        !db
          .prepare(
            "SELECT 1 FROM sync_evicted WHERE entity='folder' AND item_id=? AND action='detach'"
          )
          .get(parentId)
      ) {
        inbox(db, item, "missing_parent", [parentId]);
        return { applied: false };
      }
      // The parent lives outside this Mac's selected library scope. Keep the
      // wire link until an explicit import makes it eligible again.
      parent = null;
    }
    if (parent && parent.space_id !== (row?.space_id ?? binding.space_id)) parent = null;
    setDeferred(db, "folder", item.id, "parent_id", parent ? null : parentId);
    const values = [
      binding.account_id,
      fields.name,
      fields.sort_order ?? 0,
      fields.default_key ? 1 : 0,
      parent?.id ?? null,
      fields.default_key ?? null,
    ];
    if (row) {
      db.prepare(
        "UPDATE folders SET account_id=?,name=?,sort_order=?,is_default=?,parent_folder_id=?,default_key=?,deleted_at=NULL WHERE id=?"
      ).run(...values, row.id);
    } else {
      const inserted = db
        .prepare(
          `INSERT INTO folders(account_id,name,sort_order,is_default,parent_folder_id,default_key,space_id,client_folder_id,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?)`
        )
        .run(...values, binding.space_id, item.id, now(), now());
      addMembership(db, "folder", Number(inserted.lastInsertRowid), item.id, binding.library_id);
    }
    db.prepare("DELETE FROM sync_inbox WHERE item_id=?").run(item.id);
    return { applied: true };
  });
}
module.exports = {
  ownedParent,
  deferredParent,
  setDeferred,
  resolveDeferred,
  FIELDS,
  readRow,
  toFields,
  applyItem,
  rawDb,
  ensureOwned,
  inbox,
};

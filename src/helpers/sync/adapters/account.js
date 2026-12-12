const { uuidv4, uuidv5 } = require("../ids");
const { entities } = require("../accountEntities");
const { addMembership, detachLocal, withOrigin } = require("../journal");
const { BUILTIN_ACTIONS, LEGACY_DETAILED_NOTES } = require("../../builtinActions");

function builtinForId(libraryId, id) {
  return [...BUILTIN_ACTIONS, LEGACY_DETAILED_NOTES].find(
    (action) => uuidv5(libraryId, "builtin:" + action.translationKey) === id
  );
}

function makeAdapter(entity, spec) {
  const { table, column, fields, key } = spec;
  const FIELDS = Object.keys(fields);
  const readRow = (database, id) =>
    (database.db || database)
      .prepare(
        `SELECT r.* FROM ${table} r JOIN sync_membership m ON m.local_id=r.id
     WHERE m.entity=? AND m.item_id=?`
      )
      .get(entity, id);
  function toFields(_db, row) {
    return Object.fromEntries(
      FIELDS.filter((f) => row?.[fields[f]] != null).map((f) => [
        f,
        f === "sections" ? JSON.parse(row.sections) : row[fields[f]],
      ])
    );
  }
  function applyItem({ db: database, binding, item, now }) {
    const db = database.db || database;
    return withOrigin(db, "remote", () => {
      let row = readRow(db, item.id);
      if (row && row.account_id !== binding.account_id) throw new Error("outside_bound_account");
      if (item.deleted) {
        if (entity === "dictation" && item.origin?.reason === "library_purge") {
          detachLocal(db, entity, item.id);
        } else if (row) {
          if (entity === "template") db.prepare("DELETE FROM actions WHERE id=?").run(row.id);
          else
            db.prepare(`UPDATE ${table} SET deleted_at=coalesce(deleted_at,?) WHERE id=?`).run(
              now(),
              row.id
            );
          db.prepare("UPDATE sync_membership SET local_id=-rowid WHERE entity=? AND item_id=?").run(
            entity,
            item.id
          );
        }
      } else {
        const values = item.fields;
        if (
          spec.required.some((f) => typeof values[f] !== "string") ||
          (entity === "template" && values.sections != null && !Array.isArray(values.sections)) ||
          (key && !values[key].trim())
        )
          throw new Error("invalid_" + entity + "_fields");
        const builtin = entity === "template" && builtinForId(binding.library_id, item.id);
        if (!row && key) {
          row = db
            .prepare(
              `SELECT * FROM ${table} WHERE account_id IS ? AND fold_key(${key})=fold_key(?)
            ORDER BY deleted_at IS NOT NULL,id LIMIT 1`
            )
            .get(binding.account_id, values[key]);
          if (row) {
            const previous = db
              .prepare("SELECT item_id FROM sync_membership WHERE entity=? AND local_id=?")
              .get(entity, row.id);
            if (previous && previous.item_id !== item.id) {
              // Lexical UUID order is stable across patches and pull order.
              if (previous.item_id < item.id) {
                db.prepare("DELETE FROM sync_inbox WHERE item_id=?").run(item.id);
                return { applied: true };
              }
              // The old create or edit may already be frozen. Let its receipt
              // settle before switching the editor row to the winning UUID.
              if (
                db
                  .prepare("SELECT 1 FROM sync_dirty WHERE entity=? AND item_id=?")
                  .get(entity, previous.item_id)
              )
                throw new Error("awaiting_fold_ack");
              db.prepare("DELETE FROM sync_membership WHERE entity=? AND local_id=?").run(
                entity,
                row.id
              );
            }
          }
        }
        if (!row && builtin)
          row = db
            .prepare(
              "SELECT * FROM actions WHERE is_builtin AND translation_key=? AND account_id IS ?"
            )
            .get(builtin.translationKey, binding.account_id);
        if (
          !row &&
          !key &&
          !builtin &&
          db.prepare(`SELECT 1 FROM ${table} WHERE ${column}=?`).get(item.id)
        )
          throw new Error("local_identity_collision");
        const defaults = {
          source: "manual",
          kind: "template",
          description: "",
          icon: "sparkles",
          sort_order: 0,
          status: "completed",
          created_at: now(),
        };
        const data = Object.fromEntries(
          FIELDS.map((f) => [
            fields[f],
            f === "sections" && values[f] != null
              ? JSON.stringify(values[f])
              : (values[f] ?? defaults[f] ?? null),
          ])
        );
        if (entity !== "template") data.deleted_at = null;
        // A pulled fold can occupy an unattributed row in the signed-out
        // binding. The full remote snapshot supplies its syncable contents.
        if (key) data.legacy_unattributed = 0;
        if (builtin)
          Object.assign(data, {
            is_builtin: 1,
            translation_key: builtin.translationKey,
            builtin_edited: 1,
          });
        let localId = row?.id;
        if (row) {
          db.prepare(
            `UPDATE ${table} SET ${Object.keys(data)
              .map((c) => c + "=?")
              .join(",")} WHERE id=?`
          ).run(...Object.values(data), row.id);
        } else {
          Object.assign(data, {
            account_id: binding.account_id,
            [column]: key || builtin ? uuidv4() : item.id,
          });
          if (entity === "dictation") data.timestamp = data.created_at;
          localId = Number(
            db
              .prepare(
                `INSERT INTO ${table} (${Object.keys(data).join(",")}) VALUES (${Object.keys(data)
                  .map(() => "?")
                  .join(",")})`
              )
              .run(...Object.values(data)).lastInsertRowid
          );
        }
        addMembership(db, entity, localId, item.id, binding.library_id);
      }
      db.prepare("DELETE FROM sync_inbox WHERE item_id=?").run(item.id);
      return { applied: true };
    });
  }
  const placeholder = (id) =>
    Object.fromEntries(spec.required.map((f) => [f, key === f ? id : ""]));
  return {
    ...spec,
    ...(entity === "template" && { builtinForId }),
    placeholder,
    FIELDS,
    readRow,
    toFields,
    applyItem,
  };
}
module.exports = Object.fromEntries(
  Object.entries(entities)
    .filter(([, spec]) => spec.required)
    .map(([entity, spec]) => [entity, makeAdapter(entity, spec)])
);

const { isUuid } = require("../ids");
const { addMembership, markDirty, withOrigin } = require("../journal");
const { isRoomContact } = require("../../speakerIdentity.js");

const ENTITY = "person";
const FIELDS = ["display_name", "invite_contacts"];

function raw(database) {
  return database.db || database;
}
function normalizeEmail(email) {
  if (typeof email !== "string") return "";
  const trimmed = email.trim().toLowerCase();
  if (!trimmed.includes("@") || /\s/.test(trimmed)) return "";
  return trimmed;
}
function inviteContacts(db, personId) {
  return db
    .prepare(
      "SELECT email, source FROM person_invite_contacts WHERE person_id=? ORDER BY email, source"
    )
    .all(personId)
    .filter((row) => row.email && !isRoomContact({ email: row.email, source: row.source }))
    .map((row) => ({ email: row.email, source: row.source || "" }));
}
function readRow(database, id) {
  return raw(database)
    .prepare(
      `SELECT p.rowid AS id, p.id AS person_id, p.display_name, p.account_id, p.deleted_at
       FROM people p
       JOIN sync_membership m ON m.entity='person' AND m.item_id=p.id AND m.local_id=p.rowid
       WHERE m.item_id=?`
    )
    .get(id);
}
function toFields(database, row) {
  if (!row) return {};
  return {
    display_name: row.display_name,
    invite_contacts: inviteContacts(raw(database), row.person_id),
  };
}
function readContacts(fields) {
  if (fields.invite_contacts == null) return [];
  if (!Array.isArray(fields.invite_contacts)) throw new Error("invalid_person_fields");
  const seen = new Set();
  const contacts = [];
  for (const contact of fields.invite_contacts) {
    if (!contact || typeof contact !== "object" || Array.isArray(contact))
      throw new Error("invalid_person_fields");
    const email = normalizeEmail(contact.email);
    const source = typeof contact.source === "string" ? contact.source : "";
    if (!email || seen.has(email) || isRoomContact({ email, source })) continue;
    if (source.length > 40) throw new Error("invalid_person_fields");
    seen.add(email);
    contacts.push({ email, source });
  }
  if (contacts.length > 50) throw new Error("invalid_person_fields");
  contacts.sort((a, b) => a.email.localeCompare(b.email) || a.source.localeCompare(b.source));
  return contacts;
}
function replaceContacts(db, personId, contacts) {
  db.prepare("DELETE FROM person_invite_contacts WHERE person_id=?").run(personId);
  const insert = db.prepare(
    "INSERT INTO person_invite_contacts(person_id,email,source) VALUES (?,?,?)"
  );
  for (const contact of contacts) insert.run(personId, contact.email, contact.source);
}
function applyItem({ db: database, binding, item }) {
  const db = raw(database);
  return withOrigin(db, "remote", () => {
    const existing = db
      .prepare("SELECT rowid AS id, account_id FROM people WHERE id=?")
      .get(item.id);
    if (existing && existing.account_id !== binding.account_id)
      throw new Error("outside_bound_account");
    if (item.deleted) {
      if (existing) {
        // The same local cleanup as forget: samples, note evidence, and the
        // person row. User origin so a sample that already synced is tombstoned
        // even when this device did not press Forget.
        if (typeof database.forgetPerson === "function") {
          withOrigin(db, "user", () => {
            database.forgetPerson(item.id);
          });
        } else {
          db.prepare(
            "UPDATE people SET deleted_at=COALESCE(deleted_at, CURRENT_TIMESTAMP) WHERE id=?"
          ).run(item.id);
        }
        db.prepare("UPDATE sync_membership SET local_id=-rowid WHERE entity=? AND item_id=?").run(
          ENTITY,
          item.id
        );
      }
    } else {
      const name =
        typeof item.fields.display_name === "string" ? item.fields.display_name.trim() : "";
      if (!name || name.length > 200 || !isUuid(item.id)) throw new Error("invalid_person_fields");
      const contacts = readContacts(item.fields);
      let localId = existing?.id;
      if (existing) {
        db.prepare(
          "UPDATE people SET display_name=?, account_id=?, deleted_at=NULL, updated_at=CURRENT_TIMESTAMP WHERE id=?"
        ).run(name, binding.account_id, item.id);
      } else {
        const inserted = db
          .prepare("INSERT INTO people(id, display_name, account_id) VALUES (?,?,?)")
          .run(item.id, name, binding.account_id);
        localId = Number(inserted.lastInsertRowid);
      }
      replaceContacts(db, item.id, contacts);
      addMembership(db, ENTITY, localId, item.id, binding.library_id);
    }
    db.prepare("DELETE FROM sync_inbox WHERE item_id=?").run(item.id);
    return { applied: true };
  });
}
function capturePending(database) {
  const db = raw(database);
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='people'").get()) return;
  const binding = db.prepare("SELECT * FROM sync_binding WHERE state='active'").get();
  if (!binding) return;
  const rows = db
    .prepare(
      `SELECT rowid AS local_id, id FROM people
       WHERE deleted_at IS NULL AND account_id IS ?
         AND NOT EXISTS (SELECT 1 FROM sync_membership m WHERE m.entity='person' AND m.item_id=people.id)`
    )
    .all(binding.account_id);
  for (const row of rows) {
    addMembership(db, ENTITY, row.local_id, row.id, binding.library_id);
    markDirty(db, ENTITY, row.id);
  }
}
function installTriggers(db) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='people'").get()) return;
  const owned = "NEW.account_id IS (SELECT account_id FROM sync_binding WHERE state='active')";
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS sync_person_insert AFTER INSERT ON people
    WHEN sync_origin()='user' AND NEW.deleted_at IS NULL AND ${owned}
    BEGIN
      INSERT OR IGNORE INTO sync_membership(entity,local_id,item_id,library_id)
        SELECT 'person', NEW.rowid, NEW.id, library_id FROM sync_binding WHERE state='active';
      INSERT INTO sync_dirty(entity,item_id)
        SELECT 'person', NEW.id WHERE EXISTS (SELECT 1 FROM sync_binding WHERE state='active')
        ON CONFLICT(entity,item_id) DO UPDATE SET generation=generation+1, deleted=0;
    END;
    CREATE TRIGGER IF NOT EXISTS sync_person_rename AFTER UPDATE OF display_name ON people
    WHEN sync_origin()='user' AND NEW.deleted_at IS NULL AND ${owned}
      AND NEW.display_name IS NOT OLD.display_name
    BEGIN
      INSERT OR IGNORE INTO sync_membership(entity,local_id,item_id,library_id)
        SELECT 'person', NEW.rowid, NEW.id, library_id FROM sync_binding WHERE state='active';
      INSERT INTO sync_dirty(entity,item_id)
        SELECT 'person', NEW.id FROM sync_membership WHERE entity='person' AND item_id=NEW.id
        ON CONFLICT(entity,item_id) DO UPDATE SET generation=generation+1, deleted=0;
    END;
    CREATE TRIGGER IF NOT EXISTS sync_person_forget AFTER UPDATE OF deleted_at ON people
    WHEN sync_origin()='user' AND NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL
      AND EXISTS (SELECT 1 FROM sync_membership WHERE entity='person' AND item_id=NEW.id)
    BEGIN
      INSERT INTO sync_dirty(entity,item_id,deleted)
        VALUES ('person', NEW.id, 1)
        ON CONFLICT(entity,item_id) DO UPDATE SET generation=generation+1, deleted=1, held_reason=NULL;
      UPDATE sync_membership SET local_id=-rowid WHERE entity='person' AND item_id=NEW.id;
    END;
  `);
  for (const op of ["INSERT", "UPDATE", "DELETE"]) {
    const personId = op === "DELETE" ? "OLD.person_id" : "NEW.person_id";
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS sync_person_contact_${op.toLowerCase()} AFTER ${op} ON person_invite_contacts
      WHEN sync_origin()='user'
        AND EXISTS (SELECT 1 FROM sync_membership WHERE entity='person' AND item_id=${personId})
      BEGIN
        INSERT INTO sync_dirty(entity,item_id)
          SELECT 'person', ${personId}
          WHERE EXISTS (SELECT 1 FROM people WHERE id=${personId} AND deleted_at IS NULL)
          ON CONFLICT(entity,item_id) DO UPDATE SET generation=generation+1, deleted=0;
      END;
    `);
  }
}

module.exports = {
  FIELDS,
  plural: "people",
  readRow,
  toFields,
  applyItem,
  capturePending,
  installTriggers,
  placeholder: (id) => ({ display_name: id, invite_contacts: [] }),
};

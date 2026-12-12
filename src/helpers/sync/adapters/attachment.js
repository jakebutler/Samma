const { isUuid, uuidv5 } = require("../ids");
const { withOrigin, markDirty } = require("../journal");
const { rawDb, inbox } = require("./folder");

const FIELDS = ["note", "ref", "hash", "size", "mime", "origin_device"];
const MAX_SIZE = 50 * 1024 * 1024;
const MIMES = ["image/png", "image/jpeg", "image/gif", "image/webp"];
const validHash = (hash) => typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash);
function validEntry({ hash, size, mime }) {
  return (
    validHash(hash) &&
    Number.isSafeInteger(size) &&
    size > 0 &&
    size <= MAX_SIZE &&
    MIMES.includes(mime)
  );
}
function validate(fields) {
  if (
    !validEntry(fields) ||
    !isUuid(fields.note) ||
    !isUuid(fields.origin_device) ||
    typeof fields.ref !== "string" ||
    !fields.ref ||
    fields.ref.includes("\0") ||
    Buffer.byteLength(JSON.stringify(fields.ref)) > 65536
  )
    throw new Error("invalid_attachment_fields");
}

// Manifest rows have a composite key. Allocate a separate stable membership
// number so deleting a ref cannot recycle a rowid with a request still in flight.
function enroll(db, id, libraryId) {
  db.prepare(
    `INSERT OR IGNORE INTO sync_membership(entity,local_id,item_id,library_id)
    SELECT 'attachment',coalesce(max(local_id),0)+1,?,? FROM sync_membership WHERE entity='attachment'`
  ).run(id, libraryId);
}
function readRow(database, id) {
  return rawDb(database)
    .prepare(
      `SELECT a.*,a.note_id AS note,m.local_id AS id,n.space_id,n.deleted_at
    FROM sync_note_attachments a JOIN notes n ON n.client_note_id=a.note_id
    JOIN sync_binding b JOIN sync_membership m ON m.entity='attachment' AND m.library_id=b.library_id AND m.item_id=a.item_id
    JOIN sync_membership p ON p.entity='note' AND p.library_id=b.library_id AND p.item_id=a.note_id AND p.local_id=n.id
    WHERE a.item_id=?`
    )
    .get(id);
}
function toFields(database, row) {
  return Object.fromEntries(FIELDS.map((key) => [key, row[key]]));
}
function ownedNote(db, noteId) {
  return db
    .prepare(
      `SELECT n.id,n.client_note_id,n.deleted_at,b.library_id,b.device_id
    FROM notes n JOIN sync_binding b JOIN sync_membership m ON m.entity='note'
    AND m.item_id=n.client_note_id AND m.local_id=n.id AND m.library_id=b.library_id
    JOIN spaces p ON p.id=n.space_id AND p.kind='private' AND p.deleted_at IS NULL AND p.account_id IS b.account_id
    WHERE b.state='active' AND (n.account_id IS NULL OR n.account_id IS b.account_id) AND ${typeof noteId === "number" ? "n.id" : "n.client_note_id"}=?`
    )
    .get(noteId);
}
function store(db, note, id, fields) {
  validate(fields);
  enroll(db, id, note.library_id);
  db.prepare(
    `INSERT INTO sync_note_attachments(item_id,note_id,ref,hash,size,mime,origin_device)
    VALUES(?,?,?,?,?,?,?) ON CONFLICT(item_id) DO UPDATE SET
    hash=excluded.hash,size=excluded.size,mime=excluded.mime,origin_device=excluded.origin_device`
  ).run(id, fields.note, fields.ref, fields.hash, fields.size, fields.mime, fields.origin_device);
}
function record(db, note, entries) {
  const previous = new Map(
    db
      .prepare("SELECT * FROM sync_note_attachments WHERE note_id=?")
      .all(note.client_note_id)
      .map((row) => [row.ref, row])
  );
  for (const entry of entries) {
    const old = previous.get(entry.ref);
    previous.delete(entry.ref);
    if (old?.hash === entry.hash && old.mime === entry.mime) {
      // A package rediscovered after a partial export can supply the file
      // that was missing at restore, without editing an acknowledged ref.
      db.prepare(
        `UPDATE sync_dirty SET held_reason=NULL WHERE entity='attachment' AND item_id=?
        AND held_reason='attachment_missing' AND EXISTS (SELECT 1 FROM sync_attachments
          WHERE hash=? AND local_path IS NOT NULL AND error IS NULL)`
      ).run(old.item_id, entry.hash);
      continue;
    }
    let id = old?.item_id || uuidv5(note.library_id, note.client_note_id + ":" + entry.ref);
    // A committed or ambiguous delete permanently owns its id (§6.2).
    while (
      db
        .prepare(
          `SELECT 1 FROM sync_shadow WHERE entity='attachment' AND item_id=? AND deleted
      UNION ALL SELECT 1 FROM sync_ops o,json_each(o.request_bytes) i WHERE o.state<>'done'
      AND json_extract(i.value,'$.op')='delete' AND json_extract(i.value,'$.id')=?`
        )
        .get(id, id)
    )
      id = uuidv5(note.library_id, "reentry:" + id);
    store(db, note, id, { ...entry, note: note.client_note_id, origin_device: note.device_id });
    markDirty(db, "attachment", id);
  }
  for (const old of previous.values()) {
    markDirty(db, "attachment", old.item_id, true);
    db.prepare("DELETE FROM sync_note_attachments WHERE item_id=?").run(old.item_id);
  }
}
function applyItem({ db: database, binding, item }) {
  const db = rawDb(database);
  return withOrigin(db, "remote", () => {
    if (item.deleted) {
      db.prepare("DELETE FROM sync_note_attachments WHERE item_id=?").run(item.id);
      enroll(db, item.id, binding.library_id);
    } else {
      const f = item.fields;
      validate(f);
      const note = ownedNote(db, f.note);
      if (!note) {
        if (
          !db.prepare("SELECT 1 FROM sync_evicted WHERE entity='note' AND item_id=?").get(f.note)
        ) {
          inbox(db, item, "missing_parent", [f.note]);
          return { applied: false };
        }
      } else {
        const existing = db
          .prepare("SELECT * FROM sync_note_attachments WHERE item_id=?")
          .get(item.id);
        if (existing && (existing.ref !== f.ref || existing.note_id !== f.note))
          throw new Error("invalid_attachment_identity");
        store(db, note, item.id, f);
        db.prepare(
          `INSERT OR IGNORE INTO sync_attachments(hash,size,mime,state) VALUES (?,?,?,'missing')`
        ).run(f.hash, f.size, f.mime);
        if (note.deleted_at) markDirty(db, "attachment", item.id, true);
      }
    }
    db.prepare("DELETE FROM sync_inbox WHERE item_id=?").run(item.id);
    return { applied: true };
  });
}
module.exports = {
  FIELDS,
  MAX_SIZE,
  MIMES,
  validHash,
  validEntry,
  validate,
  ownedNote,
  readRow,
  toFields,
  record,
  applyItem,
};

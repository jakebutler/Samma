const { withOrigin, addMembership } = require("../journal");
const folder = require("./folder");
const editions = require("./transcriptEdition");
const { hashJson } = require("../canonicalJson");
const { readPeoplePresentField } = require("../../peoplePresent.js");
const SUMMARY = [
  "enhanced_content",
  "enhancement_prompt",
  "enhancement_template_id",
  "enhanced_at_content_hash",
];
const DIRECT = [
  "title",
  "note_type",
  "participants",
  "people_present",
  "calendar_event_id",
  "meeting_type",
  "audio_duration_seconds",
  "created_at",
];
const JSON_FIELDS = new Set(["participants", "people_present"]);
const FIELDS = [...DIRECT, "body", "folder_id", "summary", "transcript_edition"];
function readRow(database, id) {
  return folder.rawDb(database).prepare("SELECT * FROM notes WHERE client_note_id=?").get(id);
}
function toFields(database, row, previewLibrary) {
  if (!row) return {};
  const fields = { body: row.content };
  const edition = editions.current(folder.rawDb(database), row.client_note_id);
  if (edition) fields.transcript_edition = edition;
  else if (previewLibrary && row.transcript && !editions.live(folder.rawDb(database), row.id)) {
    // Before import there is no membership yet. Compare the future pointer
    // without enrolling the note or storing any bytes during the preview.
    try {
      const segments = editions.segmentsForSync(row.transcript);
      if (segments.length)
        fields.transcript_edition = editions.editionId(
          previewLibrary,
          row.client_note_id,
          hashJson(segments)
        );
    } catch (error) {
      // Capture will hold this note for repair. Don't block setup for the library.
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  for (const key of DIRECT)
    if (row[key] != null) fields[key] = JSON_FIELDS.has(key) ? JSON.parse(row[key]) : row[key];
  if (row.folder_id != null) {
    const parent = folder
      .rawDb(database)
      .prepare("SELECT client_folder_id FROM folders WHERE id=?")
      .get(row.folder_id);
    if (parent) fields.folder_id = parent.client_folder_id;
  }
  if (row.folder_id == null) {
    const deferred = folder.deferredParent(folder.rawDb(database), "note", row.client_note_id);
    if (deferred) fields.folder_id = deferred;
  }
  if (SUMMARY.some((key) => row[key] != null))
    fields.summary = Object.fromEntries(SUMMARY.map((key) => [key, row[key] ?? null]));
  return fields;
}
function applyItem({ db: database, binding, item, now }) {
  const db = folder.rawDb(database);
  return withOrigin(db, "remote", () => {
    const row = readRow(db, item.id);
    folder.ensureOwned(db, binding, "note", row, item.id);
    if (item.deleted) {
      if (row)
        db.prepare("UPDATE notes SET deleted_at=?,account_id=? WHERE id=?").run(
          now(),
          binding.account_id,
          row.id
        );
      else {
        const inserted = db
          .prepare(
            "INSERT INTO notes(title,content,client_note_id,deleted_at,space_id,account_id,created_at,updated_at) VALUES ('Deleted note','',?,?,?,?,?,?)"
          )
          .run(item.id, now(), binding.space_id, binding.account_id, now(), now());
        addMembership(db, "note", Number(inserted.lastInsertRowid), item.id, binding.library_id);
      }
      db.prepare("DELETE FROM sync_deferred_links WHERE entity='note' AND item_id=?").run(item.id);
      db.prepare("DELETE FROM sync_inbox WHERE item_id=?").run(item.id);
      return { applied: true };
    }
    const fields = item.fields;
    if (
      typeof fields.title !== "string" ||
      typeof fields.body !== "string" ||
      (fields.participants != null && !Array.isArray(fields.participants)) ||
      (fields.people_present != null && !Array.isArray(fields.people_present)) ||
      (fields.summary != null &&
        (typeof fields.summary !== "object" || Array.isArray(fields.summary)))
    ) {
      throw new Error("invalid_note_fields");
    }
    const peoplePresent = readPeoplePresentField(fields.people_present ?? null);
    const candidate = fields.folder_id ? folder.ownedParent(db, binding, fields.folder_id) : null;
    const parent = candidate?.space_id === (row?.space_id ?? binding.space_id) ? candidate : null;
    folder.setDeferred(
      db,
      "note",
      item.id,
      "folder_id",
      parent && !parent.deleted_at ? null : fields.folder_id
    );
    const columns = [
      "account_id",
      "title",
      "content",
      "note_type",
      "folder_id",
      "participants",
      "people_present",
      "calendar_event_id",
      "meeting_type",
      "audio_duration_seconds",
      "created_at",
      ...SUMMARY,
    ];
    const values = [
      binding.account_id,
      fields.title,
      fields.body,
      fields.note_type ?? "personal",
      parent?.deleted_at ? null : (parent?.id ?? null),
      fields.participants == null ? null : JSON.stringify(fields.participants),
      peoplePresent == null ? null : JSON.stringify(peoplePresent),
      fields.calendar_event_id ?? null,
      fields.meeting_type ?? null,
      fields.audio_duration_seconds ?? null,
      fields.created_at ?? now(),
      ...SUMMARY.map((key) => fields.summary?.[key] ?? null),
    ];
    let localId = row?.id;
    if (row)
      db.prepare(
        `UPDATE notes SET ${columns.map((key) => `${key}=?`).join(",")},deleted_at=NULL WHERE id=?`
      ).run(...values, row.id);
    else {
      const inserted = db
        .prepare(
          `INSERT INTO notes (${columns.join(",")},space_id,client_note_id,updated_at) VALUES (${columns.map(() => "?").join(",")},?,?,?)`
        )
        .run(...values, binding.space_id, item.id, now());
      localId = Number(inserted.lastInsertRowid);
      addMembership(db, "note", localId, item.id, binding.library_id);
    }
    const waiting = editions.applyPointer(db, item.id, localId, fields.transcript_edition ?? null);
    db.prepare("DELETE FROM sync_inbox WHERE item_id=?").run(item.id);
    if (waiting) {
      // Other fields are already visible. Retry only the pointer against the
      // latest shadow after the recording stops, even across a restart.
      folder.inbox(
        db,
        {
          id: item.id,
          entity: item.entity,
          seq: item.seq,
          _recordingBase: waiting.previous,
        },
        "recording_in_progress"
      );
    }
    return { applied: true };
  });
}
module.exports = { FIELDS, SUMMARY, readRow, toFields, applyItem };

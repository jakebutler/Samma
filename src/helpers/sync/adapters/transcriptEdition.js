const { withTranscriptSegmentIds } = require("../../../utils/transcriptSegmentIds");
const { canonicalJson, sha256 } = require("../canonicalJson");
const { uuidv5, isUuid } = require("../ids");
const { addMembership, markDirty, withOrigin } = require("../journal");
const { storeBlob, isBlob, decodeFields } = require("../blobs");

const ENTITY = "transcript_edition";
const SUPPORTED_TRANSCRIPT_FORMAT = 2;
const BIOMETRIC_KEY = /embedding|evidence|profile[_-]?ids?$|^source_file$/i;
const FIELDS = [
  "note_id",
  "blob",
  "format_version",
  "speaker_labels",
  "parent_edition",
  "created_by_device",
];
const editionId = (library, note, hash) => uuidv5(library, note + ":" + hash);

// Live state belongs to this main process and connection. Session ids keep
// overlapping stop/start and stale stop calls from unlocking another recording.
const recordings = new WeakMap();
function recordingStarted(database, sessionId, noteId) {
  const db = database?.db || database;
  if (!db || !Number.isSafeInteger(noteId)) return;
  if (!recordings.has(db)) recordings.set(db, new Map());
  recordings.get(db).set(sessionId, noteId);
}
function live(db, noteId) {
  return [...(recordings.get(db)?.values() || [])].includes(noteId);
}
// If a note vanishes during capture, the renderer rescues just this
// session's speech into a new Private note before the next autosave.
function recordingMoved(database, from, to) {
  const sessions = recordings.get(database.db || database);
  if (!sessions) return;
  for (const [sessionId, noteId] of sessions) if (noteId === from) sessions.set(sessionId, to);
}
function recordingEnded(database, sessionId) {
  const db = database?.db || database;
  const sessions = recordings.get(db);
  const noteId = sessions?.get(sessionId);
  if (!sessions?.delete(sessionId) || !db.open || live(db, noteId)) return;
  if (!capturePending(db, noteId)) return;
  // Even a cancelled session with no new words can be holding a remote pointer.
  const pending = db
    .prepare(
      `SELECT m.item_id FROM sync_membership m JOIN sync_inbox i USING(item_id)
    WHERE m.entity='note' AND m.local_id=? AND i.reason='recording_in_progress'`
    )
    .get(noteId);
  if (pending) markDirty(db, "note", pending.item_id);
}

// Format 1 drops personId. Format 2 keeps a UUID personId. Both drop
// embeddings, evidence, suggestedProfileId and local profile ids.
// A reader parks a newer format instead of applying or wiping it.
// Old plain-text stop fallbacks represent one segment with no speaker or time.
function dropTranscriptKey(key, value, formatVersion) {
  if (typeof key !== "string" || !key) return false;
  if (BIOMETRIC_KEY.test(key)) return true;
  if (!/^personId$/i.test(key)) return false;
  return formatVersion < 2 || !isUuid(value);
}
function transcriptFormatDecision(formatVersion, supported = SUPPORTED_TRANSCRIPT_FORMAT) {
  if (formatVersion === 1) return "apply";
  if (formatVersion === 2 && supported >= 2) return "apply";
  if (Number.isInteger(formatVersion) && formatVersion > supported) return "park";
  return "invalid";
}
function segmentsForSync(raw, formatVersion = SUPPORTED_TRANSCRIPT_FORMAT) {
  if (raw == null || raw === "") return [];
  if (typeof raw !== "string") throw new SyntaxError("invalid_transcript");
  if (!raw.trim()) return [];
  if (!raw.trimStart().startsWith("[")) return withTranscriptSegmentIds([{ text: raw }]);
  const segments = JSON.parse(raw, (key, value) =>
    dropTranscriptKey(key, value, formatVersion) ? undefined : value
  );
  if (!Array.isArray(segments) || segments.some((s) => !s || typeof s.text !== "string"))
    throw new SyntaxError("invalid_transcript");
  return withTranscriptSegmentIds(segments);
}
function speakerLabels(segments) {
  const labels = Object.create(null);
  for (const { speaker, speakerName } of segments)
    if (typeof speaker === "string" && typeof speakerName === "string" && speakerName)
      labels[speaker] = speakerName;
  return labels;
}

function readRow(database, id) {
  return (database.db || database)
    .prepare("SELECT * FROM sync_transcript_editions WHERE item_id=?")
    .get(id);
}
function toFields(_db, row) {
  return JSON.parse(row.fields);
}
function insert(db, binding, id, fields) {
  const result = db
    .prepare("INSERT INTO sync_transcript_editions(item_id,note_id,fields) VALUES (?,?,?)")
    .run(id, fields.note_id, JSON.stringify(fields));
  addMembership(db, ENTITY, Number(result.lastInsertRowid), id, binding.library_id);
}
function create(db, binding, noteId, segments, parent) {
  const bytes = Buffer.from(canonicalJson(segments));
  const hash = sha256(bytes);
  const id = editionId(binding.library_id, noteId, hash);
  if (id === parent) return id;
  // A revert points back to the original edition, including its original parent.
  if (!readRow(db, id)) {
    insert(db, binding, id, {
      note_id: noteId,
      blob: storeBlob(db, bytes, hash),
      format_version: SUPPORTED_TRANSCRIPT_FORMAT,
      speaker_labels: speakerLabels(segments),
      parent_edition: parent,
      created_by_device: binding.device_id,
    });
    markDirty(db, ENTITY, id);
  }
  return id;
}

function capturePending(database, localId = null) {
  const db = database.db || database;
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='sync_transcript_editions'").get())
    return;
  const binding = db.prepare("SELECT * FROM sync_binding WHERE state='active'").get();
  if (!binding) return;
  db.transaction(() => {
    const pending = db
      .prepare(
        `SELECT m.item_id,m.local_id,m.transcript_edition
      FROM sync_membership m JOIN notes n ON m.local_id=n.id AND m.item_id=n.client_note_id
      JOIN spaces p ON p.id=n.space_id
      WHERE m.entity='note' AND m.library_id=? AND m.transcript_dirty AND n.deleted_at IS NULL
        AND p.kind='private' AND p.deleted_at IS NULL AND p.account_id IS ?
        AND (n.account_id IS NULL OR n.account_id IS ?) AND (? IS NULL OR n.id=?)`
      )
      .all(binding.library_id, binding.account_id, binding.account_id, localId, localId);
    for (const row of pending) {
      if (live(db, row.local_id)) continue;
      const raw = db
        .prepare("SELECT transcript FROM notes WHERE id=?")
        .get(row.local_id).transcript;
      let id = null;
      try {
        const segments = segmentsForSync(raw);
        if (segments.length || row.transcript_edition)
          id = create(db, binding, row.item_id, segments, row.transcript_edition);
      } catch (error) {
        if (!(error instanceof SyntaxError) && error.message !== "blob_too_large") throw error;
        // Keep the previous edition and surface a recoverable outbound hold.
        markDirty(db, "note", row.item_id);
        db.prepare("UPDATE sync_dirty SET held_reason=? WHERE entity='note' AND item_id=?").run(
          error instanceof SyntaxError ? "invalid_local_fields" : error.message,
          row.item_id
        );
        db.prepare(
          "UPDATE sync_membership SET transcript_dirty=0 WHERE entity='note' AND item_id=?"
        ).run(row.item_id);
        continue;
      }
      db.prepare(
        "UPDATE sync_membership SET transcript_dirty=0,transcript_edition=? WHERE entity='note' AND item_id=?"
      ).run(id, row.item_id);
      if (id !== row.transcript_edition) markDirty(db, "note", row.item_id);
    }
  })();
  return true;
}

function current(db, noteId) {
  return (
    db
      .prepare("SELECT transcript_edition FROM sync_membership WHERE entity='note' AND item_id=?")
      .get(noteId)?.transcript_edition ?? null
  );
}
function owned(db, noteId) {
  return db
    .prepare(
      `SELECT n.id FROM sync_membership m JOIN sync_binding b USING(library_id)
    JOIN notes n ON n.id=m.local_id AND n.client_note_id=m.item_id
    JOIN spaces p ON p.id=n.space_id
    WHERE b.state='active' AND m.entity='note' AND m.item_id=? AND n.deleted_at IS NULL
      AND p.kind='private' AND p.deleted_at IS NULL AND p.account_id IS b.account_id
      AND (n.account_id IS NULL OR n.account_id IS b.account_id)`
    )
    .get(noteId);
}
function cancelUnsent(db, row) {
  db.prepare("DELETE FROM sync_dirty WHERE entity=? AND item_id=?").run(ENTITY, row.item_id);
  db.prepare("DELETE FROM sync_membership WHERE entity=? AND item_id=?").run(ENTITY, row.item_id);
  db.prepare("DELETE FROM sync_transcript_editions WHERE id=?").run(row.id);
  db.prepare(
    `UPDATE sync_membership SET transcript_edition=NULL,transcript_dirty=1
    WHERE entity='note' AND item_id=? AND transcript_edition=?`
  ).run(row.note_id, row.item_id);
}

// A third Mac may first see the note several corrections after the fork.
// Walk the current ancestry so that a later rename cannot hide the other branch.
// UNION also bounds the walk if a malformed library contains a cycle.
function variantDevice(db, localId) {
  const member = db
    .prepare(
      `SELECT item_id,transcript_edition FROM sync_membership
    WHERE entity='note' AND local_id=?`
    )
    .get(localId);
  if (!member?.transcript_edition || !owned(db, member.item_id)) return null;
  return (
    db
      .prepare(
        `WITH RECURSIVE lineage(item_id,note_id,parent,device) AS (
      SELECT item_id,note_id,json_extract(fields,'$.parent_edition'),json_extract(fields,'$.created_by_device')
        FROM sync_transcript_editions WHERE item_id=?
      UNION
      SELECT e.item_id,e.note_id,json_extract(e.fields,'$.parent_edition'),json_extract(e.fields,'$.created_by_device')
        FROM sync_transcript_editions e JOIN lineage l ON e.item_id=l.parent AND e.note_id=l.note_id
    )
    SELECT json_extract(other.fields,'$.created_by_device') AS device
    FROM lineage l JOIN sync_transcript_editions other USING(note_id)
    JOIN sync_shadow s ON s.item_id=other.item_id AND s.entity='transcript_edition' AND NOT s.deleted
    WHERE other.item_id<>l.item_id AND json_extract(other.fields,'$.parent_edition') IS l.parent
      AND json_extract(other.fields,'$.created_by_device')<>l.device
    ORDER BY s.seq DESC LIMIT 1`
      )
      .get(member.transcript_edition)?.device ?? null
  );
}
function content(db, noteId, id) {
  const row = readRow(db, id);
  if (!row || row.note_id !== noteId) throw new Error("missing_transcript_edition");
  const { blob } = toFields(db, row);
  return decodeFields(db, { blob }).blob;
}
function applyPointer(db, noteId, localId, id) {
  if (id !== null && !isUuid(id)) throw new Error("invalid_transcript_pointer");
  const previous = current(db, noteId);
  if (previous === id) return;
  if (live(db, localId)) return { previous };
  const transcript = id ? canonicalJson(content(db, noteId, id)) : null;
  db.prepare("UPDATE notes SET transcript=? WHERE id=?").run(transcript, localId);
  db.prepare(
    "UPDATE sync_membership SET transcript_edition=?,transcript_dirty=0 WHERE entity='note' AND item_id=?"
  ).run(id, noteId);
}

// A body variant is a different note. Its transcript must also have that
// identity, otherwise it would be lost on deletion of the source note.
function copyPointer(db, binding, source, target, id) {
  return create(db, binding, target, content(db, source, id), null);
}

function retire(db, noteId) {
  for (const { item_id } of db
    .prepare("SELECT item_id FROM sync_transcript_editions WHERE note_id=?")
    .all(noteId))
    markDirty(db, ENTITY, item_id, true);
}
function applyItem({ db: database, binding, item, wireFields }) {
  const db = database.db || database;
  return withOrigin(db, "remote", () => {
    const existing = readRow(db, item.id);
    if (item.deleted) {
      db.prepare("DELETE FROM sync_transcript_editions WHERE item_id=?").run(item.id);
      // New readers may only ever see the tombstone. Keep the negative
      // membership for inventory and restore without recreating its contents.
      db.prepare(
        `INSERT INTO sync_membership(entity,item_id,library_id,local_id)
        VALUES (?,?,?,-(SELECT coalesce(max(rowid),0)+1 FROM sync_membership))
        ON CONFLICT(entity,item_id,library_id) DO UPDATE SET local_id=-rowid`
      ).run(ENTITY, item.id, binding.library_id);
    } else {
      const fields = item.fields;
      const ref = wireFields?.blob;
      if (FIELDS.some((field) => item.field_revs?.[field] > item.lifecycle_rev))
        throw new Error("immutable_transcript_edition");
      const formatDecision = transcriptFormatDecision(fields.format_version);
      if (formatDecision === "park") throw new Error("unsupported_transcript_format");
      if (
        formatDecision !== "apply" ||
        !isBlob(ref) ||
        !isUuid(fields.note_id) ||
        !isUuid(fields.created_by_device) ||
        !(fields.parent_edition === null || isUuid(fields.parent_edition)) ||
        fields.parent_edition === item.id ||
        editionId(binding.library_id, fields.note_id, ref.$blob) !== item.id ||
        !Array.isArray(fields.blob) ||
        sha256(
          canonicalJson(segmentsForSync(JSON.stringify(fields.blob), fields.format_version))
        ) !== ref.$blob ||
        canonicalJson(speakerLabels(fields.blob)) !== canonicalJson(fields.speaker_labels)
      )
        throw new Error("invalid_transcript_edition");
      const saved = Object.fromEntries(
        FIELDS.map((key) => [key, key === "blob" ? ref : fields[key]])
      );
      if (!existing) insert(db, binding, item.id, saved);
      else if (canonicalJson(saved) !== canonicalJson(toFields(db, existing))) {
        // Concurrent creates of identical bytes may disagree on provenance.
        // Only the first server create chooses it. Never patch an edition.
        if (
          db
            .prepare("SELECT 1 FROM sync_shadow WHERE entity=? AND item_id=? AND lifecycle_rev>0")
            .get(ENTITY, item.id)
        )
          throw new Error("immutable_transcript_edition");
        db.prepare("UPDATE sync_transcript_editions SET fields=? WHERE item_id=?").run(
          JSON.stringify(saved),
          item.id
        );
      }
      if (
        db
          .prepare("SELECT 1 FROM sync_shadow WHERE entity='note' AND item_id=? AND deleted")
          .get(fields.note_id)
      )
        markDirty(db, ENTITY, item.id, true);
    }
    db.prepare("DELETE FROM sync_inbox WHERE item_id=?").run(item.id);
    return { applied: true, noteId: item.fields.note_id ?? existing?.note_id };
  });
}

module.exports = {
  FIELDS,
  readRow,
  toFields,
  applyItem,
  editionId,
  current,
  applyPointer,
  copyPointer,
  retire,
  capturePending,
  live,
  recordingStarted,
  recordingEnded,
  recordingMoved,
  SUPPORTED_TRANSCRIPT_FORMAT,
  transcriptFormatDecision,
  segmentsForSync,
  owned,
  cancelUnsent,
  variantDevice,
  plural: "transcriptEditions",
  immutable: true,
  placeholder: () => ({}),
};

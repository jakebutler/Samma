const test = require("node:test");
const assert = require("node:assert/strict");

const { createDb } = require("./harness/db.js");
const { recordsFromSegmentEmbeddings } = require("../../src/helpers/voiceEvidence");
const { adapters } = require("../../src/helpers/sync/adapters");
const noteAdapter = require("../../src/helpers/sync/adapters/note");
const { EMBEDDING_VERSION } = require("../../src/constants/speakerDetection.json");

function evidenceFor(noteId, sessionId, segments) {
  return recordsFromSegmentEmbeddings({
    noteId,
    sessionId,
    segments,
    idFor: (() => {
      let n = 0;
      return () => `evidence-${noteId}-${++n}`;
    })(),
  });
}

function segment(speaker, start, end, value) {
  return { speaker, start, end, embedding: new Float32Array([value, value]) };
}

test("voice evidence is stored per segment and omitted from sync payloads", (t) => {
  const db = createDb(t);
  if (!db) return;
  const note = db.saveNote("Standup", "", "meeting", null, 30, null, null, "[]").note;
  const records = evidenceFor(note.id, "diar-1", [
    segment("raw_a", 0, 2, 0.2),
    segment("raw_b", 2, 5, 0.8),
  ]);
  const saved = db.replaceVoiceEvidence(note.id, "diar-1", records);
  assert.equal(saved.success, true);
  assert.equal(saved.count, 2);

  const rows = db.listMatchableVoiceEvidence(note.id);
  assert.deepEqual(
    rows.map((row) => [row.id, row.session_id, row.cluster_id, row.start_ms, row.end_ms]),
    records.map((record) => [record.id, "diar-1", record.clusterId, record.startMs, record.endMs])
  );
  assert.equal(rows[0].embedding_version, EMBEDDING_VERSION);
  assert.equal(rows[0].embedding.length, 8);
  assert.equal(rows[0].source, "upload");
  assert.equal(rows[0].anchor_ms, null);

  const meeting = evidenceFor(note.id, "diar-1", [segment("raw_a", 60, 64, 0.2)]).map((record) => ({
    ...record,
    anchorMs: 1_792_414_000_000,
    source: "system",
  }));
  db.replaceVoiceEvidence(note.id, "diar-1", meeting);
  const [meetingRow] = db.listVoiceEvidence(note.id);
  assert.equal(meetingRow.anchor_ms, 1_792_414_000_000);
  assert.equal(meetingRow.source, "system");
  assert.equal(meetingRow.start_ms, 60000);
  assert.equal(adapters.voice_evidence, undefined);

  const fields = noteAdapter.toFields(db, db.getNote(note.id));
  const payload = JSON.stringify(fields);
  assert.equal(payload.includes(records[0].id), false);
  assert.equal(payload.includes("raw_a"), false);
  assert.equal(fields.format_version, undefined);
});

test("a soft-deleted note's evidence is not matchable, and a purge removes it", (t) => {
  const db = createDb(t);
  if (!db) return;
  const note = db.saveNote("Standup", "", "meeting", null, 30, null, null, "[]").note;
  db.replaceVoiceEvidence(
    note.id,
    "diar-1",
    evidenceFor(note.id, "diar-1", [segment("raw_a", 0, 2, 1)])
  );
  db.db.prepare("UPDATE notes SET cloud_id = ? WHERE id = ?").run("cloud-note", note.id);

  assert.equal(db.deleteNote(note.id).success, true);
  assert.ok(db.getNote(note.id).deleted_at);
  assert.equal(db.listMatchableVoiceEvidence(note.id).length, 0);
  assert.equal(db.listVoiceEvidence(note.id).length, 1, "undelete still has the row");

  db.db.prepare("UPDATE notes SET deleted_at = NULL WHERE id = ?").run(note.id);
  assert.equal(db.listMatchableVoiceEvidence(note.id).length, 1);

  db.db.prepare("UPDATE notes SET deleted_at = ? WHERE id = ?").run("2026-01-01", note.id);
  assert.equal(db._hardDeleteNote(note.id).success, true);
  assert.equal(
    db.db.prepare("SELECT COUNT(*) AS n FROM voice_evidence WHERE note_id = ?").get(note.id).n,
    0
  );
});

test("a note that never synced is purged with its evidence on delete", (t) => {
  const db = createDb(t);
  if (!db) return;
  const note = db.saveNote("Local", "", "meeting", null, 10, null, null, "[]").note;
  db.replaceVoiceEvidence(
    note.id,
    "diar-1",
    evidenceFor(note.id, "diar-1", [segment("raw_a", 0, 2, 1)])
  );
  assert.equal(db.deleteNote(note.id).success, true);
  assert.equal(db.getNote(note.id), null);
  assert.equal(db.db.prepare("SELECT COUNT(*) AS n FROM voice_evidence").get().n, 0);
});

test("copying a note and rescuing a recording do not copy evidence keys", (t) => {
  const db = createDb(t);
  if (!db) return;
  const spaceId = db.getPrivateSpaceId();
  const source = db.saveNote("Standup", "notes", "meeting", null, 30, null, spaceId, "[]").note;
  const records = evidenceFor(source.id, "diar-1", [segment("raw_a", 0, 4, 0.5)]);
  db.replaceVoiceEvidence(source.id, "diar-1", records);

  const copy = db.copyNoteToSpace(source.id, spaceId);
  assert.ok(copy);
  assert.notEqual(copy.id, source.id);
  assert.equal(db.listVoiceEvidence(copy.id).length, 0);
  assert.deepEqual(
    db.listVoiceEvidence(source.id).map((row) => row.id),
    records.map((record) => record.id)
  );

  const rescued = db.saveNote(
    "Rescue",
    "",
    "meeting",
    null,
    null,
    null,
    spaceId,
    "[]",
    source.id
  ).note;
  assert.notEqual(rescued.id, source.id);
  assert.equal(db.listVoiceEvidence(rescued.id).length, 0);
  assert.equal(db.listVoiceEvidence(source.id).length, 1);
});

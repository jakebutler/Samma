const { isUuid } = require("../ids");
const { addMembership, markDirty, withOrigin } = require("../journal");
const { pauseVoiceSampleSync, voiceSamplesEnabled } = require("../policy");
const {
  CORRECTION_UNDO_MS,
  EMBEDDING_VERSION,
  embeddingFromBuffer,
  embeddingToBuffer,
} = require("../../voiceLedger");

const ENTITY = "voice_sample";
const FIELDS = [
  "person_id",
  "evidence_key",
  "embedding",
  "embedding_version",
  "polarity",
  "provenance",
  "created_at",
];
const MAX_EMBEDDING = 4096;

function raw(database) {
  return database.db || database;
}
function embeddingValues(embedding) {
  const values = embeddingFromBuffer(embedding);
  if (!values || values.length === 0) return null;
  return Array.from(values);
}
function readRow(database, id) {
  return raw(database)
    .prepare(
      `SELECT s.rowid AS id, s.id AS sample_id, s.person_id, s.evidence_key, s.embedding,
              s.embedding_version, s.polarity, s.provenance, s.created_at, s.retired_at
       FROM voice_samples s
       JOIN sync_membership m ON m.entity='voice_sample' AND m.item_id=s.id AND m.local_id=s.rowid
       WHERE m.item_id=?`
    )
    .get(id);
}
function toFields(_database, row) {
  if (!row) return {};
  const embedding = embeddingValues(row.embedding);
  const fields = {
    person_id: row.person_id,
    embedding,
    embedding_version: row.embedding_version,
    polarity: row.polarity,
    provenance: row.provenance,
    created_at: row.created_at,
  };
  if (row.evidence_key) fields.evidence_key = row.evidence_key;
  return fields;
}
function releaseVoiceHolds(db, at = Date.now()) {
  const due = db
    .prepare(
      `SELECT d.item_id, s.retired_at, s.created_at,
              COALESCE((SELECT lifecycle_rev FROM sync_shadow
                WHERE entity='voice_sample' AND item_id=d.item_id), 0) AS lifecycle_rev
       FROM sync_dirty d
       LEFT JOIN voice_samples s ON s.id=d.item_id
       WHERE d.entity='voice_sample' AND d.held_reason='undo_window'`
    )
    .all();
  for (const row of due) {
    // A create waits from created_at. A sample that already synced is
    // tombstoned from retired_at, so an older sample stays undoable.
    const retired = row.retired_at != null;
    const anchor = retired && row.lifecycle_rev > 0 ? row.retired_at : (row.created_at ?? 0);
    if (anchor + CORRECTION_UNDO_MS > at) continue;
    if ((retired || row.created_at == null) && row.lifecycle_rev === 0) {
      db.prepare("DELETE FROM sync_dirty WHERE entity='voice_sample' AND item_id=?").run(
        row.item_id
      );
      db.prepare("DELETE FROM sync_membership WHERE entity='voice_sample' AND item_id=?").run(
        row.item_id
      );
      db.prepare(
        "INSERT OR REPLACE INTO sync_cancelled_creates(entity,item_id) VALUES ('voice_sample',?)"
      ).run(row.item_id);
      continue;
    }
    db.prepare(
      "UPDATE sync_dirty SET held_reason=NULL WHERE entity='voice_sample' AND item_id=? AND held_reason='undo_window'"
    ).run(row.item_id);
  }
}
function capturePending(database, at = Date.now()) {
  const db = raw(database);
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='voice_samples'").get()) return;
  const binding = db.prepare("SELECT * FROM sync_binding WHERE state='active'").get();
  if (!binding) return;
  if (!voiceSamplesEnabled(binding)) {
    pauseVoiceSampleSync(db);
    return;
  }
  db.prepare(
    `UPDATE sync_dirty SET held_reason=NULL
     WHERE entity='voice_sample' AND held_reason='policy_paused' AND deleted=1`
  ).run();
  db.prepare(
    `UPDATE sync_dirty SET held_reason='undo_window'
     WHERE entity='voice_sample' AND held_reason='policy_paused' AND deleted=0`
  ).run();
  const rows = db
    .prepare(
      `SELECT rowid AS local_id, id, created_at, retired_at FROM voice_samples
       WHERE NOT EXISTS (
         SELECT 1 FROM sync_membership m WHERE m.entity='voice_sample' AND m.item_id=voice_samples.id
       )`
    )
    .all();
  for (const row of rows) {
    const createWindowOpen = (row.created_at ?? 0) + CORRECTION_UNDO_MS > at;
    const retireWindowOpen = row.retired_at != null && row.retired_at + CORRECTION_UNDO_MS > at;
    if (row.retired_at != null && !createWindowOpen && !retireWindowOpen) continue;
    addMembership(db, ENTITY, row.local_id, row.id, binding.library_id);
    markDirty(db, ENTITY, row.id);
  }
  releaseVoiceHolds(db, at);
}
function readEmbedding(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_EMBEDDING) return null;
  if (!value.every((sample) => typeof sample === "number" && Number.isFinite(sample))) return null;
  return embeddingToBuffer(value);
}
function applyItem({ db: database, binding, item }) {
  const db = raw(database);
  // Creates stay on the device while sample sync is off. A tombstone still
  // applies, including one for a person forgotten after sync was turned off.
  if (!voiceSamplesEnabled(binding) && !item.deleted) throw new Error("voice_samples_disabled");
  return withOrigin(db, "remote", () => {
    if (item.deleted) {
      db.prepare("DELETE FROM voice_samples WHERE id=?").run(item.id);
      db.prepare(
        `INSERT INTO sync_membership(entity,item_id,library_id,local_id)
         VALUES (?,?,?,-(SELECT COALESCE(MAX(rowid),0)+1 FROM sync_membership))
         ON CONFLICT(entity,item_id,library_id) DO UPDATE SET local_id=-rowid`
      ).run(ENTITY, item.id, binding.library_id);
      db.prepare("DELETE FROM sync_inbox WHERE item_id=?").run(item.id);
      return { applied: true };
    }
    const fields = item.fields;
    const embedding = readEmbedding(fields.embedding);
    if (
      !isUuid(item.id) ||
      !isUuid(fields.person_id) ||
      !embedding ||
      !Number.isInteger(fields.embedding_version) ||
      (fields.polarity !== "positive" && fields.polarity !== "negative") ||
      typeof fields.provenance !== "string" ||
      !fields.provenance ||
      !Number.isInteger(fields.created_at) ||
      (fields.evidence_key != null && typeof fields.evidence_key !== "string")
    )
      throw new Error("invalid_voice_sample");
    const person = db
      .prepare("SELECT account_id, deleted_at FROM people WHERE id=?")
      .get(fields.person_id);
    if (!person) throw new Error("person_missing");
    if (person.account_id !== binding.account_id) throw new Error("outside_bound_account");
    if (person.deleted_at) {
      db.prepare("DELETE FROM sync_inbox WHERE item_id=?").run(item.id);
      return { applied: true };
    }
    const existing = db.prepare("SELECT rowid AS id FROM voice_samples WHERE id=?").get(item.id);
    let localId = existing?.id;
    if (!existing) {
      const taken =
        fields.polarity === "positive" &&
        fields.evidence_key &&
        db
          .prepare(
            `SELECT 1 FROM voice_samples
             WHERE evidence_key=? AND retired_at IS NULL AND polarity='positive'`
          )
          .get(fields.evidence_key);
      try {
        db.prepare(
          `INSERT INTO voice_samples (
             id, person_id, evidence_key, embedding, embedding_version, provenance, polarity,
             created_at, retired_at
           ) VALUES (?,?,?,?,?,?,?,?,?)`
        ).run(
          item.id,
          fields.person_id,
          fields.evidence_key ?? null,
          embedding,
          fields.embedding_version,
          fields.provenance,
          fields.polarity,
          fields.created_at,
          taken ? fields.created_at : null
        );
      } catch (error) {
        if (!String(error.message).includes("idx_voice_samples_one_live_positive")) throw error;
        db.prepare(
          `INSERT INTO voice_samples (
             id, person_id, evidence_key, embedding, embedding_version, provenance, polarity,
             created_at, retired_at
           ) VALUES (?,?,?,?,?,?,?,?,?)`
        ).run(
          item.id,
          fields.person_id,
          fields.evidence_key ?? null,
          embedding,
          fields.embedding_version,
          fields.provenance,
          fields.polarity,
          fields.created_at,
          fields.created_at
        );
      }
      localId = Number(
        db.prepare("SELECT rowid AS id FROM voice_samples WHERE id=?").get(item.id).id
      );
    }
    addMembership(db, ENTITY, localId, item.id, binding.library_id);
    db.prepare("DELETE FROM sync_inbox WHERE item_id=?").run(item.id);
    return { applied: true, keptEmbeddingVersion: fields.embedding_version !== EMBEDDING_VERSION };
  });
}
function installTriggers(db) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='voice_samples'").get()) return;
  // Policy is read in JavaScript (voiceSamplesEnabled). These triggers must not
  // name sync_binding.policy: a v6 upgrade drops that column before it is re-added.
  const pushed = `EXISTS (SELECT 1 FROM sync_shadow WHERE entity='voice_sample' AND item_id=OLD.id AND lifecycle_rev>0 AND NOT deleted)`;
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS sync_voice_sample_insert AFTER INSERT ON voice_samples
    WHEN sync_origin()='user'
      AND EXISTS (SELECT 1 FROM sync_binding WHERE state='active')
    BEGIN
      INSERT OR IGNORE INTO sync_membership(entity,local_id,item_id,library_id)
        SELECT 'voice_sample', NEW.rowid, NEW.id, library_id FROM sync_binding WHERE state='active';
      INSERT INTO sync_dirty(entity,item_id)
        SELECT 'voice_sample', NEW.id WHERE EXISTS (SELECT 1 FROM sync_binding WHERE state='active')
        ON CONFLICT(entity,item_id) DO UPDATE SET generation=generation+1, deleted=0;
    END;
    CREATE TRIGGER IF NOT EXISTS sync_hold_voice_undo AFTER INSERT ON sync_dirty
    WHEN NEW.entity='voice_sample' AND NEW.deleted=0
    BEGIN
      UPDATE sync_dirty SET held_reason='undo_window'
      WHERE entity=NEW.entity AND item_id=NEW.item_id;
    END;
    CREATE TRIGGER IF NOT EXISTS sync_voice_sample_retire AFTER UPDATE OF retired_at ON voice_samples
    WHEN sync_origin()='user' AND NEW.retired_at IS NOT NULL AND OLD.retired_at IS NULL
      AND EXISTS (SELECT 1 FROM sync_shadow WHERE entity='voice_sample' AND item_id=NEW.id AND lifecycle_rev>0 AND NOT deleted)
    BEGIN
      INSERT INTO sync_dirty(entity,item_id,deleted,held_reason)
        VALUES ('voice_sample', NEW.id, 1, 'undo_window')
        ON CONFLICT(entity,item_id) DO UPDATE SET
          generation=generation+1, deleted=1, held_reason='undo_window';
    END;
    CREATE TRIGGER IF NOT EXISTS sync_voice_sample_undo AFTER UPDATE OF retired_at ON voice_samples
    WHEN sync_origin()='user' AND NEW.retired_at IS NULL AND OLD.retired_at IS NOT NULL
    BEGIN
      UPDATE sync_dirty SET deleted=0, held_reason='undo_window'
      WHERE entity='voice_sample' AND item_id=NEW.id AND deleted=1;
    END;
    CREATE TRIGGER IF NOT EXISTS sync_voice_sample_remove BEFORE DELETE ON voice_samples
    WHEN sync_origin()='user' AND EXISTS (
      SELECT 1 FROM sync_membership WHERE entity='voice_sample' AND item_id=OLD.id AND local_id>=0
    )
    BEGIN
      INSERT INTO sync_dirty(entity,item_id,deleted,held_reason)
        SELECT 'voice_sample', OLD.id, 1, NULL
        WHERE ${pushed}
        ON CONFLICT(entity,item_id) DO UPDATE SET
          generation=generation+1, deleted=1, held_reason=NULL;
      DELETE FROM sync_dirty WHERE entity='voice_sample' AND item_id=OLD.id AND NOT (${pushed});
      DELETE FROM sync_membership WHERE entity='voice_sample' AND item_id=OLD.id AND NOT (${pushed});
      UPDATE sync_membership SET local_id=-rowid
      WHERE entity='voice_sample' AND item_id=OLD.id AND ${pushed};
    END;
  `);
}

module.exports = {
  FIELDS,
  plural: "voiceSamples",
  EMBEDDING_VERSION,
  readRow,
  toFields,
  applyItem,
  capturePending,
  installTriggers,
  releaseVoiceHolds,
  placeholder: () => ({ polarity: "positive", provenance: "user_voice", embedding: [0] }),
};

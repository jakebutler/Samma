// SQLite side of the voice sample ledger (#76). Samples are append-only; a
// correction retires rows instead of rewriting their embeddings. Undo keeps
// the prior live set until CORRECTION_UNDO_MS, including across restart.

const { randomUUID } = require("crypto");
const {
  CORRECTION_UNDO_MS,
  EMBEDDING_VERSION,
  canTrain,
  trainRefusal,
  isRemoteEnrollment,
  isRecorderSelf,
  planCorrection,
  applyCorrection,
  undoCorrection,
  applyCorroboration,
  embeddingToBuffer,
  embeddingFromBuffer,
  copyEmbedding,
} = require("./voiceLedger");

const PROVISIONAL_SOURCES = new Set(["auto_invite", "live_centroid"]);

function ensureSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS voice_samples (
      id TEXT PRIMARY KEY,
      person_id TEXT NOT NULL,
      evidence_id TEXT,
      evidence_key TEXT,
      note_id INTEGER,
      speaker_id TEXT,
      embedding BLOB NOT NULL,
      embedding_version INTEGER,
      provenance TEXT NOT NULL,
      polarity TEXT NOT NULL DEFAULT 'positive',
      corroborated INTEGER NOT NULL DEFAULT 0,
      lock_kind TEXT,
      source TEXT,
      retired_at INTEGER,
      correction_id TEXT,
      retired_by_correction_id TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_voice_samples_one_live_positive
      ON voice_samples(evidence_key)
      WHERE evidence_key IS NOT NULL AND retired_at IS NULL AND polarity = 'positive';
    CREATE INDEX IF NOT EXISTS idx_voice_samples_person ON voice_samples(person_id);
    CREATE TABLE IF NOT EXISTS voice_sample_corrections (
      id TEXT PRIMARY KEY,
      winner_person_id TEXT,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      undone_at INTEGER,
      journal TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS voice_ledger_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
}

function rowToSample(row) {
  return {
    id: row.id,
    personId: row.person_id,
    evidenceId: row.evidence_id,
    evidenceKey: row.evidence_key,
    noteId: row.note_id,
    speakerId: row.speaker_id,
    embedding: embeddingFromBuffer(row.embedding),
    embeddingVersion: row.embedding_version,
    provenance: row.provenance,
    polarity: row.polarity,
    corroborated: row.corroborated === 1,
    lockKind: row.lock_kind,
    source: row.source,
    retiredAt: row.retired_at,
    correctionId: row.correction_id,
    retiredByCorrectionId: row.retired_by_correction_id,
    createdAt: row.created_at,
  };
}

function dropPersonFromNotes(db, personId) {
  if (!personId) return;
  const like = `%${personId}%`;
  let notes = [];
  try {
    notes = db
      .prepare(
        "SELECT id, transcript, people_present FROM notes WHERE IFNULL(transcript,'') LIKE ? OR IFNULL(people_present,'') LIKE ?"
      )
      .all(like, like);
  } catch {
    return;
  }
  const updateTranscript = db.prepare("UPDATE notes SET transcript=? WHERE id=?");
  const updatePresent = db.prepare("UPDATE notes SET people_present=? WHERE id=?");
  for (const note of notes) {
    if (typeof note.transcript === "string" && note.transcript.includes(personId)) {
      try {
        const segments = JSON.parse(note.transcript);
        if (Array.isArray(segments)) {
          let changed = false;
          const next = segments.map((segment) => {
            if (!segment || segment.personId !== personId) return segment;
            changed = true;
            const copy = { ...segment };
            delete copy.personId;
            return copy;
          });
          if (changed) updateTranscript.run(JSON.stringify(next), note.id);
        }
      } catch {
        // An unreadable transcript keeps its text.
      }
    }
    if (typeof note.people_present === "string" && note.people_present.includes(personId)) {
      try {
        const people = JSON.parse(note.people_present);
        if (Array.isArray(people)) {
          const next = people.filter((person) => person?.personId !== personId);
          updatePresent.run(next.length ? JSON.stringify(next) : null, note.id);
        }
      } catch {
        // Leave an unreadable list alone.
      }
    }
  }
}

function createVoiceLedgerStore(db, { now = () => Date.now(), id = randomUUID } = {}) {
  ensureSchema(db);

  const insertSample = db.prepare(`
    INSERT INTO voice_samples (
      id, person_id, evidence_id, evidence_key, note_id, speaker_id, embedding,
      embedding_version, provenance, polarity, corroborated, lock_kind, source,
      retired_at, correction_id, retired_by_correction_id, created_at
    ) VALUES (
      @id, @personId, @evidenceId, @evidenceKey, @noteId, @speakerId, @embedding,
      @embeddingVersion, @provenance, @polarity, @corroborated, @lockKind, @source,
      @retiredAt, @correctionId, @retiredByCorrectionId, @createdAt
    )
  `);
  const retireSample = db.prepare(
    "UPDATE voice_samples SET retired_at = ?, retired_by_correction_id = ? WHERE id = ?"
  );
  const restoreSample = db.prepare(
    "UPDATE voice_samples SET retired_at = NULL, retired_by_correction_id = NULL WHERE id = ?"
  );
  const insertCorrection = db.prepare(`
    INSERT INTO voice_sample_corrections (id, winner_person_id, created_at, expires_at, undone_at, journal)
    VALUES (?, ?, ?, ?, NULL, ?)
  `);

  function sampleParams(sample) {
    return {
      id: sample.id,
      personId: sample.personId,
      evidenceId: sample.evidenceId ?? null,
      evidenceKey: sample.evidenceKey ?? null,
      noteId: sample.noteId ?? null,
      speakerId: sample.speakerId ?? null,
      embedding: embeddingToBuffer(sample.embedding),
      embeddingVersion: sample.embeddingVersion ?? null,
      provenance: sample.provenance,
      polarity: sample.polarity || "positive",
      corroborated: sample.corroborated ? 1 : 0,
      lockKind: sample.lockKind ?? null,
      source: sample.source ?? null,
      retiredAt: sample.retiredAt ?? null,
      correctionId: sample.correctionId ?? null,
      retiredByCorrectionId: sample.retiredByCorrectionId ?? null,
      createdAt: sample.createdAt ?? now(),
    };
  }

  function samplesForKeys(keys) {
    if (!keys.length) return [];
    const placeholders = keys.map(() => "?").join(", ");
    return db
      .prepare(`SELECT * FROM voice_samples WHERE evidence_key IN (${placeholders})`)
      .all(...keys)
      .map(rowToSample);
  }

  function livePositive(evidenceKey) {
    if (!evidenceKey) return null;
    return (
      db
        .prepare(
          `SELECT id, person_id FROM voice_samples
           WHERE evidence_key = ? AND retired_at IS NULL AND polarity = 'positive'`
        )
        .get(evidenceKey) || null
    );
  }

  function writeState(samples, correction) {
    const added = new Set(correction.addedIds || []);
    for (const sampleId of correction.retiredIds || []) {
      retireSample.run(correction.createdAt, correction.id, sampleId);
    }
    for (const sample of samples) {
      if (!added.has(sample.id)) continue;
      const params = sampleParams(sample);
      if (!params.embedding) continue;
      insertSample.run(params);
    }
    insertCorrection.run(
      correction.id,
      correction.winnerPersonId,
      correction.createdAt,
      correction.expiresAt,
      JSON.stringify({
        retiredIds: correction.retiredIds,
        addedIds: correction.addedIds,
        winnerPersonId: correction.winnerPersonId,
        ...(correction.journalExtra || {}),
      })
    );
  }

  function saveJournal({ correctionId, winnerPersonId, createdAt, journal }) {
    const existing = db
      .prepare("SELECT journal FROM voice_sample_corrections WHERE id = ?")
      .get(correctionId);
    if (existing) {
      let prior = {};
      try {
        prior = JSON.parse(existing.journal);
      } catch {
        prior = {};
      }
      db.prepare("UPDATE voice_sample_corrections SET journal = ? WHERE id = ?").run(
        JSON.stringify({ ...prior, ...journal }),
        correctionId
      );
      return correctionId;
    }
    const stamp = createdAt ?? now();
    insertCorrection.run(
      correctionId,
      winnerPersonId ?? null,
      stamp,
      stamp + CORRECTION_UNDO_MS,
      JSON.stringify(journal || {})
    );
    return correctionId;
  }

  function matchingEnabled() {
    return (
      db.prepare("SELECT value FROM voice_ledger_state WHERE key = 'seeded'").get()?.value === "1"
    );
  }

  function markSeeded() {
    db.prepare(
      `INSERT INTO voice_ledger_state (key, value) VALUES ('seeded', '1')
       ON CONFLICT(key) DO UPDATE SET value = '1'`
    ).run();
  }

  function applyUserCorrection(input = {}) {
    const source = input.source;
    const refusal = trainRefusal(source);
    if (refusal) return { refused: true, reason: refusal };
    if (input.recorder === true || isRecorderSelf(input)) {
      return { refused: true, reason: "recorder" };
    }
    const additions = (input.additions || []).filter((addition) =>
      isRemoteEnrollment({ source: addition.source, recorder: addition.recorder })
    );
    const evidenceKeys = [
      ...(input.evidenceKeys || []),
      ...additions.map((addition) => addition.evidenceKey),
    ];
    const loaded = samplesForKeys([...new Set(evidenceKeys.filter(Boolean))]);
    const plan = planCorrection({
      samples: loaded,
      evidenceKeys,
      winnerPersonId: input.winnerPersonId,
      loserPersonId: input.loserPersonId ?? null,
      additions: additions.map((addition) => ({
        ...addition,
        personId: addition.personId || input.winnerPersonId,
        embeddingVersion: addition.embeddingVersion ?? EMBEDDING_VERSION,
        provenance: addition.provenance || source,
      })),
      veto: input.veto === true,
      source,
    });
    plan.winnerPersonId = input.winnerPersonId;
    if (plan.refused) return plan;
    if (
      (plan.retireIds || []).length === 0 &&
      (plan.additions || []).length === 0 &&
      (plan.negatives || []).length === 0
    ) {
      return { refused: false, recorded: false, reason: "empty" };
    }
    const correctionId = input.correctionId || id();
    const applied = applyCorrection(loaded, plan, { now: input.now ?? now(), correctionId, id });
    applied.correction.journalExtra = input.journal || null;
    const existing = db
      .prepare("SELECT id FROM voice_sample_corrections WHERE id = ?")
      .get(correctionId);
    try {
      db.transaction(() => {
        if (!existing) {
          writeState(applied.samples, applied.correction);
          return;
        }
        const added = new Set(applied.correction.addedIds || []);
        for (const sampleId of applied.correction.retiredIds || []) {
          retireSample.run(applied.correction.createdAt, correctionId, sampleId);
        }
        for (const sample of applied.samples) {
          if (!added.has(sample.id)) continue;
          const params = sampleParams(sample);
          if (!params.embedding) continue;
          insertSample.run(params);
        }
        saveJournal({
          correctionId,
          journal: {
            ...(applied.correction.journalExtra || {}),
            pendingEvidence: false,
            retiredIds: applied.correction.retiredIds,
            addedIds: applied.correction.addedIds,
            winnerPersonId: applied.correction.winnerPersonId,
          },
        });
      })();
    } catch (error) {
      if (String(error.message).includes("idx_voice_samples_one_live_positive")) {
        return { refused: true, reason: "evidence_taken" };
      }
      throw error;
    }
    const evidenceEmbeddings = (plan.additions || [])
      .map((addition) => addition.embedding)
      .filter((embedding) => embedding && embedding.length > 0);
    if (evidenceEmbeddings.length > 0 && input.winnerPersonId) {
      corroborate({
        action: "correction",
        personId: input.winnerPersonId,
        evidenceEmbeddings,
      });
    }
    return { refused: false, recorded: true, correctionId, correction: applied.correction };
  }

  function recordSample(spec = {}) {
    if (!canTrain(spec.source))
      return { refused: true, reason: trainRefusal(spec.source) || "not_user" };
    if (
      !isRemoteEnrollment({ source: spec.audioSource, recorder: spec.recorder }) ||
      isRecorderSelf(spec)
    ) {
      return { refused: true, reason: "recorder" };
    }
    const evidenceKey = spec.evidenceKey;
    if (!evidenceKey) return { refused: true, reason: "no_evidence" };
    const existing = livePositive(evidenceKey);
    if (existing && existing.person_id !== spec.personId) {
      return { refused: true, reason: "evidence_taken" };
    }
    return applyUserCorrection({
      source: spec.source,
      winnerPersonId: spec.personId,
      additions: [
        {
          evidenceKey,
          evidenceId: spec.evidenceId ?? null,
          noteId: spec.noteId ?? null,
          speakerId: spec.speakerId ?? null,
          embedding: spec.embedding,
          embeddingVersion: spec.embeddingVersion ?? EMBEDDING_VERSION,
          provenance: spec.provenance || spec.source,
          source: spec.audioSource ?? null,
          personId: spec.personId,
        },
      ],
      now: spec.now,
    });
  }

  function recordProvisional(spec = {}) {
    if (REFUSED_PROVISIONAL(spec.source)) return { refused: true, reason: "not_user" };
    if (!PROVISIONAL_SOURCES.has(spec.provenance || spec.source)) {
      return { refused: true, reason: "not_provisional" };
    }
    if (!isRemoteEnrollment(spec)) return { refused: true, reason: "recorder" };
    const evidenceKey = spec.evidenceKey;
    if (livePositive(evidenceKey)) return { refused: true, reason: "evidence_taken" };
    const sample = {
      id: id(),
      personId: spec.personId,
      evidenceId: spec.evidenceId ?? null,
      evidenceKey,
      noteId: spec.noteId ?? null,
      speakerId: spec.speakerId ?? null,
      embedding: copyEmbedding(spec.embedding),
      embeddingVersion: spec.embeddingVersion ?? EMBEDDING_VERSION,
      provenance: spec.provenance || spec.source,
      polarity: "positive",
      corroborated: false,
      lockKind: null,
      source: spec.source ?? null,
      retiredAt: null,
      correctionId: null,
      retiredByCorrectionId: null,
      createdAt: spec.now ?? now(),
    };
    if (!sample.embedding || sample.embedding.length === 0)
      return { refused: true, reason: "no_embedding" };
    try {
      insertSample.run(sampleParams(sample));
    } catch (error) {
      if (String(error.message).includes("idx_voice_samples_one_live_positive")) {
        return { refused: true, reason: "evidence_taken" };
      }
      throw error;
    }
    return { refused: false, recorded: true, id: sample.id };
  }

  function rowsByIds(ids) {
    if (!ids.length) return [];
    const placeholders = ids.map(() => "?").join(", ");
    return db.prepare(`SELECT * FROM voice_samples WHERE id IN (${placeholders})`).all(...ids);
  }

  function undo(correctionId, at = now(), after) {
    const row = db.prepare("SELECT * FROM voice_sample_corrections WHERE id = ?").get(correctionId);
    if (!row) return { undone: false, reason: "missing" };
    if (row.undone_at != null) return { undone: false, reason: "already_undone" };
    if (at >= row.expires_at) return { undone: false, reason: "expired" };
    const journal = JSON.parse(row.journal);
    const correction = {
      id: row.id,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      undoneAt: null,
      retiredIds: journal.retiredIds || [],
      addedIds: journal.addedIds || [],
    };
    const result = undoCorrection([], correction, at);
    if (!result.undone) return result;
    const addedRows = rowsByIds(correction.addedIds);
    const retiredRows = rowsByIds(correction.retiredIds);
    const addedIds = new Set(correction.addedIds);
    for (const sample of addedRows) {
      if (sample.retired_by_correction_id && sample.retired_by_correction_id !== correction.id) {
        return { undone: false, reason: "superseded" };
      }
    }
    for (const sample of retiredRows) {
      if (sample.retired_at == null || sample.retired_by_correction_id !== correction.id) {
        return { undone: false, reason: "superseded" };
      }
      if (sample.polarity !== "positive" || !sample.evidence_key) continue;
      const holder = livePositive(sample.evidence_key);
      if (holder && !addedIds.has(holder.id)) return { undone: false, reason: "superseded" };
    }
    try {
      db.transaction(() => {
        for (const sampleId of correction.addedIds) retireSample.run(at, correction.id, sampleId);
        for (const sampleId of correction.retiredIds) restoreSample.run(sampleId);
        if (typeof after === "function") after(journal);
        db.prepare("UPDATE voice_sample_corrections SET undone_at = ? WHERE id = ?").run(
          at,
          correction.id
        );
      })();
    } catch (error) {
      if (String(error.message).includes("idx_voice_samples_one_live_positive")) {
        return { undone: false, reason: "superseded" };
      }
      throw error;
    }
    return { undone: true, correctionId, journal };
  }

  function withdrawProvisional(noteId, provenance = "auto_invite") {
    const rows = db
      .prepare(
        `SELECT id, speaker_id FROM voice_samples
         WHERE note_id = ? AND provenance = ? AND corroborated = 0
           AND retired_at IS NULL AND polarity = 'positive'`
      )
      .all(noteId, provenance);
    const stamp = now();
    db.transaction(() => {
      for (const row of rows) retireSample.run(stamp, null, row.id);
    })();
    return {
      withdrawn: rows.length,
      speakerIds: [...new Set(rows.map((row) => row.speaker_id).filter(Boolean))],
    };
  }

  function openCorrections(noteId, at = now()) {
    return db
      .prepare(
        `SELECT * FROM voice_sample_corrections
         WHERE undone_at IS NULL AND expires_at > ?
         ORDER BY created_at DESC`
      )
      .all(at)
      .map((row) => {
        let journal = {};
        try {
          journal = JSON.parse(row.journal);
        } catch {
          journal = {};
        }
        return {
          id: row.id,
          expiresAt: row.expires_at,
          winnerPersonId: row.winner_person_id,
          journal,
        };
      })
      .filter((row) => row.journal?.transcript?.noteId === noteId);
  }

  function corroborate({ action, personId, noteId, evidenceEmbeddings } = {}) {
    const rows = db
      .prepare("SELECT * FROM voice_samples WHERE person_id = ? AND retired_at IS NULL")
      .all(personId)
      .map(rowToSample);
    const next = applyCorroboration(rows, { action, personId, noteId, evidenceEmbeddings });
    const mark = db.prepare("UPDATE voice_samples SET corroborated = 1 WHERE id = ?");
    let changed = 0;
    db.transaction(() => {
      for (const sample of next) {
        if (!sample.corroborated) continue;
        const before = rows.find((row) => row.id === sample.id);
        if (before?.corroborated) continue;
        mark.run(sample.id);
        changed += 1;
      }
    })();
    return { changed };
  }

  function clusterId(row) {
    if (row.note_id == null || row.speaker_id == null) return null;
    return `${row.note_id}\0${row.speaker_id}`;
  }

  function forgetPerson(personId) {
    const samples = db.prepare("SELECT * FROM voice_samples WHERE person_id = ?").all(personId);
    const others = db
      .prepare(
        `SELECT evidence_key, note_id, speaker_id FROM voice_samples
         WHERE person_id != ? AND retired_at IS NULL AND polarity = 'positive'`
      )
      .all(personId);
    const otherKeys = new Set(others.map((row) => row.evidence_key).filter(Boolean));
    const otherClusters = new Set(others.map(clusterId).filter(Boolean));
    const selfKeys = new Set(
      samples
        .filter((row) => row.retired_at == null && row.polarity === "positive")
        .map((row) => row.evidence_key)
        .filter(Boolean)
    );
    const keys = new Set(
      samples
        .filter((row) => row.retired_at == null && row.polarity === "positive")
        .map((row) => row.evidence_key)
        .filter(Boolean)
    );
    // This person's live key, or a leftover nobody else holds. A negative or
    // retired row does not take a cluster another person still holds live.
    const purgeKeys = [...keys].filter((key) => {
      if (otherKeys.has(key)) return false;
      if (selfKeys.has(key)) return true;
      const clusters = samples
        .filter((row) => row.evidence_key === key)
        .map(clusterId)
        .filter(Boolean);
      return !clusters.some((id) => otherClusters.has(id));
    });
    const clusters = new Map();
    // A negative or retired row must not choose a cluster. Only this person's
    // live positive samples, including legacy positives still live, do.
    for (const sample of samples) {
      if (sample.retired_at != null || sample.polarity !== "positive") continue;
      const id = clusterId(sample);
      if (!id || otherClusters.has(id)) continue;
      clusters.set(id, { noteId: sample.note_id, speakerId: sample.speaker_id });
    }
    const corrections = db
      .prepare("SELECT id FROM voice_sample_corrections WHERE winner_person_id = ?")
      .all(personId);
    db.transaction(() => {
      db.prepare("DELETE FROM voice_samples WHERE person_id = ?").run(personId);
      dropPersonFromNotes(db, personId);
      const deleteEvidenceById = db.prepare("DELETE FROM voice_evidence WHERE id = ?");
      for (const key of purgeKeys) deleteEvidenceById.run(key);
      const deleteEmbeddings = db.prepare(
        "DELETE FROM note_speaker_embeddings WHERE note_id = ? AND speaker_id = ?"
      );
      const deleteClusterEvidence = db.prepare(
        "DELETE FROM voice_evidence WHERE note_id = ? AND cluster_id = ?"
      );
      for (const cluster of clusters.values()) {
        deleteEmbeddings.run(cluster.noteId, cluster.speakerId);
        deleteClusterEvidence.run(cluster.noteId, cluster.speakerId);
      }
      for (const correction of corrections) {
        db.prepare("DELETE FROM voice_sample_corrections WHERE id = ?").run(correction.id);
      }
      db.prepare(
        `UPDATE speaker_profiles
         SET embedding_version = NULL, sample_count = 0, updated_at = CURRENT_TIMESTAMP
         WHERE id = (SELECT legacy_profile_id FROM people WHERE id = ?)`
      ).run(personId);
      db.prepare(
        `INSERT INTO voice_ledger_state (key, value) VALUES (?, '1')
         ON CONFLICT(key) DO UPDATE SET value = '1'`
      ).run(`forgotten:${personId}`);
      db.prepare(
        `UPDATE people SET deleted_at = COALESCE(deleted_at, ?), updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`
      ).run(new Date(now()).toISOString(), personId);
    })();
    return { forgotten: true, samples: samples.length };
  }

  function insertSeedSamples(samples) {
    const createdAt = now();
    const insert = db.transaction((rows) => {
      for (const sample of rows) {
        if (!sample?.evidenceKey || livePositive(sample.evidenceKey)) continue;
        const embedding = embeddingToBuffer(sample.embedding);
        if (!embedding) continue;
        insertSample.run(
          sampleParams({
            ...sample,
            id: sample.id || id(),
            embedding: sample.embedding,
            polarity: "positive",
            corroborated: false,
            retiredAt: null,
            createdAt,
          })
        );
      }
    });
    insert(samples || []);
  }

  function liveSamples(personId) {
    const sql = personId
      ? "SELECT * FROM voice_samples WHERE person_id = ? AND retired_at IS NULL AND polarity = 'positive' ORDER BY id"
      : "SELECT * FROM voice_samples WHERE retired_at IS NULL AND polarity = 'positive' ORDER BY id";
    const rows = personId ? db.prepare(sql).all(personId) : db.prepare(sql).all();
    return rows.map(rowToSample);
  }

  function matchPeople(accountId) {
    const people = db
      .prepare(
        `SELECT id, display_name, legacy_profile_id, account_id
         FROM people
         WHERE deleted_at IS NULL AND (account_id IS NULL OR account_id = ?)`
      )
      .all(accountId ?? null);
    if (people.length === 0) return [];
    const emails = db.prepare("SELECT person_id, email FROM person_invite_contacts").all();
    const byPerson = new Map(people.map((person) => [person.id, []]));
    for (const link of emails) {
      if (byPerson.has(link.person_id)) byPerson.get(link.person_id).push(link.email);
    }
    const ids = people.map((person) => person.id);
    const placeholders = ids.map(() => "?").join(", ");
    const samples = db
      .prepare(`SELECT * FROM voice_samples WHERE person_id IN (${placeholders})`)
      .all(...ids)
      .map(rowToSample);
    const samplesByPerson = new Map(ids.map((personId) => [personId, []]));
    for (const sample of samples) {
      if (samplesByPerson.has(sample.personId)) samplesByPerson.get(sample.personId).push(sample);
    }
    return people.map((person) => ({
      personId: person.id,
      displayName: person.display_name,
      legacyProfileId: person.legacy_profile_id,
      contactEmails: byPerson.get(person.id) || [],
      samples: samplesByPerson.get(person.id) || [],
    }));
  }

  return {
    matchingEnabled,
    markSeeded,
    applyUserCorrection,
    recordSample,
    recordProvisional,
    undo,
    corroborate,
    forgetPerson,
    saveJournal,
    withdrawProvisional,
    openCorrections,
    insertSeedSamples,
    liveSamples,
    matchPeople,
  };
}

function REFUSED_PROVISIONAL(source) {
  return (
    source === "auto_match" ||
    source === "sweep_auto_move" ||
    source === "sweep_offer_accepted" ||
    source === "retroactive_mapping"
  );
}

module.exports = { createVoiceLedgerStore, ensureSchema };

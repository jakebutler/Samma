const test = require("node:test");
const assert = require("node:assert/strict");

const { createDb } = require("./harness/db.js");
const DatabaseManager = require("../../src/helpers/database.js");
const { EMBEDDING_DIM, EMBEDDING_VERSION } = require("../../src/constants/speakerDetection.json");
const { CORRECTION_UNDO_MS } = require("../../src/helpers/voiceLedger");

const ones = () => new Float32Array(EMBEDDING_DIM).fill(1);
const zeros = () => new Float32Array(EMBEDDING_DIM).fill(0);
const axis = (side) => {
  const values = new Float32Array(EMBEDDING_DIM);
  for (let i = 0; i < EMBEDDING_DIM; i++) values[i] = i < EMBEDDING_DIM / 2 ? side : 1 - side;
  return values;
};
const asBuffer = (values) => Buffer.from(values.buffer, values.byteOffset, values.byteLength);
const bytesOf = (embedding) =>
  Buffer.from(embedding.buffer, embedding.byteOffset, embedding.byteLength);

function reopen(t) {
  const db = new DatabaseManager();
  t.after(() => {
    try {
      db.db?.close();
    } catch {
      // already closed
    }
  });
  return db;
}

function rewind(db) {
  db.db.prepare("DELETE FROM voice_sample_corrections").run();
  db.db.prepare("DELETE FROM voice_samples").run();
  db.db.prepare("DELETE FROM voice_ledger_state").run();
  db.db.pragma("user_version = 9");
}

function lockedNote(db, title, speakerId = "speaker_1") {
  const transcript = JSON.stringify([
    { speaker: speakerId, speakerLocked: true, text: "hello", source: "system" },
  ]);
  return db.saveNote(title, "", "meeting", null, null, null, null, transcript).note;
}

test("one live positive sample per evidence id, and shared names do not merge", (t) => {
  const db = createDb(t);
  if (!db) return;
  const mom = db.createPerson({
    displayName: "Sam",
    email: "family@example.com",
    source: "manual",
  });
  const dad = db.createPerson({
    displayName: "Sam",
    email: "family@example.com",
    source: "manual",
  });
  const store = db._voiceLedger();
  const first = store.recordSample({
    personId: mom.id,
    evidenceKey: "evidence-1",
    evidenceId: "evidence-1",
    source: "user_voice",
    embedding: ones(),
    now: 1_000,
  });
  assert.equal(first.refused, false);
  const second = store.recordSample({
    personId: dad.id,
    evidenceKey: "evidence-1",
    evidenceId: "evidence-1",
    source: "user_voice",
    embedding: zeros(),
    now: 1_100,
  });
  assert.equal(second.refused, true);
  assert.equal(second.reason, "evidence_taken");
  const dadOwn = store.recordSample({
    personId: dad.id,
    evidenceKey: "evidence-2",
    source: "user_voice",
    embedding: zeros(),
    now: 1_200,
  });
  assert.equal(dadOwn.recorded, true);
  assert.notEqual(mom.id, dad.id);
  assert.equal(store.liveSamples(mom.id).length, 1);
  assert.equal(store.liveSamples(dad.id).length, 1);
  assert.deepEqual(Array.from(store.liveSamples(mom.id)[0].embedding), Array.from(ones()));
  assert.deepEqual(Array.from(store.liveSamples(dad.id)[0].embedding), Array.from(zeros()));
  assert.throws(() =>
    db.db
      .prepare(
        `INSERT INTO voice_samples (
           id, person_id, evidence_key, embedding, embedding_version, provenance, polarity, created_at
         ) VALUES ('dup', ?, 'evidence-1', ?, ?, 'user_voice', 'positive', 1)`
      )
      .run(dad.id, asBuffer(zeros()), EMBEDDING_VERSION)
  );
  for (const source of [
    "auto_match",
    "sweep_auto_move",
    "sweep_offer_accepted",
    "retroactive_mapping",
  ]) {
    const refused = store.recordSample({
      personId: mom.id,
      evidenceKey: `refused-${source}`,
      source,
      embedding: ones(),
    });
    assert.equal(refused.refused, true, source);
  }
  assert.equal(store.liveSamples().length, 2);
});

test("forgetPerson destroys samples and the note evidence they came from", (t) => {
  const db = createDb(t);
  if (!db) return;
  const note = lockedNote(db, "Forget");
  const voice = ones();
  const profile = db.upsertSpeakerProfile("Ada", "ada@example.com", asBuffer(voice));
  db.setSpeakerMapping(note.id, "speaker_1", profile.id, "Ada");
  db.saveNoteSpeakerEmbeddings(note.id, { speaker_1: asBuffer(voice) });
  const evidenceId = "22222222-2222-4222-8222-222222222222";
  db.replaceVoiceEvidence(note.id, "session-1", [
    {
      id: evidenceId,
      noteId: note.id,
      sessionId: "session-1",
      startMs: 0,
      endMs: 2000,
      clusterId: "speaker_1",
      embedding: asBuffer(voice),
      embeddingVersion: EMBEDDING_VERSION,
      source: "system",
    },
  ]);
  const person = db.db.prepare("SELECT id FROM people WHERE legacy_profile_id = ?").get(profile.id);
  const recorded = db._voiceLedger().recordSample({
    personId: person.id,
    evidenceKey: evidenceId,
    evidenceId,
    noteId: note.id,
    speakerId: "speaker_1",
    source: "user_voice",
    embedding: voice,
    now: 5_000,
  });
  assert.equal(recorded.recorded, true);
  db.forgetPerson(person.id);
  assert.equal(db._voiceLedger().liveSamples(person.id).length, 0);
  assert.equal(db.listVoiceEvidence(note.id).length, 0);
  assert.equal(db.getNoteSpeakerEmbeddings(note.id).length, 0);
  assert.equal(db.db.prepare("SELECT id FROM people WHERE id = ?").get(person.id).id, person.id);
  assert.equal(
    db.recordUserVoiceLabel({
      profileId: profile.id,
      noteId: note.id,
      speakerId: "you",
      embedding: asBuffer(voice),
      displayName: "You",
    }).reason,
    "recorder"
  );
});

test("undo survives a restart until the ten minute window ends", (t) => {
  const db = createDb(t);
  if (!db) return;
  const ada = db.createPerson({ displayName: "Ada", email: "ada@example.com", source: "manual" });
  const bee = db.createPerson({ displayName: "Bee", email: "bee@example.com", source: "manual" });
  const store = db._voiceLedger();
  const original = ones();
  store.recordSample({
    personId: ada.id,
    evidenceKey: "evidence-undo",
    source: "user_voice",
    embedding: original,
    now: 10_000,
  });
  const before = bytesOf(store.liveSamples(ada.id)[0].embedding);
  const correction = store.applyUserCorrection({
    source: "user_lines",
    winnerPersonId: bee.id,
    evidenceKeys: ["evidence-undo"],
    additions: [
      {
        evidenceKey: "evidence-undo",
        personId: bee.id,
        embedding: zeros(),
        embeddingVersion: EMBEDDING_VERSION,
        provenance: "user_lines",
      },
    ],
    now: 20_000,
  });
  assert.equal(correction.recorded, true);
  assert.equal(store.liveSamples(ada.id).length, 0);
  db.db.close();

  const again = reopen(t);
  const undone = again.undoVoiceCorrection(correction.correctionId, 20_000 + 1_000);
  assert.equal(undone.undone, true);
  const restored = again._voiceLedger().liveSamples(ada.id);
  assert.equal(restored.length, 1);
  assert.deepEqual(bytesOf(restored[0].embedding), before);
  assert.equal(again._voiceLedger().liveSamples(bee.id).length, 0);

  const expired = again._voiceLedger().applyUserCorrection({
    source: "user_voice",
    winnerPersonId: bee.id,
    additions: [
      {
        evidenceKey: "evidence-late",
        personId: bee.id,
        embedding: zeros(),
        embeddingVersion: EMBEDDING_VERSION,
        provenance: "user_voice",
      },
    ],
    now: 30_000,
  });
  assert.equal(
    again.undoVoiceCorrection(expired.correctionId, 30_000 + CORRECTION_UNDO_MS).reason,
    "expired"
  );
  assert.equal(again._voiceLedger().liveSamples(bee.id).length, 1);
});

test("matching stays on legacy centroids until seeding finishes", (t) => {
  const db = createDb(t);
  if (!db) return;
  const note = lockedNote(db, "Gate");
  const noteVoice = ones();
  const profileVoice = zeros();
  const profile = db.upsertSpeakerProfile("Ada", "ada@example.com", asBuffer(profileVoice));
  const profileBytes = Buffer.from(
    db.db.prepare("SELECT embedding FROM speaker_profiles WHERE id = ?").get(profile.id).embedding
  );
  db.setSpeakerMapping(note.id, "speaker_1", profile.id, "Ada");
  db.saveNoteSpeakerEmbeddings(note.id, { speaker_1: asBuffer(noteVoice) });
  db.db.prepare("UPDATE voice_ledger_state SET value = '0' WHERE key = 'seeded'").run();
  const legacy = db.recognizeMeetingVoice(noteVoice, {
    legacyMatch: () => ({ profile: { id: profile.id, display_name: "Ada" }, confirmed: true }),
  });
  assert.equal(legacy.source, "legacy");
  assert.equal(legacy.legacy.confirmed, true);
  assert.equal(legacy.legacy.profile.display_name, "Ada");

  rewind(db);
  db.db.close();
  const seeded = reopen(t);
  assert.equal(seeded.db.pragma("user_version", { simple: true }), 10);
  assert.equal(seeded.voiceLedgerMatchingEnabled(), true);
  assert.deepEqual(
    Buffer.from(
      seeded.db.prepare("SELECT embedding FROM speaker_profiles WHERE id = ?").get(profile.id)
        .embedding
    ),
    profileBytes
  );
  const person = seeded.db
    .prepare("SELECT id FROM people WHERE legacy_profile_id = ?")
    .get(profile.id);
  const samples = seeded._voiceLedger().liveSamples(person.id);
  assert.equal(samples.length, 1);
  assert.equal(samples[0].provenance, "legacy_user");
  assert.deepEqual(Array.from(samples[0].embedding), Array.from(noteVoice));
  const match = seeded.recognizeMeetingVoice(noteVoice);
  assert.equal(match.source, "ledger");
  assert.equal(match.match.decision, "confirm");
  assert.equal(match.match.personId, person.id);
});

test("a polluted locked profile can be suggested and cannot confirm", (t) => {
  const db = createDb(t);
  if (!db) return;
  const leftNote = lockedNote(db, "Left");
  const rightNote = lockedNote(db, "Right");
  const left = axis(1);
  const right = axis(0);
  const profile = db.upsertSpeakerProfile("Ada", "ada@example.com", asBuffer(ones()));
  db.setSpeakerMapping(leftNote.id, "speaker_1", profile.id, "Ada");
  db.setSpeakerMapping(rightNote.id, "speaker_1", profile.id, "Ada");
  db.saveNoteSpeakerEmbeddings(leftNote.id, { speaker_1: asBuffer(left) });
  db.saveNoteSpeakerEmbeddings(rightNote.id, { speaker_1: asBuffer(right) });
  rewind(db);
  db.db.close();
  const seeded = reopen(t);
  const person = seeded.db
    .prepare("SELECT id FROM people WHERE legacy_profile_id = ?")
    .get(profile.id);
  const samples = seeded._voiceLedger().liveSamples(person.id);
  assert.equal(samples.length, 2);
  assert.deepEqual(samples.map((row) => row.provenance).sort(), ["legacy_auto", "legacy_auto"]);
  const match = seeded.recognizeMeetingVoice(left);
  assert.equal(match.source, "ledger");
  assert.equal(match.match.suggestionOnly, true);
  assert.notEqual(match.match.decision, "confirm");
});

test("legacy people take the sole account and never another account", (t) => {
  const db = createDb(t);
  if (!db) return;
  const kept = db.upsertSpeakerProfile("Kept", "kept@example.com", asBuffer(ones()));
  const open = db.upsertSpeakerProfile("Open", "open@example.com", asBuffer(zeros()));
  db.db.prepare("UPDATE people SET account_id = 'other' WHERE legacy_profile_id = ?").run(kept.id);
  db.db.prepare("DELETE FROM device_accounts").run();
  db.db.prepare("INSERT INTO device_accounts (account_id) VALUES ('only')").run();
  rewind(db);
  db.db.close();
  const sole = reopen(t);
  assert.equal(
    sole.db.prepare("SELECT account_id FROM people WHERE legacy_profile_id = ?").get(kept.id)
      .account_id,
    "other"
  );
  assert.equal(
    sole.db.prepare("SELECT account_id FROM people WHERE legacy_profile_id = ?").get(open.id)
      .account_id,
    "only"
  );

  sole.db.prepare("DELETE FROM device_accounts").run();
  sole.db.prepare("INSERT INTO device_accounts (account_id) VALUES ('a'), ('b')").run();
  sole.db.prepare("UPDATE people SET account_id = NULL WHERE legacy_profile_id IS NOT NULL").run();
  rewind(sole);
  sole.db.close();
  const shared = reopen(t);
  const accounts = shared.db
    .prepare("SELECT account_id FROM people WHERE legacy_profile_id IS NOT NULL")
    .all();
  assert.ok(accounts.length >= 2);
  assert.ok(accounts.every((row) => row.account_id == null));
});

test("a cut-short ledger migration runs again on the next launch", (t) => {
  const db = createDb(t);
  if (!db) return;
  const note = lockedNote(db, "Retry");
  const voice = ones();
  const profile = db.upsertSpeakerProfile("Ada", "ada@example.com", asBuffer(voice));
  const profileBytes = Buffer.from(
    db.db.prepare("SELECT embedding FROM speaker_profiles WHERE id = ?").get(profile.id).embedding
  );
  db.setSpeakerMapping(note.id, "speaker_1", profile.id, "Ada");
  db.saveNoteSpeakerEmbeddings(note.id, { speaker_1: asBuffer(voice) });
  rewind(db);
  db.db.exec(`
    CREATE TRIGGER voice_ledger_cut_short BEFORE INSERT ON voice_samples
    BEGIN SELECT RAISE(ABORT, 'cut short'); END
  `);
  db.db.close();

  const interrupted = reopen(t);
  assert.equal(interrupted.db.pragma("user_version", { simple: true }), 9);
  assert.equal(interrupted.voiceLedgerMatchingEnabled(), false);
  assert.equal(interrupted._voiceLedger().liveSamples().length, 0);
  assert.deepEqual(
    Buffer.from(
      interrupted.db.prepare("SELECT embedding FROM speaker_profiles WHERE id = ?").get(profile.id)
        .embedding
    ),
    profileBytes
  );
  const stillLegacy = interrupted.recognizeMeetingVoice(voice, {
    legacyMatch: () => ({ profile: { id: profile.id, display_name: "Ada" }, confirmed: true }),
  });
  assert.equal(stillLegacy.source, "legacy");
  assert.equal(stillLegacy.legacy.confirmed, true);
  interrupted.db.exec("DROP TRIGGER voice_ledger_cut_short");
  interrupted.db.close();

  const completed = reopen(t);
  assert.equal(completed.db.pragma("user_version", { simple: true }), 10);
  assert.equal(completed.voiceLedgerMatchingEnabled(), true);
  assert.equal(completed._voiceLedger().liveSamples().length, 1);
  assert.deepEqual(
    Buffer.from(
      completed.db.prepare("SELECT embedding FROM speaker_profiles WHERE id = ?").get(profile.id)
        .embedding
    ),
    profileBytes
  );
});

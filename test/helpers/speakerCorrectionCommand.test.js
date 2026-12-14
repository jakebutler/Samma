const test = require("node:test");
const assert = require("node:assert/strict");

const { createDb } = require("./harness/db.js");
const { EMBEDDING_DIM, EMBEDDING_VERSION } = require("../../src/constants/speakerDetection.json");

const ones = () => new Float32Array(EMBEDDING_DIM).fill(1);
const zeros = () => new Float32Array(EMBEDDING_DIM).fill(0);
const asBuffer = (values) => Buffer.from(values.buffer, values.byteOffset, values.byteLength);

test("a line correction trains the core, unlearns, vetoes, and undo restores both sides", (t) => {
  const db = createDb(t);
  if (!db) return;
  const dad = db.createPerson({
    displayName: "Dad",
    email: "dad-correct@example.com",
    source: "manual",
  });
  const brother = db.createPerson({
    displayName: "Brother",
    email: "brother-correct@example.com",
    source: "manual",
  });
  const transcript = [
    {
      id: "dad-1",
      speaker: "speaker_1",
      text: "one",
      source: "system",
      timestamp: 0,
      endTimestamp: 1000,
    },
    {
      id: "dad-2",
      speaker: "speaker_1",
      text: "two",
      source: "system",
      timestamp: 1000,
      endTimestamp: 2000,
    },
    {
      id: "bro",
      speaker: "speaker_2",
      text: "three",
      source: "system",
      timestamp: 2000,
      endTimestamp: 3000,
    },
  ];
  const { note } = db.saveNote(
    "Family",
    "",
    "meeting",
    null,
    null,
    null,
    null,
    JSON.stringify(transcript)
  );
  const coreId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const asideId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  db.replaceVoiceEvidence(note.id, "session-1", [
    {
      id: coreId,
      noteId: note.id,
      sessionId: "session-1",
      startMs: 0,
      endMs: 1000,
      clusterId: "speaker_1",
      embedding: asBuffer(ones()),
      embeddingVersion: EMBEDDING_VERSION,
      source: "system",
    },
    {
      id: asideId,
      noteId: note.id,
      sessionId: "session-1",
      startMs: 0,
      endMs: 1000,
      clusterId: "speaker_1",
      embedding: asBuffer(zeros()),
      embeddingVersion: EMBEDDING_VERSION,
      source: "system",
    },
  ]);
  db.saveNoteSpeakerEmbeddings(note.id, {
    speaker_1: asBuffer(ones()),
    speaker_2: asBuffer(ones()),
  });
  const brotherProfile = db.upsertSpeakerProfile(
    "Brother",
    "brother-correct@example.com",
    asBuffer(zeros())
  );
  db.setSpeakerMapping(note.id, "speaker_1", brotherProfile.id, "Brother");
  const store = db._voiceLedger();
  store.recordSample({
    personId: brother.id,
    evidenceKey: coreId,
    evidenceId: coreId,
    noteId: note.id,
    speakerId: "speaker_1",
    source: "user_lines",
    embedding: ones(),
    now: 1_000,
  });
  store.recordSample({
    personId: brother.id,
    evidenceKey: asideId,
    evidenceId: asideId,
    noteId: note.id,
    speakerId: "speaker_1",
    source: "user_lines",
    embedding: zeros(),
    now: 1_100,
  });

  const beforeSamples = db.db.prepare("SELECT COUNT(*) AS n FROM voice_samples").get().n;
  const result = db.applySpeakerCorrection({
    noteId: note.id,
    intent: "reassign",
    speakerId: "speaker_1",
    segmentIds: ["dad-1", "dad-2"],
    displayName: "Dad",
    personId: dad.id,
    now: 5_000,
  });
  assert.equal(result.success, true);
  assert.equal(result.lockKind, "user-line");
  assert.equal(result.voiceLearned, true);
  assert.equal(result.writesLedger, false);
  assert.ok(result.offers.length >= 1);

  const dadLive = store.liveSamples(dad.id);
  assert.ok(dadLive.some((sample) => sample.evidenceKey === coreId));
  assert.equal(
    dadLive.some((sample) => sample.evidenceKey === asideId),
    false
  );
  assert.equal(store.liveSamples(brother.id).length, 0);
  const veto = db.db
    .prepare(
      "SELECT COUNT(*) AS n FROM voice_samples WHERE person_id = ? AND polarity = 'negative'"
    )
    .get(brother.id).n;
  assert.ok(veto >= 1);

  const swept = db.applySpeakerSweep({
    noteId: note.id,
    correctionId: result.correctionId,
    segmentIds: result.offers.map((offer) => offer.segmentId),
    now: 6_000,
  });
  assert.equal(swept.success, true);
  assert.equal(swept.ledgerWrites, 0);
  const afterSweep = db.db.prepare("SELECT COUNT(*) AS n FROM voice_samples").get().n;
  assert.ok(afterSweep >= beforeSamples);

  const saved = JSON.parse(db.getNote(note.id).transcript);
  assert.equal(saved.find((row) => row.id === "dad-1").speakerLockKind, "user-line");
  assert.equal(saved.find((row) => row.id === "dad-1").speakerName, "Dad");

  const undone = db.undoSpeakerCorrection(result.correctionId, 7_000);
  assert.equal(undone.undone, true);
  const restored = JSON.parse(db.getNote(note.id).transcript);
  assert.equal(restored.find((row) => row.id === "dad-1").speakerName, undefined);
  assert.equal(
    store.liveSamples(brother.id).some((sample) => sample.evidenceKey === coreId),
    true
  );
  assert.equal(
    store
      .liveSamples(dad.id)
      .some((sample) => sample.evidenceKey === coreId && sample.retiredAt == null),
    false
  );
});

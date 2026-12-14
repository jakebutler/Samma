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
    {
      id: "cccccccc-cccc-4ccc-8ccc-cccccccccc01",
      noteId: note.id,
      sessionId: "session-1",
      startMs: 2000,
      endMs: 3000,
      clusterId: "speaker_2",
      embedding: asBuffer(ones()),
      embeddingVersion: EMBEDDING_VERSION,
      source: "system",
    },
  ]);
  db.saveNoteSpeakerEmbeddings(note.id, {
    speaker_1: asBuffer(ones()),
    speaker_2: asBuffer(zeros()),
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

test("timestamp-only lines train the overlapped window and leave the rest of the cluster", (t) => {
  const db = createDb(t);
  if (!db) return;
  const dad = db.createPerson({
    displayName: "Dad",
    email: "dad-stamp@example.com",
    source: "manual",
  });
  const brother = db.createPerson({
    displayName: "Brother",
    email: "brother-stamp@example.com",
    source: "manual",
  });
  const transcript = [
    { id: "a", speaker: "speaker_1", text: "one", source: "system", timestamp: 0 },
    { id: "b", speaker: "speaker_1", text: "two", source: "system", timestamp: 1000 },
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
  const coreId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const laterId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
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
      id: laterId,
      noteId: note.id,
      sessionId: "session-1",
      startMs: 5000,
      endMs: 8000,
      clusterId: "speaker_1",
      embedding: asBuffer(zeros()),
      embeddingVersion: EMBEDDING_VERSION,
      source: "system",
    },
  ]);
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
    evidenceKey: laterId,
    evidenceId: laterId,
    noteId: note.id,
    speakerId: "speaker_1",
    source: "user_lines",
    embedding: zeros(),
    now: 1_100,
  });
  const result = db.applySpeakerCorrection({
    noteId: note.id,
    intent: "reassign",
    speakerId: "speaker_1",
    segmentIds: ["a"],
    displayName: "Dad",
    personId: dad.id,
    now: 5_000,
  });
  assert.equal(result.success, true);
  assert.equal(result.voiceLearned, true);
  assert.ok(store.liveSamples(dad.id).some((sample) => sample.evidenceKey === coreId));
  assert.ok(store.liveSamples(brother.id).some((sample) => sample.evidenceKey === laterId));
});

test("rename undo restores the mapping and leaves the profile voice in place", (t) => {
  const db = createDb(t);
  if (!db) return;
  const transcript = [
    {
      id: "a",
      speaker: "speaker_1",
      text: "one",
      source: "system",
      timestamp: 0,
      endTimestamp: 1000,
      suggestedName: "Maybe",
      suggestedProfileId: 4,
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
  const voice = asBuffer(ones());
  const profile = db.upsertSpeakerProfile("Brother", "brother-rename@example.com", voice);
  const beforeVoice = Buffer.from(
    db.db.prepare("SELECT embedding FROM speaker_profiles WHERE id = ?").get(profile.id).embedding
  );
  db.setSpeakerMapping(note.id, "speaker_1", profile.id, "Brother");
  db.replaceVoiceEvidence(note.id, "session-1", [
    {
      id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
      noteId: note.id,
      sessionId: "session-1",
      startMs: 0,
      endMs: 1000,
      clusterId: "speaker_1",
      embedding: voice,
      embeddingVersion: EMBEDDING_VERSION,
      source: "system",
    },
  ]);
  const result = db.applySpeakerCorrection({
    noteId: note.id,
    intent: "rename",
    speakerId: "speaker_1",
    displayName: "Dad",
    profileId: profile.id,
    now: 5_000,
  });
  assert.equal(result.success, true);
  const renamed = db.db
    .prepare("SELECT display_name, embedding FROM speaker_profiles WHERE id = ?")
    .get(profile.id);
  assert.equal(renamed.display_name, "Dad");
  assert.deepEqual(Buffer.from(renamed.embedding), beforeVoice);
  assert.equal(
    db.getSpeakerMappings(note.id).find((row) => row.speaker_id === "speaker_1").display_name,
    "Dad"
  );
  const undone = db.undoSpeakerCorrection(result.correctionId, 6_000);
  assert.equal(undone.undone, true);
  assert.equal(
    db.db.prepare("SELECT display_name FROM speaker_profiles WHERE id = ?").get(profile.id)
      .display_name,
    "Brother"
  );
  assert.equal(
    db.getSpeakerMappings(note.id).find((row) => row.speaker_id === "speaker_1").display_name,
    "Brother"
  );
  const restored = JSON.parse(db.getNote(note.id).transcript);
  assert.equal(restored[0].suggestedName, "Maybe");
  assert.equal(restored[0].suggestedProfileId, 4);
  assert.equal(restored[0].speakerName, undefined);
});

test("a refused correction does not keep the renamed profile", (t) => {
  const db = createDb(t);
  if (!db) return;
  const dad = db.createPerson({
    displayName: "Dad",
    email: "dad-refuse@example.com",
    source: "manual",
  });
  const holder = db.createPerson({
    displayName: "Ada",
    email: "ada-hold@example.com",
    source: "manual",
  });
  const transcript = [
    {
      id: "a",
      speaker: "speaker_1",
      text: "one",
      source: "system",
      timestamp: 0,
      endTimestamp: 1000,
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
  const evidenceId = "ffffffff-ffff-4fff-8fff-ffffffffffff";
  db.replaceVoiceEvidence(note.id, "session-1", [
    {
      id: evidenceId,
      noteId: note.id,
      sessionId: "session-1",
      startMs: 0,
      endMs: 1000,
      clusterId: "speaker_1",
      embedding: asBuffer(ones()),
      embeddingVersion: EMBEDDING_VERSION,
      source: "system",
    },
  ]);
  const profile = db.upsertSpeakerProfile(
    "Brother",
    "brother-refuse@example.com",
    asBuffer(zeros())
  );
  db.setSpeakerMapping(note.id, "speaker_1", profile.id, "Brother");
  db._voiceLedger().recordSample({
    personId: holder.id,
    evidenceKey: evidenceId,
    evidenceId,
    noteId: note.id,
    speakerId: "speaker_1",
    source: "user_lines",
    embedding: ones(),
    now: 1_000,
  });
  const result = db.applySpeakerCorrection({
    noteId: note.id,
    intent: "rename",
    speakerId: "speaker_1",
    displayName: "Dad",
    personId: dad.id,
    profileId: profile.id,
    now: 5_000,
  });
  assert.equal(result.success, false);
  assert.equal(
    db.db.prepare("SELECT display_name FROM speaker_profiles WHERE id = ?").get(profile.id)
      .display_name,
    "Brother"
  );
  assert.equal(
    db.getSpeakerMappings(note.id).find((row) => row.speaker_id === "speaker_1").display_name,
    "Brother"
  );
});

test("undoing an older correction does not overwrite a newer one", (t) => {
  const db = createDb(t);
  if (!db) return;
  const transcript = [
    {
      id: "a",
      speaker: "speaker_1",
      text: "one",
      source: "system",
      timestamp: 0,
      endTimestamp: 1000,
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
  const first = db.applySpeakerCorrection({
    noteId: note.id,
    intent: "rename",
    speakerId: "speaker_1",
    displayName: "Dad",
    now: 5_000,
  });
  assert.equal(first.success, true);
  const second = db.applySpeakerCorrection({
    noteId: note.id,
    intent: "rename",
    speakerId: "speaker_1",
    displayName: "Mom",
    now: 6_000,
  });
  assert.equal(second.success, true);
  const open = db.openSpeakerCorrection(note.id, 6_500);
  assert.equal(open.voiceLearned, false);
  const undone = db.undoSpeakerCorrection(first.correctionId, 7_000);
  assert.equal(undone.undone, false);
  assert.equal(undone.reason, "superseded");
  const kept = JSON.parse(db.getNote(note.id).transcript);
  assert.equal(kept[0].speakerName, "Mom");
  assert.equal(
    db.getSpeakerMappings(note.id).find((row) => row.speaker_id === "speaker_1").display_name,
    "Mom"
  );
});

test("a typed rename keeps the matched profile and vetoes it", (t) => {
  const db = createDb(t);
  if (!db) return;
  const transcript = [
    {
      id: "a",
      speaker: "speaker_1",
      text: "one",
      source: "system",
      timestamp: 0,
      endTimestamp: 1000,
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
  const evidenceId = "dddddddd-dddd-4ddd-8ddd-dddddddddd01";
  const voice = asBuffer(ones());
  db.replaceVoiceEvidence(note.id, "session-1", [
    {
      id: evidenceId,
      noteId: note.id,
      sessionId: "session-1",
      startMs: 0,
      endMs: 1000,
      clusterId: "speaker_1",
      embedding: voice,
      embeddingVersion: EMBEDDING_VERSION,
      source: "system",
    },
  ]);
  const profile = db.upsertSpeakerProfile("Alice", "alice-typed@example.com", voice);
  const alice = db._personByLegacyProfile(profile.id);
  db.setSpeakerMapping(note.id, "speaker_1", profile.id, "Alice");
  db._voiceLedger().recordSample({
    personId: alice.id,
    evidenceKey: evidenceId,
    evidenceId,
    noteId: note.id,
    speakerId: "speaker_1",
    source: "user_lines",
    embedding: ones(),
    now: 1_000,
  });

  const result = db.applySpeakerCorrection({
    noteId: note.id,
    intent: "rename",
    speakerId: "speaker_1",
    displayName: "Bob",
    now: 5_000,
  });
  assert.equal(result.success, true);
  assert.equal(
    db.db.prepare("SELECT display_name FROM speaker_profiles WHERE id = ?").get(profile.id)
      .display_name,
    "Alice"
  );
  assert.equal(
    db.db.prepare("SELECT display_name FROM people WHERE id = ?").get(alice.id).display_name,
    "Alice"
  );
  const bob = db.db
    .prepare("SELECT id FROM people WHERE display_name = ? AND deleted_at IS NULL")
    .get("Bob");
  assert.ok(bob);
  assert.notEqual(bob.id, alice.id);
  const mapping = db.getSpeakerMappings(note.id).find((row) => row.speaker_id === "speaker_1");
  assert.equal(mapping.display_name, "Bob");
  assert.notEqual(mapping.profile_id, profile.id);
  const store = db._voiceLedger();
  assert.ok(store.liveSamples(bob.id).some((sample) => sample.evidenceKey === evidenceId));
  assert.equal(store.liveSamples(alice.id).length, 0);
  const veto = db.db
    .prepare(
      "SELECT COUNT(*) AS n FROM voice_samples WHERE person_id = ? AND polarity = 'negative'"
    )
    .get(alice.id).n;
  assert.ok(veto >= 1);
  const open = db.openSpeakerCorrection(note.id, 5_500);
  assert.equal(open.voiceLearned, true);
});

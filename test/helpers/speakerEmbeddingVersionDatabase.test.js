const test = require("node:test");
const assert = require("node:assert/strict");

const { createDb } = require("./harness/db.js");
const DatabaseManager = require("../../src/helpers/database.js");
const { EMBEDDING_DIM, EMBEDDING_VERSION } = require("../../src/constants/speakerDetection.json");

// The embedding model before the zh-en CAM++ wrote 512 values.
const LEGACY_DIM = 512;
const voice = (dim, value) => Buffer.from(new Float32Array(dim).fill(value).buffer);
const valuesOf = (profile) =>
  new Float32Array(
    profile.embedding.buffer,
    profile.embedding.byteOffset,
    profile.embedding.byteLength / 4
  );

// A profile as an earlier build stored it, or one in the current version.
function insertProfile(db, name, { email = null, version = null, samples = 1, value = 1 } = {}) {
  const dim = version === EMBEDDING_VERSION ? EMBEDDING_DIM : LEGACY_DIM;
  return db.db
    .prepare(
      "INSERT INTO speaker_profiles (display_name, email, embedding, embedding_version, sample_count) VALUES (?, ?, ?, ?, ?)"
    )
    .run(name, email, voice(dim, value), version, samples).lastInsertRowid;
}

const profileRow = (db, id) => db.db.prepare("SELECT * FROM speaker_profiles WHERE id = ?").get(id);

test("a database from an earlier build gains the version column, its rows left stale", (t) => {
  const db = createDb(t);
  if (!db) return;
  const note = db.saveNote("Meeting", "", "meeting").note;
  db.db.exec("ALTER TABLE speaker_profiles DROP COLUMN embedding_version");
  db.db.exec("ALTER TABLE note_speaker_embeddings DROP COLUMN embedding_version");
  db.db
    .prepare("INSERT INTO speaker_profiles (display_name, embedding) VALUES (?, ?)")
    .run("Alice", voice(LEGACY_DIM, 1));
  db.db
    .prepare(
      "INSERT INTO note_speaker_embeddings (note_id, speaker_id, embedding) VALUES (?, ?, ?)"
    )
    .run(note.id, "speaker_0", voice(LEGACY_DIM, 1));
  db.db.close();

  const upgraded = new DatabaseManager();
  t.after(() => upgraded.db.close());

  assert.equal(profileRow(upgraded, 1).embedding_version, null);
  assert.deepEqual(upgraded.getSpeakerProfiles(true), []);
  assert.deepEqual(
    upgraded.getSpeakerProfiles().map((profile) => profile.display_name),
    ["Alice"]
  );
  assert.deepEqual(upgraded.getNoteSpeakerEmbeddings(note.id), []);
});

test("only current-version voices are returned for matching", (t) => {
  const db = createDb(t);
  if (!db) return;
  const note = db.saveNote("Meeting", "", "meeting").note;
  insertProfile(db, "Stale");
  insertProfile(db, "Current", { version: EMBEDDING_VERSION });
  db.db
    .prepare(
      "INSERT INTO note_speaker_embeddings (note_id, speaker_id, embedding) VALUES (?, ?, ?)"
    )
    .run(note.id, "speaker_0", voice(LEGACY_DIM, 1));
  db.saveNoteSpeakerEmbeddings(note.id, { speaker_1: voice(EMBEDDING_DIM, 1) });

  assert.deepEqual(
    db.getSpeakerProfiles(true).map((profile) => profile.display_name),
    ["Current"]
  );
  assert.equal(db.getSpeakerProfiles().length, 2);
  assert.deepEqual(
    db.getNoteSpeakerEmbeddings(note.id).map((row) => [row.speaker_id, row.embedding_version]),
    [["speaker_1", EMBEDDING_VERSION]]
  );
});

test("labeling a stale profile replaces its voice in place, then blends as before", (t) => {
  const db = createDb(t);
  if (!db) return;
  const id = insertProfile(db, "Alice", { email: "alice@example.com", samples: 12 });

  const enrolled = db.upsertSpeakerProfile("Alice", null, voice(EMBEDDING_DIM, 1), id);
  assert.equal(enrolled.id, id);
  assert.equal(enrolled.email, "alice@example.com");
  assert.equal(enrolled.embedding_version, EMBEDDING_VERSION);
  assert.equal(enrolled.sample_count, 1);
  assert.deepEqual([...new Set(valuesOf(enrolled))], [1]);

  const blended = db.upsertSpeakerProfile("Alice", null, voice(EMBEDDING_DIM, 0), id);
  assert.equal(blended.sample_count, 2);
  assert.equal(valuesOf(blended).length, EMBEDDING_DIM);
  assert.ok(Math.abs(valuesOf(blended)[0] - 0.7) < 1e-6);
});

// Sharing an email used to merge the two profiles and blend their embeddings.
test("attaching an email another profile already has leaves both voices intact", (t) => {
  const db = createDb(t);
  if (!db) return;

  const first = insertProfile(db, "Mom", {
    email: "family@example.com",
    version: EMBEDDING_VERSION,
    samples: 4,
    value: 1,
  });
  const second = insertProfile(db, "Dad", { version: EMBEDDING_VERSION, samples: 2, value: 0 });
  const attached = db.attachEmailToProfile(second, "family@example.com");
  assert.equal(attached.id, second);
  assert.equal(attached.email, "family@example.com");
  assert.equal(attached.sample_count, 2);
  assert.equal(profileRow(db, first).display_name, "Mom");
  assert.equal(profileRow(db, first).sample_count, 4);
  assert.deepEqual([...new Set(valuesOf(profileRow(db, first)))], [1]);
  assert.deepEqual([...new Set(valuesOf(attached))], [0]);
});

// A note recorded before the current embeddings has no voice to enroll.
test("a label without a voice links the person's profile and never creates one", (t) => {
  const db = createDb(t);
  if (!db) return;
  const alice = insertProfile(db, "Alice", { email: "alice@example.com" });
  const bob = insertProfile(db, "Bob");

  assert.equal(db.linkSpeakerProfile("Someone", null, alice).id, alice);
  assert.equal(db.linkSpeakerProfile("Ali", "Alice@Example.com"), null);
  assert.equal(db.linkSpeakerProfile("Bob", null), null);
  assert.equal(db.linkSpeakerProfile("Carol", "carol@example.com"), null);
  assert.equal(db.getSpeakerProfiles().length, 2);

  const withEmail = db.linkSpeakerProfile("Dad", "bob@example.com", bob);
  assert.equal(withEmail.id, bob);
  assert.equal(withEmail.email, "bob@example.com");
  assert.equal(profileRow(db, alice).display_name, "Alice");
  assert.equal(profileRow(db, bob).display_name, "Bob");
});

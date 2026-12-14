const test = require("node:test");
const assert = require("node:assert/strict");

const { createDb } = require("./harness/db.js");
const DatabaseManager = require("../../src/helpers/database.js");
const { EMBEDDING_DIM, EMBEDDING_VERSION } = require("../../src/constants/speakerDetection.json");

const voice = (value) => Buffer.from(new Float32Array(EMBEDDING_DIM).fill(value).buffer);
const valuesOf = (profile) =>
  new Float32Array(
    profile.embedding.buffer,
    profile.embedding.byteOffset,
    profile.embedding.byteLength / 4
  );

function insertProfile(db, name, { email = null, value = 1 } = {}) {
  return db.db
    .prepare(
      "INSERT INTO speaker_profiles (display_name, email, embedding, embedding_version, sample_count) VALUES (?, ?, ?, ?, 1)"
    )
    .run(name, email, voice(value), EMBEDDING_VERSION).lastInsertRowid;
}

test("two people can share an email and a display name without blending voices", (t) => {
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
  assert.notEqual(mom.id, dad.id);
  assert.equal(mom.display_name, "Sam");
  assert.equal(dad.display_name, "Sam");
  assert.equal(
    db.db
      .prepare("SELECT COUNT(*) AS n FROM person_invite_contacts WHERE email = ?")
      .get("family@example.com").n,
    2
  );

  const first = db.upsertSpeakerProfile("Sam", "family@example.com", voice(1));
  const second = db.upsertSpeakerProfile("Sam", "family@example.com", voice(0));
  assert.notEqual(first.id, second.id);
  assert.equal(first.sample_count, 1);
  assert.equal(second.sample_count, 1);
  assert.deepEqual([...new Set(valuesOf(first))], [1]);
  assert.deepEqual([...new Set(valuesOf(second))], [0]);

  const renamed = db.upsertSpeakerProfile("Dad", "family@example.com", voice(0.5), 999999);
  assert.notEqual(renamed.id, first.id);
  assert.equal(
    db.db.prepare("SELECT display_name FROM speaker_profiles WHERE id = ?").get(first.id)
      .display_name,
    "Sam"
  );
});

test("a room email never creates a person, and can still be linked to one", (t) => {
  const db = createDb(t);
  if (!db) return;
  assert.equal(
    db.createPerson({
      displayName: "Board",
      email: "board@resource.calendar.google.com",
    }),
    null
  );
  assert.equal(db.listPeople().length, 0);

  const ada = db.createPerson({ displayName: "Ada", email: "ada@example.com", source: "manual" });
  db.linkPersonInviteContact(ada.id, "board@resource.calendar.google.com", "calendar");
  assert.deepEqual(
    db.listPeople().map((person) => person.display_name),
    ["Ada"]
  );
  assert.equal(
    db.db
      .prepare("SELECT COUNT(*) AS n FROM person_invite_contacts WHERE email = ?")
      .get("board@resource.calendar.google.com").n,
    1
  );
  assert.deepEqual(db.preferredPeopleForInvite([{ email: "ada@example.com" }]), [ada.id]);
  assert.deepEqual(
    db.preferredPeopleForInvite([{ email: "board@resource.calendar.google.com", resource: true }]),
    []
  );
});

test("a non-uuid person id is refused", (t) => {
  const db = createDb(t);
  if (!db) return;
  assert.throws(() => db.createPerson({ id: "7", displayName: "Dad" }), /UUID/);
});

test("opening a v8 database adds people and leaves speaker profiles in place", (t) => {
  const db = createDb(t);
  if (!db) return;
  const mom = insertProfile(db, "Mom", { email: "family@example.com", value: 0.25 });
  const dad = insertProfile(db, "Dad", { email: "family@example.com", value: 0.5 });
  insertProfile(db, "Board", { email: "board@resource.calendar.google.com", value: 1 });
  const momEmbedding = Buffer.from(
    db.db.prepare("SELECT embedding FROM speaker_profiles WHERE id = ?").get(mom).embedding
  );
  db.db.exec("DELETE FROM person_invite_contacts");
  db.db.exec("DELETE FROM people");
  db.db.pragma("user_version = 8");
  db.db.close();

  const upgraded = new DatabaseManager();
  t.after(() => upgraded.db.close());
  assert.equal(upgraded.db.pragma("user_version", { simple: true }), 9);
  const profiles = upgraded.db
    .prepare("SELECT id, display_name, embedding FROM speaker_profiles")
    .all();
  assert.equal(profiles.length, 3);
  assert.deepEqual(Buffer.from(profiles.find((row) => row.id === mom).embedding), momEmbedding);
  const people = upgraded.listPeople();
  assert.deepEqual(people.map((person) => person.display_name).sort(), ["Dad", "Mom"]);
  assert.deepEqual(people.map((person) => person.legacy_profile_id).sort(), [mom, dad].sort());
  assert.ok(people.every((person) => /^[0-9a-f-]{36}$/i.test(person.id)));
  assert.deepEqual(
    upgraded.db
      .prepare("SELECT email FROM person_invite_contacts ORDER BY person_id")
      .all()
      .map((row) => row.email),
    ["family@example.com", "family@example.com"]
  );
});

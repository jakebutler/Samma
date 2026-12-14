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
  assert.deepEqual(db.preferredPeopleForInvite([{ email: "ada@example.com" }]), {
    strong: [ada.id],
    weak: [],
  });
  assert.deepEqual(
    db.preferredPeopleForInvite([{ email: "board@resource.calendar.google.com", resource: true }]),
    { strong: [], weak: [ada.id] }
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
  assert.equal(upgraded.db.pragma("user_version", { simple: true }), 10);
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

const peopleNamed = (db, email) =>
  db.db
    .prepare(
      `SELECT people.id, people.display_name, people.legacy_profile_id
       FROM people
       JOIN person_invite_contacts ON person_invite_contacts.person_id = people.id
       WHERE person_invite_contacts.email = ? AND people.deleted_at IS NULL
       ORDER BY people.created_at, people.id`
    )
    .all(email);

test("a person already linked without a profile takes the next label", (t) => {
  const db = createDb(t);
  if (!db) return;
  const bob = db.createPerson({
    displayName: "Bob",
    email: "bob@example.com",
    source: "manual",
  });
  const profile = db.upsertSpeakerProfile("Bob", "bob@example.com", voice(1));
  assert.equal(
    db.db.prepare("SELECT legacy_profile_id FROM people WHERE id = ?").get(bob.id)
      .legacy_profile_id,
    profile.id
  );
  const again = db.upsertSpeakerProfile("Bob", "bob@example.com", voice(0));
  assert.equal(again.id, profile.id);
  assert.equal(again.sample_count, 2);
  assert.equal(peopleNamed(db, "bob@example.com").length, 1);
});

test("labeling Bob twice with the same email reuses one profile", (t) => {
  const db = createDb(t);
  if (!db) return;
  const first = db.upsertSpeakerProfile("Bob", "bob@example.com", voice(1));
  const second = db.upsertSpeakerProfile("Bob", "Bob@Example.com", voice(0));
  assert.equal(second.id, first.id);
  assert.equal(second.sample_count, 2);
  assert.ok(Math.abs(valuesOf(second)[0] - 0.7) < 1e-6);
  const linked = peopleNamed(db, "bob@example.com");
  assert.equal(linked.length, 1);
  assert.equal(linked[0].display_name, "Bob");
  assert.equal(linked[0].legacy_profile_id, first.id);
});

test("two people on one email with different names are not blended", (t) => {
  const db = createDb(t);
  if (!db) return;
  const momId = insertProfile(db, "Mom", { email: "family@example.com", value: 1 });
  const dadId = insertProfile(db, "Dad", { email: "family@example.com", value: 0 });
  db.createPerson({
    displayName: "Mom",
    email: "family@example.com",
    source: "manual",
    legacyProfileId: momId,
  });
  db.createPerson({
    displayName: "Dad",
    email: "family@example.com",
    source: "manual",
    legacyProfileId: dadId,
  });

  const momAgain = db.upsertSpeakerProfile("Mom", "family@example.com", voice(0.2));
  assert.equal(momAgain.id, momId);
  assert.equal(
    db.db.prepare("SELECT display_name, sample_count FROM speaker_profiles WHERE id = ?").get(dadId)
      .display_name,
    "Dad"
  );
  assert.deepEqual(
    [...new Set(valuesOf(db.db.prepare("SELECT * FROM speaker_profiles WHERE id = ?").get(dadId)))],
    [0]
  );

  const stranger = db.upsertSpeakerProfile("Sam", "family@example.com", voice(0.5));
  assert.notEqual(stranger.id, momId);
  assert.notEqual(stranger.id, dadId);
  assert.equal(stranger.sample_count, 1);
  assert.equal(peopleNamed(db, "family@example.com").length, 3);
});

test("a later one-to-one label reuses the profile already linked to that person", (t) => {
  const db = createDb(t);
  if (!db) return;
  const profileId = insertProfile(db, "Ann", { email: "ann@example.com", value: 1 });
  const ann = db.createPerson({
    displayName: "Ann",
    email: "ann@example.com",
    source: "profile",
    legacyProfileId: profileId,
  });
  const again = db.upsertSpeakerProfile("Ann", "ann@example.com", voice(0));
  assert.equal(again.id, profileId);
  assert.equal(again.sample_count, 2);
  assert.equal(peopleNamed(db, "ann@example.com").length, 1);
  assert.equal(peopleNamed(db, "ann@example.com")[0].id, ann.id);
});

test("bob and Bob on one email reuse one profile", (t) => {
  const db = createDb(t);
  if (!db) return;
  const first = db.upsertSpeakerProfile("bob", "bob@example.com", voice(1));
  const second = db.upsertSpeakerProfile("Bob", "bob@example.com", voice(0));
  assert.equal(second.id, first.id);
  assert.equal(second.sample_count, 2);
  assert.equal(second.display_name, "Bob");
  const linked = peopleNamed(db, "bob@example.com");
  assert.equal(linked.length, 1);
  assert.equal(linked[0].display_name, "Bob");
  assert.equal(linked[0].legacy_profile_id, first.id);
});

test("labeling Mom then Dad on one email does not blend Mom's voice", (t) => {
  const db = createDb(t);
  if (!db) return;
  const mom = db.upsertSpeakerProfile("Mom", "family@example.com", voice(1));
  const momEmbedding = Buffer.from(mom.embedding);
  const dad = db.upsertSpeakerProfile("Dad", "family@example.com", voice(0));
  assert.notEqual(dad.id, mom.id);
  assert.equal(dad.display_name, "Dad");
  assert.equal(dad.sample_count, 1);
  assert.deepEqual([...new Set(valuesOf(dad))], [0]);
  const momAfter = db.db.prepare("SELECT * FROM speaker_profiles WHERE id = ?").get(mom.id);
  assert.equal(momAfter.display_name, "Mom");
  assert.equal(momAfter.sample_count, 1);
  assert.deepEqual(Buffer.from(momAfter.embedding), momEmbedding);
  const people = peopleNamed(db, "family@example.com");
  assert.deepEqual(people.map((person) => person.display_name).sort(), ["Dad", "Mom"]);
  assert.deepEqual(
    people.map((person) => person.legacy_profile_id).sort(),
    [mom.id, dad.id].sort()
  );
});

test("a different name on a voiceless person's email creates a new person", (t) => {
  const db = createDb(t);
  if (!db) return;
  const mom = db.createPerson({
    displayName: "Mom",
    email: "family@example.com",
    source: "manual",
  });
  const dad = db.upsertSpeakerProfile("Dad", "family@example.com", voice(1));
  const momAfter = db.db
    .prepare("SELECT display_name, legacy_profile_id FROM people WHERE id = ?")
    .get(mom.id);
  assert.equal(momAfter.display_name, "Mom");
  assert.equal(momAfter.legacy_profile_id, null);
  const people = peopleNamed(db, "family@example.com");
  assert.equal(people.length, 2);
  const dadPerson = people.find((person) => person.display_name === "Dad");
  assert.equal(dadPerson.legacy_profile_id, dad.id);
  assert.notEqual(dadPerson.id, mom.id);
});

test("a different display name on an enrolled email does not rename or blend", (t) => {
  const db = createDb(t);
  if (!db) return;
  const profileId = insertProfile(db, "Ann", { email: "ann@example.com", value: 1 });
  const ann = db.createPerson({
    displayName: "Ann",
    email: "ann@example.com",
    source: "profile",
    legacyProfileId: profileId,
  });
  const before = Buffer.from(
    db.db.prepare("SELECT embedding FROM speaker_profiles WHERE id = ?").get(profileId).embedding
  );
  const annie = db.upsertSpeakerProfile("Annie", "ann@example.com", voice(0));
  assert.notEqual(annie.id, profileId);
  assert.equal(annie.display_name, "Annie");
  assert.equal(annie.sample_count, 1);
  const annAfter = db.db.prepare("SELECT * FROM speaker_profiles WHERE id = ?").get(profileId);
  assert.equal(annAfter.display_name, "Ann");
  assert.equal(annAfter.sample_count, 1);
  assert.deepEqual(Buffer.from(annAfter.embedding), before);
  assert.equal(
    db.db.prepare("SELECT display_name FROM people WHERE id = ?").get(ann.id).display_name,
    "Ann"
  );
  assert.equal(peopleNamed(db, "ann@example.com").length, 2);
});

test("a manual resource-domain address can be a person", (t) => {
  const db = createDb(t);
  if (!db) return;
  const board = db.createPerson({
    displayName: "Board",
    email: "board@resource.calendar.google.com",
    source: "manual",
  });
  assert.equal(board.display_name, "Board");
  assert.equal(
    db.db.prepare("SELECT source FROM person_invite_contacts WHERE person_id = ?").get(board.id)
      .source,
    "manual"
  );
});

test("clearing a profile email drops its profile-sourced invite link", (t) => {
  const db = createDb(t);
  if (!db) return;
  const profile = db.upsertSpeakerProfile("Bob", "bob@example.com", voice(1));
  const person = db.db.prepare("SELECT id FROM people WHERE legacy_profile_id = ?").get(profile.id);
  db.linkPersonInviteContact(person.id, "shared@example.com", "calendar");
  const cleared = db.attachEmailToProfile(profile.id, "");
  assert.equal(cleared.email, null);
  assert.equal(
    db.db
      .prepare("SELECT COUNT(*) AS n FROM person_invite_contacts WHERE person_id = ? AND email = ?")
      .get(person.id, "bob@example.com").n,
    0
  );
  assert.equal(
    db.db
      .prepare("SELECT source FROM person_invite_contacts WHERE person_id = ? AND email = ?")
      .get(person.id, "shared@example.com").source,
    "calendar"
  );
});

test("deleteAccountData removes the account's people and invite links", (t) => {
  const db = createDb(t);
  if (!db) return;
  db.setActiveAccountId("acct");
  const bob = db.createPerson({
    displayName: "Bob",
    email: "bob@example.com",
    source: "manual",
  });
  const legacyId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  db.db
    .prepare("INSERT INTO people (id, display_name, account_id) VALUES (?, 'Legacy', NULL)")
    .run(legacyId);
  db.setActiveAccountId("other");
  const ada = db.createPerson({
    displayName: "Ada",
    email: "ada@example.com",
    source: "manual",
  });
  db.setActiveAccountId("acct");
  db.deleteAccountData("acct");
  assert.deepEqual(
    db.db
      .prepare("SELECT id FROM people ORDER BY display_name")
      .all()
      .map((row) => row.id),
    [ada.id, legacyId]
  );
  assert.equal(
    db.db
      .prepare("SELECT COUNT(*) AS n FROM person_invite_contacts WHERE person_id = ?")
      .get(bob.id).n,
    0
  );

  db.setActiveAccountId("other");
  db.deleteAccountData("other");
  assert.deepEqual(db.db.prepare("SELECT id FROM people").all(), []);
});

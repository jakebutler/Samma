const test = require("node:test");
const assert = require("node:assert/strict");

const { createDb } = require("./harness/db.js");

const DAD = "11111111-1111-4111-8111-111111111111";
const MOM = "22222222-2222-4222-8222-222222222222";

test("saving a transcript records people present and a hidden rename marks the summary stale", async (t) => {
  const db = createDb(t);
  if (!db) return;
  const peoplePresent = await import("../../src/helpers/peoplePresent.js");
  const { summaryContentHash } = peoplePresent.summaryContentHash
    ? peoplePresent
    : peoplePresent.default;
  const content = "notes";
  const transcript = JSON.stringify([
    { personId: DAD, speakerName: "Dad", text: `${"x".repeat(80)}Mom` },
  ]);
  const { note } = db.saveNote("Family", content, "meeting", null, null, null, null, transcript);
  const stored = summaryContentHash(`${content}\n${transcript}`);
  db.updateNote(note.id, {
    enhanced_content: "Dad will send the notes",
    enhanced_at_content_hash: stored,
    transcript,
  });

  const renamed = JSON.stringify([
    { personId: DAD, speakerName: "Dad", text: `${"x".repeat(80)}Dan` },
  ]);
  assert.equal(summaryContentHash(`${content}\n${renamed}`), stored);
  const saved = db.updateNote(note.id, { transcript: renamed });
  assert.equal(saved.success, true);
  assert.deepEqual(JSON.parse(saved.note.people_present), [{ personId: DAD, name: "Dad" }]);
  assert.equal(saved.note.enhanced_at_content_hash, `${stored}\nstale`);
  assert.notEqual(
    summaryContentHash(`${content}\n${renamed}`),
    saved.note.enhanced_at_content_hash
  );
});

test("a transcript without person ids leaves names another device already stored", (t) => {
  const db = createDb(t);
  if (!db) return;
  const present = JSON.stringify([{ personId: DAD, name: "Dad" }]);
  const { note } = db.saveNote("Family", "", "meeting", null, null, null, null, "[]");
  db.updateNote(note.id, { people_present: present });
  const saved = db.updateNote(note.id, {
    transcript: JSON.stringify([{ speakerName: "Speaker 1", text: "hi" }]),
  });
  assert.equal(saved.note.people_present, present);
});

test("people_present syncs as a note field of person ids and names", (t) => {
  const db = createDb(t);
  if (!db) return;
  const noteAdapter = require("../../src/helpers/sync/adapters/note.js");
  const present = JSON.stringify([
    { personId: DAD, name: "Dad" },
    { personId: MOM, name: "Mom" },
  ]);
  const { note } = db.saveNote("Family", "body", "meeting");
  db.updateNote(note.id, { people_present: present });
  const row = db.getNote(note.id);
  const fields = noteAdapter.toFields(db, row);
  assert.deepEqual(fields.people_present, [
    { personId: DAD, name: "Dad" },
    { personId: MOM, name: "Mom" },
  ]);
});

test("two people can share one invite address", (t) => {
  const db = createDb(t);
  if (!db) return;
  db.createPerson({ displayName: "Dad", email: "family@home.test", source: "manual" });
  db.createPerson({ displayName: "Mom", email: "family@home.test", source: "manual" });
  const counts = db.emailShareCounts();
  assert.equal(counts.get("family@home.test"), 2);
});

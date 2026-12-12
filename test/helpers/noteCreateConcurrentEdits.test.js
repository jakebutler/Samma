const test = require("node:test");
const assert = require("node:assert/strict");
const { createDb } = require("./harness/db.js");
function fresh(db) {
  const note = db.saveNote("Lost first response", "Original content").note;
  db.updateNote(note.id, {
    enhanced_content: "Original summary",
    enhancement_prompt: "Original prompt",
    enhanced_at_content_hash: "original-hash",
    enhancement_template_id: "original-template",
    transcript: "Protected transcript",
  });
  return db.getNote(note.id);
}

test("local edit generations migrate additively, survive reopen, and reject renderer overrides", (t) => {
  const db = createDb(t);
  if (!db) return;
  const snapshot = fresh(db);
  db.db.exec("ALTER TABLE notes DROP COLUMN content_edit_generation");
  db.db.exec("ALTER TABLE notes DROP COLUMN enhanced_content_edit_generation");
  db.db.close();
  db.initDatabase();
  assert.equal(db.getNote(snapshot.id).content_edit_generation, 0);
  assert.equal(db.getNote(snapshot.id).enhanced_content_edit_generation, 0);
  db.updateNote(snapshot.id, { content: "New text", content_edit_generation: 90 });
  db.updateNote(snapshot.id, { enhancement_template_id: "New template" });
  db.updateNote(snapshot.id, { title: "Only title", enhanced_content_edit_generation: 90 });
  db.db.close();
  db.initDatabase();
  assert.equal(db.getNote(snapshot.id).content_edit_generation, 1);
  assert.equal(db.getNote(snapshot.id).enhanced_content_edit_generation, 1);
});

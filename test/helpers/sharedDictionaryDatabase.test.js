const test = require("node:test");
const assert = require("node:assert/strict");
const { createDb } = require("./harness/db.js");

test("the local shared dictionary reads each workspace's saved entries and hides", (t) => {
  const db = createDb(t);
  if (!db) return;
  const time = "2026-10-20T10:00:00.000Z";
  const entry = db.db.prepare(
    "INSERT INTO shared_dictionary_entries (cloud_id, workspace_id, space_id, word, added_by_user_id, created_at, updated_at) VALUES (?, ?, ?, ?, 'user-1', ?, ?)"
  );
  entry.run("e1", "workspace", "space", "Parakeet", time, time);
  entry.run("e2", "other", null, "Other", time, time);
  db.db
    .prepare(
      "INSERT INTO shared_dictionary_hides (entry_id, workspace_id, updated_at) VALUES ('e1', 'workspace', ?)"
    )
    .run(time);
  assert.deepEqual(db.getSharedDictionary("workspace"), {
    entries: [
      {
        cloudId: "e1",
        spaceId: "space",
        word: "Parakeet",
        addedByUserId: "user-1",
        createdAt: time,
        updatedAt: time,
      },
    ],
    hiddenIds: ["e1"],
    meta: null,
  });
  assert.ok(
    db.db
      .prepare("PRAGMA index_list(shared_dictionary_hides)")
      .all()
      .some((row) => row.name === "idx_shared_dictionary_hides_workspace")
  );
  assert.deepEqual(
    db.getSharedDictionary("other").entries.map((row) => row.word),
    ["Other"]
  );
});

test("a local re-add clears a legacy personal word's sharing marker", (t) => {
  const db = createDb(t);
  if (!db) return;
  const time = "2026-10-20T12:00:00.000Z";
  db.applyDictionaryChanges({ add: ["Qdrant"] });
  db.db
    .prepare(
      "UPDATE custom_dictionary SET shared_at = ?, cloud_id = 'cloud-1', sync_status = 'synced' WHERE word = 'Qdrant'"
    )
    .run(time);
  const row = db.db.prepare("SELECT * FROM custom_dictionary WHERE word = 'Qdrant' COLLATE NOCASE");
  db.setDictionary(["Qdrant"]);
  assert.equal(row.get().shared_at, time);

  db.applyDictionaryChanges({ add: ["qdrant"] });
  const readded = row.get();
  assert.equal(readded.shared_at, null);
  assert.equal(readded.shared_at_dirty, 1);
  assert.equal(readded.sync_status, "pending");
});

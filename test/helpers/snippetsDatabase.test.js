const { linkRow } = require("./harness/legacyRows");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

let userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "samma-snippets-db-"));
const originalLoad = Module._load;

Module._load = function patchedLoad(request, parent, isMain) {
  if (request === "electron") {
    return {
      app: {
        getPath: () => userDataDir,
        getAppPath: () => process.cwd(),
        isReady: () => false,
      },
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};

process.env.NODE_ENV = "test";

const DatabaseManager = require("../../src/helpers/database.js");
const { skipOrFail } = require("./harness/db.js");

function createDb(t) {
  userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "samma-snippets-db-"));
  try {
    const BetterSqlite = require("better-sqlite3");
    const probe = new BetterSqlite(path.join(userDataDir, "probe.db"));
    probe.close();
    fs.rmSync(path.join(userDataDir, "probe.db"), { force: true });
  } catch (error) {
    skipOrFail(t, error);
    return null;
  }

  try {
    return new DatabaseManager();
  } catch (error) {
    skipOrFail(t, error);
    return null;
  }
}

test("snippets diff trims, dedupes, updates, and preserves synced no-ops", (t) => {
  const db = createDb(t);
  if (!db) return;
  db.setSnippets([
    { trigger: "  signoff  ", replacement: "  Regards  " },
    { trigger: "SIGNOFF", replacement: "Ignored duplicate" },
  ]);

  assert.deepEqual(db.getSnippets(), [{ trigger: "signoff", replacement: "Regards" }]);
  const created = db.db.prepare("SELECT * FROM snippets").get();
  assert.equal(created.sync_status, "pending");
  assert.ok(created.client_snippet_id);

  linkRow(db, "snippets", created.id, "cloud-1");
  db.setSnippets([{ trigger: "signoff", replacement: "Regards" }]);
  const lookup = db.db.prepare("SELECT * FROM snippets WHERE id = ?");
  assert.equal(lookup.get(created.id).sync_status, "synced");

  db.setSnippets([{ trigger: "signoff", replacement: "Best regards" }]);
  const updated = lookup.get(created.id);
  assert.equal(updated.sync_status, "pending");
  assert.equal(updated.id, created.id);
  assert.equal(updated.replacement, "Best regards");
});

test("snippet removals hard-delete unsynced rows and tombstone synced rows", (t) => {
  const db = createDb(t);
  if (!db) return;

  db.setSnippets([{ trigger: "temp", replacement: "Temporary" }]);
  db.setSnippets([]);
  assert.equal(db.db.prepare("SELECT COUNT(*) AS count FROM snippets").get().count, 0);

  db.setSnippets([{ trigger: "synced", replacement: "Synced" }]);
  const created = db.db.prepare("SELECT * FROM snippets").get();
  assert.equal(created.sync_status, "pending");
  linkRow(db, "snippets", created.id, "cloud-2");

  db.setSnippets([]);
  assert.deepEqual(db.getSnippets(), []);
  const deleted = db.db.prepare("SELECT * FROM snippets WHERE deleted_at IS NOT NULL").get();
  assert.equal(deleted.id, created.id);
  assert.equal(deleted.cloud_id, "cloud-2");
});

test("setSnippets drops triggers longer than the sync limit", (t) => {
  const db = createDb(t);
  if (!db) return;

  db.setSnippets([
    { trigger: "x".repeat(101), replacement: "too long" },
    { trigger: "ok", replacement: "fine" },
  ]);

  assert.deepEqual(db.getSnippets(), [{ trigger: "ok", replacement: "fine" }]);
});

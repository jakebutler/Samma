const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ipcHandlersSource = fs.readFileSync(
  path.join(__dirname, "../../src/helpers/ipcHandlers.js"),
  "utf8"
);

function handlerBody(channel, nextChannel) {
  const match = ipcHandlersSource.match(
    new RegExp(`ipcMain\\.handle\\("${channel}"([\\s\\S]*?)ipcMain\\.handle\\("${nextChannel}"`)
  );
  assert.ok(match, `${channel} handler is present`);
  return match[1];
}

// Folder deletion releases other accounts' notes to the space root instead of
// deleting them. Their mirror files are still in the folder's directory, so the
// handlers must rewrite every live relocated note at its new location.
test("folder delete handlers rewrite relocated notes into the markdown mirror", () => {
  const source = handlerBody("db-delete-folder", "db-rename-folder");
  assert.ok(
    source.includes("const snapshots = this._captureMirrorDeletionNotes({ folder_id: id });"),
    `db-delete-folder captures scoped note snapshots before deletion`
  );
  assert.ok(
    source.includes("_mirrorRemovedFolder(result, snapshots)"),
    `db-delete-folder forwards its deletion result and snapshots to the mirror`
  );
  const helper = ipcHandlersSource.match(/ {2}_mirrorRemovedFolder\(([\s\S]*?)\n {2}}\n/);
  assert.ok(helper, "the mirror helper is present");
  assert.ok(helper[1].includes("relocatedNotes"), "it consumes relocatedNotes");
  assert.ok(helper[1].includes("_asyncMirrorWrite"), "it rewrites relocated mirror files");
});

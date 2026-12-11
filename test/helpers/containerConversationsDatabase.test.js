const { linkNote, linkRow } = require("./harness/legacyRows");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

let userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "samma-container-db-"));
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

function isNativeBindingUnavailable(error) {
  const message = String(error?.message || error);
  return (
    message.includes("NODE_MODULE_VERSION") ||
    message.includes("Could not locate the bindings file")
  );
}

function createDb(t) {
  userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "samma-container-db-"));
  try {
    const BetterSqlite = require("better-sqlite3");
    const probe = new BetterSqlite(path.join(userDataDir, "probe.db"));
    probe.close();
    fs.rmSync(path.join(userDataDir, "probe.db"), { force: true });
  } catch (error) {
    if (isNativeBindingUnavailable(error)) {
      t.skip("better-sqlite3 native binding is not available for this Node runtime");
      return null;
    }
    throw error;
  }

  try {
    const database = new DatabaseManager();
    database.setActiveAccountId("test-account");
    return database;
  } catch (error) {
    if (isNativeBindingUnavailable(error)) {
      t.skip("better-sqlite3 native binding is not available for this Node runtime");
      return null;
    }
    throw error;
  }
}

let nextTestTeamSpaceId = 0;

function createTestTeamSpace(db, { name, emoji = null } = {}) {
  const maxOrder = db.db.prepare("SELECT MAX(sort_order) AS max_order FROM spaces").get();
  const result = db.db
    .prepare(
      "INSERT INTO spaces (client_space_id, kind, name, emoji, sort_order, workspace_id) VALUES (?, 'team', ?, ?, ?, 'test-workspace')"
    )
    .run(
      `test-container-space-${++nextTestTeamSpaceId}`,
      name,
      emoji,
      (maxOrder?.max_order ?? 0) + 1
    );
  db.db
    .prepare("INSERT INTO space_accounts (space_id, account_id) VALUES (?, ?)")
    .run(result.lastInsertRowid, "test-account");
  return { success: true, space: db.getSpace(result.lastInsertRowid) };
}

test("container scope migration is idempotent across launches", (t) => {
  const db = createDb(t);
  if (!db) return;

  const columns = db.db.pragma("table_info('agent_conversations')").map((col) => col.name);
  assert.ok(columns.includes("space_id"));
  assert.ok(columns.includes("folder_id"));

  const noteColumns = db.db.pragma("table_info('notes')").map((col) => col.name);
  assert.ok(noteColumns.includes("updated_by_user_id"));
  assert.ok(
    db.db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'optimistic_folder_delete_rows'"
      )
      .get()
  );

  db.db.close();

  const db2 = new DatabaseManager();
  const indexes = db2.db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'agent_conversations'"
    )
    .all()
    .map((row) => row.name);
  assert.ok(indexes.includes("idx_agent_conversations_container"));
  assert.ok(
    db2.db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'optimistic_folder_delete_rows'"
      )
      .get()
  );
});

test("createAgentConversation stores container scope", (t) => {
  const db = createDb(t);
  if (!db) return;
  const space = createTestTeamSpace(db, { name: "Eng" }).space;
  const folder = db.createFolder("Docs", space.id).folder;

  const folderConv = db.createAgentConversation("Docs", null, space.id, folder.id);
  assert.equal(folderConv.space_id, space.id);
  assert.equal(folderConv.folder_id, folder.id);

  const spaceConv = db.createAgentConversation("Eng", null, space.id);
  assert.equal(spaceConv.space_id, space.id);
  assert.equal(spaceConv.folder_id, null);

  const globalConv = db.createAgentConversation("Global");
  assert.equal(globalConv.space_id, null);
  assert.equal(globalConv.folder_id, null);
  assert.equal(globalConv.note_id, null);
});

test("getConversationsForContainer separates folder and space-root scopes", (t) => {
  const db = createDb(t);
  if (!db) return;
  const space = createTestTeamSpace(db, { name: "Eng" }).space;
  const folder = db.createFolder("Docs", space.id).folder;

  const folderConv = db.createAgentConversation("Folder chat", null, space.id, folder.id);
  const spaceConv = db.createAgentConversation("Space chat", null, space.id);
  db.createAgentConversation("Global chat");
  db.addAgentMessage(folderConv.id, "user", "hello");

  const folderList = db.getConversationsForContainer(space.id, folder.id);
  assert.equal(folderList.length, 1);
  assert.equal(folderList[0].id, folderConv.id);
  assert.equal(folderList[0].message_count, 1);

  const spaceList = db.getConversationsForContainer(space.id, null);
  assert.equal(spaceList.length, 1, "space root must exclude folder-scoped conversations");
  assert.equal(spaceList[0].id, spaceConv.id);
  assert.equal(spaceList[0].message_count, 0);
});

test("getConversationsForContainer excludes deleted conversations", (t) => {
  const db = createDb(t);
  if (!db) return;
  const space = createTestTeamSpace(db, { name: "Eng" }).space;

  const conv = db.createAgentConversation("Doomed", null, space.id);
  db.db
    .prepare("UPDATE agent_conversations SET deleted_at = datetime('now') WHERE id = ?")
    .run(conv.id);

  assert.equal(db.getConversationsForContainer(space.id, null).length, 0);
});

test("private-space root chats are owned by the account that created them", (t) => {
  const db = createDb(t);
  if (!db) return;
  // Each account has its own private space; a device-owned chat (a guest's)
  // sits in the signed-out stand-in.
  db.setActiveAccountId(null);
  const standInId = db.getPrivateSpaceId();
  const legacy = db.createAgentConversation("Legacy root chat", null, standInId);
  assert.equal(legacy.account_id, null);

  db.setActiveAccountId("account-a");
  const aSpaceId = db.getPrivateSpaceId();
  const chatA = db.createAgentConversation("A root chat", null, aSpaceId);
  db.addAgentMessage(chatA.id, "user", "private to A");
  db.setActiveAccountId("account-b");
  const bSpaceId = db.getPrivateSpaceId();
  const chatB = db.createAgentConversation("B root chat", null, bSpaceId);
  const listed = (spaceId) =>
    db.getConversationsForContainer(spaceId, null).map((conversation) => conversation.id);

  assert.deepEqual(listed(bSpaceId), [chatB.id]);
  assert.deepEqual(
    listed(aSpaceId),
    [],
    "another account on the device must not list A's root chats"
  );
  assert.deepEqual(listed(standInId), [], "nor the signed-out ones");
  assert.equal(db.createAgentConversation("Into A's space", null, aSpaceId), null);
  db.setActiveAccountId(null);
  assert.deepEqual(
    listed(standInId),
    [legacy.id],
    "signed out, only device-owned root chats are listed"
  );
  assert.deepEqual(listed(aSpaceId), []);

  db.setActiveAccountId("account-a");
  db.deleteAccountData("account-a");
  const remaining = db.db
    .prepare("SELECT id FROM agent_conversations ORDER BY id")
    .all()
    .map((row) => row.id);
  assert.deepEqual(remaining, [legacy.id, chatB.id], "account deletion removes A's root chats");
  assert.equal(
    db.db
      .prepare("SELECT COUNT(*) AS count FROM agent_messages WHERE conversation_id = ?")
      .get(chatA.id).count,
    0
  );
});

test("team-space root chats stay with their author and go with the author's account", (t) => {
  const db = createDb(t);
  if (!db) return;
  const { space } = createTestTeamSpace(db, { name: "Shared" });
  db.db
    .prepare("INSERT INTO space_accounts (space_id, account_id) VALUES (?, ?)")
    .run(space.id, "account-a");

  db.setActiveAccountId("account-a");
  const chat = db.createAgentConversation("Team root chat", null, space.id);
  db.addAgentMessage(chat.id, "user", "a question of mine");
  assert.equal(chat.account_id, "account-a", "a chat in a team space is still personal");

  db.setActiveAccountId("test-account");
  assert.deepEqual(
    db.getConversationsForContainer(space.id, null),
    [],
    "another member on this device doesn't list it"
  );
  assert.equal(db.getAgentConversation(chat.id), null, "or open it by id");

  db.setActiveAccountId("account-a");
  db.deleteAccountData("account-a");
  assert.equal(db.getAgentConversation(chat.id), null, "account deletion takes the chat with it");
  assert.equal(db.getAgentMessages(chat.id).length, 0);
});

test("global conversation lists and search exclude space and folder chats", (t) => {
  const db = createDb(t);
  if (!db) return;
  const space = createTestTeamSpace(db, { name: "Eng" }).space;
  const folder = db.createFolder("Docs", space.id).folder;
  const note = db.saveNote("Roadmap source", "body").note;

  const global = db.createAgentConversation("Roadmap global");
  const archivedGlobal = db.createAgentConversation("Roadmap archived");
  const noteScoped = db.createAgentConversation("Roadmap note", note.id);
  const spaceScoped = db.createAgentConversation("Roadmap space", null, space.id);
  const folderScoped = db.createAgentConversation("Roadmap folder", null, space.id, folder.id);
  db.archiveAgentConversation(archivedGlobal.id);
  db.addAgentMessage(global.id, "user", "roadmap");
  db.addAgentMessage(noteScoped.id, "user", "roadmap");
  db.addAgentMessage(spaceScoped.id, "user", "roadmap");
  db.addAgentMessage(folderScoped.id, "user", "roadmap");

  assert.deepEqual(
    new Set(db.getAgentConversations().map((conversation) => conversation.id)),
    new Set([global.id, archivedGlobal.id, noteScoped.id])
  );
  assert.deepEqual(
    new Set(db.getAgentConversationsWithPreview().map((conversation) => conversation.id)),
    new Set([noteScoped.id, global.id])
  );
  assert.deepEqual(
    db.getAgentConversationsWithPreview(50, 0, true).map((conversation) => conversation.id),
    [archivedGlobal.id]
  );
  assert.deepEqual(
    new Set(db.searchAgentConversations("roadmap").map((conversation) => conversation.id)),
    new Set([global.id, noteScoped.id])
  );
  assert.equal(db.getConversationsForContainer(space.id, null)[0].id, spaceScoped.id);
  assert.equal(db.getConversationsForContainer(space.id, folder.id)[0].id, folderScoped.id);
});

test("searchNotes filters by folder", (t) => {
  const db = createDb(t);
  if (!db) return;
  const space = createTestTeamSpace(db, { name: "Eng" }).space;
  const folder = db.createFolder("Docs", space.id).folder;

  db.saveNote("Roadmap planning", "quarterly roadmap", "personal", null, null, folder.id, space.id);
  db.saveNote("Roadmap ideas", "more roadmap", "personal", null, null, null, space.id);

  const spaceHits = db.searchNotes("roadmap", 10, space.id);
  assert.equal(spaceHits.length, 2);

  const folderHits = db.searchNotes("roadmap", 10, space.id, folder.id);
  assert.equal(folderHits.length, 1);
  assert.equal(folderHits[0].folder_id, folder.id);
});

test("getNotes and searchNotes keep to the listed spaces", (t) => {
  const db = createDb(t);
  if (!db) return;
  const shown = createTestTeamSpace(db, { name: "Shown" }).space;
  const hidden = createTestTeamSpace(db, { name: "Hidden" }).space;
  const folder = db.createFolder("Docs", hidden.id).folder;

  const shownNote = db.saveNote("Roadmap", "roadmap", "personal", null, null, null, shown.id).note;
  db.saveNote("Roadmap too", "roadmap", "personal", null, null, folder.id, hidden.id);

  const ids = (notes) => notes.map((n) => n.id);
  assert.deepEqual(ids(db.getNotes(null, 50, null, null, [shown.id])), [shownNote.id]);
  assert.deepEqual(ids(db.searchNotes("roadmap", 10, null, null, [shown.id])), [shownNote.id]);
  assert.deepEqual(db.getNotes(null, 50, null, null, []), []);
  // No list scopes nothing.
  assert.equal(db.getNotes(null, 50).length, 2);
  assert.equal(db.searchNotes("roadmap", 10).length, 2);
});

test("getNotesForSpace includes foldered notes, unlike the root-only getNotes", (t) => {
  const db = createDb(t);
  if (!db) return;
  const space = createTestTeamSpace(db, { name: "Eng" }).space;
  const folder = db.createFolder("Docs", space.id).folder;

  const rootNote = db.saveNote("Root", "", "personal", null, null, null, space.id).note;
  const folderNote = db.saveNote("Foldered", "", "personal", null, null, folder.id, space.id).note;
  linkNote(db, folderNote.id, "cloud-note-foldered");
  db.deleteNote(folderNote.id);
  const keptNote = db.saveNote("Kept", "", "personal", null, null, folder.id, space.id).note;

  const rootOnly = db.getNotes(null, 50, null, space.id);
  assert.deepEqual(
    rootOnly.map((n) => n.id),
    [rootNote.id]
  );

  const all = db.getNotesForSpace(space.id);
  assert.deepEqual(new Set(all.map((n) => n.id)), new Set([rootNote.id, keptNote.id]));
});

test("getNoteIdsInFolder excludes deleted notes", (t) => {
  const db = createDb(t);
  if (!db) return;
  const space = createTestTeamSpace(db, { name: "Eng" }).space;
  const folder = db.createFolder("Docs", space.id).folder;

  const kept = db.saveNote("Kept", "", "personal", null, null, folder.id, space.id).note;
  const removed = db.saveNote("Removed", "", "personal", null, null, folder.id, space.id).note;
  linkNote(db, removed.id, "cloud-note-removed");
  db.deleteNote(removed.id);

  assert.deepEqual(db.getNoteIdsInFolder(folder.id), [kept.id]);
});

test("getNoteIdsInScope validates vector candidates against the current SQLite scope", (t) => {
  const db = createDb(t);
  if (!db) return;
  const eng = createTestTeamSpace(db, { name: "Eng" }).space;
  const design = createTestTeamSpace(db, { name: "Design" }).space;
  const engFolder = db.createFolder("Docs", eng.id).folder;

  const engRoot = db.saveNote("Eng root", "", "personal", null, null, null, eng.id).note;
  const engFiled = db.saveNote("Eng filed", "", "personal", null, null, engFolder.id, eng.id).note;
  const designRoot = db.saveNote("Design root", "", "personal", null, null, null, design.id).note;
  const deleted = db.saveNote("Deleted", "", "personal", null, null, null, eng.id).note;
  linkNote(db, deleted.id, "cloud-note-deleted");
  db.deleteNote(deleted.id);

  assert.deepEqual(new Set(db.getNoteIdsInScope(eng.id)), new Set([engRoot.id, engFiled.id]));
  assert.deepEqual(db.getNoteIdsInScope(eng.id, engFolder.id), [engFiled.id]);
  assert.deepEqual(db.getNoteIdsInScope(design.id, engFolder.id), []);
  assert.deepEqual(db.getNoteIdsInScope(design.id), [designRoot.id]);
  assert.deepEqual(
    db.getNoteIdsInScope(eng.id, null, [engRoot.id, designRoot.id, deleted.id]),
    [engRoot.id],
    "stale vector candidates are filtered by live local scope"
  );
});

test("upsertNoteFromCloud preserves omitted and clears explicit-null updated_by_user_id", (t) => {
  const db = createDb(t);
  if (!db) return;
  const privateId = db.getPrivateSpaceId();

  const cloudNote = {
    id: "cloud-1",
    client_note_id: "client-1",
    title: "Synced",
    content: "body",
    updated_by_user_id: "user-a",
    created_at: "2026-07-01 10:00:00",
    updated_at: "2026-07-01 10:00:00",
  };
  const inserted = db.upsertNoteFromCloud(cloudNote, null, privateId);
  assert.equal(inserted.updated_by_user_id, "user-a");

  const updated = db.upsertNoteFromCloud(
    { ...cloudNote, updated_by_user_id: "user-b", updated_at: "2026-07-02 10:00:00" },
    null,
    privateId
  );
  assert.equal(updated.updated_by_user_id, "user-b");

  const cloudNoteWithoutUpdater = { ...cloudNote };
  delete cloudNoteWithoutUpdater.updated_by_user_id;

  // Older API responses that omit the field must keep the last known editor.
  const unchanged = db.upsertNoteFromCloud(
    { ...cloudNoteWithoutUpdater, updated_at: "2026-07-03 10:00:00" },
    null,
    privateId
  );
  assert.equal(unchanged.updated_by_user_id, "user-b");

  // Explicit null clears attribution after the former user is deleted.
  const cleared = db.upsertNoteFromCloud(
    { ...cloudNote, updated_by_user_id: null, updated_at: "2026-07-04 10:00:00" },
    null,
    privateId
  );
  assert.equal(cleared.updated_by_user_id, null);
});

// Container conversations die with their container (space purge, folder
// delete, revocation): synced rows tombstone so the next push retires the
// cloud copy — a hard local delete would let the next pull resurrect the
// conversation as a global one — while never-synced rows hard-delete
// outright (no server row to retire).

test("purgeSpace retires the space's container conversations", (t) => {
  const db = createDb(t);
  if (!db) return;
  const space = createTestTeamSpace(db, { name: "Eng" }).space;
  const folder = db.createFolder("Docs", space.id).folder;

  const syncedConv = db.createAgentConversation("Synced", null, space.id);
  linkRow(db, "agent_conversations", syncedConv.id, "cloud-conv-1");
  const localConv = db.createAgentConversation("Local only", null, space.id, folder.id);
  db.addAgentMessage(localConv.id, "user", "hello");
  const globalConv = db.createAgentConversation("Global");

  assert.equal(db.purgeSpace(space.id).success, true);

  const tombstoned = db.db
    .prepare("SELECT * FROM agent_conversations WHERE id = ?")
    .get(syncedConv.id);
  assert.ok(tombstoned.deleted_at, "synced conversation must tombstone for the delete push");
  assert.equal(tombstoned.sync_status, "pending");

  assert.equal(
    db.db.prepare("SELECT COUNT(*) AS n FROM agent_conversations WHERE id = ?").get(localConv.id).n,
    0
  );
  assert.equal(
    db.db
      .prepare("SELECT COUNT(*) AS n FROM agent_messages WHERE conversation_id = ?")
      .get(localConv.id).n,
    0
  );

  const global = db.db.prepare("SELECT * FROM agent_conversations WHERE id = ?").get(globalConv.id);
  assert.equal(global.deleted_at, null, "unscoped conversations are untouched");
});

test("purge rejects late writes and conversations for stale parents", (t) => {
  const db = createDb(t);
  if (!db) return;
  const space = createTestTeamSpace(db, { name: "Secret" }).space;
  const folder = db.createFolder("Vault", space.id).folder;
  const note = db.saveNote("Secret note", "body", "personal", null, null, folder.id).note;
  linkNote(db, note.id, "cloud-note-late-write");
  const conversation = db.createAgentConversation("Original title", note.id);
  linkRow(db, "agent_conversations", conversation.id, "cloud-conv-late-write");
  db.addAgentMessage(conversation.id, "user", "purge this message");
  const localConversation = db.createAgentConversation("Local in-flight chat", note.id);
  db.addAgentMessage(localConversation.id, "user", "purge local message");

  assert.equal(db.purgeSpace(space.id).success, true);
  const tombstone = db.db
    .prepare("SELECT * FROM agent_conversations WHERE id = ?")
    .get(conversation.id);
  assert.ok(tombstone.deleted_at);
  assert.equal(db.getAgentMessages(conversation.id).length, 0);
  assert.equal(db.getAgentConversation(localConversation.id), null);
  assert.equal(db.addAgentMessage(localConversation.id, "assistant", "late local response"), null);
  assert.equal(
    db.updateAgentConversationTitle(localConversation.id, "late local title").success,
    false
  );

  assert.equal(db.addAgentMessage(conversation.id, "assistant", "late sensitive response"), null);
  assert.equal(db.getAgentMessages(conversation.id).length, 0);
  assert.equal(
    db.updateAgentConversationTitle(conversation.id, "late sensitive title").success,
    false
  );
  assert.equal(db.archiveAgentConversation(conversation.id).success, false);
  assert.equal(db.unarchiveAgentConversation(conversation.id).success, false);
  const unchanged = db.db
    .prepare("SELECT * FROM agent_conversations WHERE id = ?")
    .get(conversation.id);
  assert.equal(unchanged.title, "Original title");
  assert.equal(unchanged.cloud_id, "cloud-conv-late-write");
  assert.equal(unchanged.sync_status, "pending");

  assert.equal(db.createAgentConversation("Late note chat", note.id), null);
  assert.equal(db.createAgentConversation("Late space chat", null, space.id), null);
  assert.equal(db.createAgentConversation("Late folder chat", null, space.id, folder.id), null);
  assert.ok(db.createAgentConversation("Unscoped chat"), "global chats remain valid");

  const deletedNote = db.saveNote("Soft-deleted", "body").note;
  linkNote(db, deletedNote.id, "cloud-note-soft-deleted");
  db.deleteNote(deletedNote.id);
  assert.equal(db.createAgentConversation("Deleted note chat", deletedNote.id), null);

  const deletedSpace = createTestTeamSpace(db, { name: "Deleted scope" }).space;
  db.db.prepare("UPDATE spaces SET deleted_at = datetime('now') WHERE id = ?").run(deletedSpace.id);
  assert.equal(db.createAgentConversation("Deleted space chat", null, deletedSpace.id), null);

  const liveSpace = createTestTeamSpace(db, { name: "Live scope" }).space;
  const deletedFolder = db.createFolder("Deleted folder", liveSpace.id).folder;
  linkRow(db, "folders", deletedFolder.id, "cloud-folder-deleted-parent");
  db.deleteFolder(deletedFolder.id);
  assert.equal(
    db.createAgentConversation("Deleted folder chat", null, liveSpace.id, deletedFolder.id),
    null
  );
});

test("deleting a local note retires its chats", (t) => {
  const db = createDb(t);
  if (!db) return;

  const doomed = db.saveNote("Doomed", "body").note;
  const syncedChat = db.createAgentConversation("Synced note chat", doomed.id);
  // Historical private backups still participate in an explicit local delete.
  db.db
    .prepare("UPDATE agent_conversations SET cloud_id = ?, sync_status = 'synced' WHERE id = ?")
    .run("cloud-conv-doomed", syncedChat.id);
  db.addAgentMessage(syncedChat.id, "user", "remove after confirmed delete");
  const localChat = db.createAgentConversation("Local note chat", doomed.id);
  db.addAgentMessage(localChat.id, "user", "remove local chat");

  assert.equal(db.deleteNote(doomed.id).success, true);
  const syncedTombstone = db.db
    .prepare("SELECT * FROM agent_conversations WHERE id = ?")
    .get(syncedChat.id);
  assert.ok(syncedTombstone.deleted_at);
  assert.equal(syncedTombstone.sync_status, "pending");
  assert.equal(db.getAgentMessages(syncedChat.id).length, 0);
  assert.equal(db.getAgentConversation(localChat.id), null);
  assert.deepEqual(db.getConversationsForNote(doomed.id), []);
});

test("denied folder delete restores the same notes, speakers, and conversations in place", (t) => {
  let db = createDb(t);
  if (!db) return;
  const space = createTestTeamSpace(db, { name: "Eng" }).space;
  const folder = db.createFolder("Docs", space.id).folder;
  linkRow(db, "folders", folder.id, "cloud-folder-denied");
  const child = db.saveNote("Child", "body", "personal", null, null, folder.id).note;
  linkNote(db, child.id, "cloud-note-child");
  const localChild = db.saveNote(
    "Local draft",
    "never uploaded",
    "personal",
    null,
    null,
    folder.id
  ).note;
  db.setSpeakerMapping(child.id, "SPEAKER_00", null, "Alice");
  db.saveNoteSpeakerEmbeddings(child.id, { SPEAKER_00: Buffer.from([1, 2, 3, 4]) });

  const childNoteConv = db.createAgentConversation("Child note chat", child.id);
  db.addAgentMessage(childNoteConv.id, "user", "keep while folder delete is pending");
  linkRow(db, "agent_conversations", childNoteConv.id, "cloud-conv-child");
  const localNoteConv = db.createAgentConversation("Local note chat", localChild.id);
  db.addAgentMessage(localNoteConv.id, "user", "local note chat survives denial");
  const localFolderConv = db.createAgentConversation("Folder chat", null, space.id, folder.id);
  db.addAgentMessage(localFolderConv.id, "user", "local folder chat survives denial");
  const syncedFolderConv = db.createAgentConversation(
    "Synced folder chat",
    null,
    space.id,
    folder.id
  );
  linkRow(db, "agent_conversations", syncedFolderConv.id, "cloud-conv-1");
  db.addAgentMessage(syncedFolderConv.id, "user", "recoverable until delete is accepted");
  const alreadyDeleted = db.createAgentConversation("Already deleted", null, space.id, folder.id);
  linkRow(db, "agent_conversations", alreadyDeleted.id, "cloud-conv-already-deleted");
  db.addAgentMessage(alreadyDeleted.id, "user", "independent tombstone");
  db.deleteAgentConversation(alreadyDeleted.id);
  const spaceConv = db.createAgentConversation("Space chat", null, space.id);

  assert.equal(db.deleteFolder(folder.id).success, true);
  const hiddenFolder = db.db.prepare("SELECT * FROM folders WHERE id = ?").get(folder.id);
  assert.ok(hiddenFolder.deleted_at);
  assert.equal(hiddenFolder.name, "Docs", "rollback keeps the original folder name in place");
  assert.ok(!db.getFolders(space.id).some((candidate) => candidate.id === folder.id));
  assert.deepEqual(db.getNotes(null, 100, folder.id), []);
  assert.equal(
    db.createFolder("Docs", space.id).success,
    false,
    "a held folder reserves its name so rollback cannot collide"
  );

  const hiddenChild = db.getNote(child.id);
  const hiddenLocalChild = db.getNote(localChild.id);
  assert.ok(hiddenChild.deleted_at);
  assert.ok(hiddenLocalChild.deleted_at);
  assert.equal(hiddenChild.sync_status, "folder_delete_pending");
  assert.equal(hiddenLocalChild.sync_status, "folder_delete_pending");
  assert.equal(db.getNoteByClientId(child.client_note_id).folder_delete_pending, 1);
  assert.equal(hiddenLocalChild.content, "never uploaded");
  assert.deepEqual(
    db.getSpeakerMappings(child.id).map((row) => row.display_name),
    ["Alice"]
  );
  assert.equal(db.getNoteSpeakerEmbeddings(child.id).length, 1);

  const childChatTombstone = db.db
    .prepare("SELECT * FROM agent_conversations WHERE id = ?")
    .get(childNoteConv.id);
  assert.ok(childChatTombstone.deleted_at, "note-only chat is hidden with the optimistic delete");
  assert.equal(childChatTombstone.note_id, child.id);
  assert.equal(childChatTombstone.folder_id, null);
  assert.equal(childChatTombstone.sync_status, "folder_delete_pending");
  assert.equal(
    db.getAgentMessages(childNoteConv.id).length,
    1,
    "synced note-chat content remains recoverable until the folder delete is accepted"
  );
  assert.deepEqual(db.getConversationsForNote(child.id), []);
  assert.ok(db.db.prepare("SELECT id FROM agent_conversations WHERE id = ?").get(localNoteConv.id));
  assert.ok(
    db.db.prepare("SELECT id FROM agent_conversations WHERE id = ?").get(localFolderConv.id)
  );
  const optimisticTombstone = db.db
    .prepare("SELECT * FROM agent_conversations WHERE id = ?")
    .get(syncedFolderConv.id);
  assert.ok(optimisticTombstone.deleted_at);
  assert.equal(optimisticTombstone.sync_status, "folder_delete_pending");
  assert.equal(
    db.getAgentMessages(syncedFolderConv.id).length,
    1,
    "an optimistic folder delete keeps synced messages recoverable until server acceptance"
  );
  assert.equal(db.getAgentMessages(localNoteConv.id).length, 1);
  assert.equal(db.getAgentMessages(localFolderConv.id).length, 1);
  // A late async acknowledgement may rewrite sync_status after the hold. The
  // durable journal, not that transient status, must still own both queues.
  db.db.prepare("UPDATE notes SET sync_status = 'pending' WHERE id = ?").run(child.id);
  db.db
    .prepare("UPDATE agent_conversations SET sync_status = 'pending' WHERE id = ?")
    .run(childNoteConv.id);
  assert.equal(db.getConversationsForContainer(space.id, null)[0].id, spaceConv.id);

  db.db.close();
  db = new DatabaseManager();
  db.setActiveAccountId("test-account");
  const restored = db.restoreFolderAfterDeniedDelete(folder.id);
  assert.equal(restored.success, true);
  assert.equal(restored.folder.id, folder.id);
  assert.deepEqual(
    db
      .getNotes(null, 100, folder.id)
      .map((note) => note.id)
      .sort((a, b) => a - b),
    [child.id, localChild.id].sort((a, b) => a - b),
    "both cloud-backed and local-only notes become visible with their original ids"
  );
  assert.equal(db.getNote(child.id).sync_status, "synced");
  assert.equal(db.getNote(localChild.id).sync_status, "pending");
  assert.equal(db.getNote(localChild.id).content, "never uploaded");
  assert.deepEqual(
    db.getConversationsForNote(child.id).map((conversation) => conversation.id),
    [childNoteConv.id]
  );
  assert.equal(
    db.db.prepare("SELECT sync_status FROM agent_conversations WHERE id = ?").get(childNoteConv.id)
      .sync_status,
    "synced",
    "rollback restores metadata captured before a late acknowledgement"
  );
  assert.deepEqual(
    db.getConversationsForNote(localChild.id).map((conversation) => conversation.id),
    [localNoteConv.id]
  );
  assert.deepEqual(
    db
      .getConversationsForContainer(space.id, folder.id)
      .map((conversation) => conversation.id)
      .sort((a, b) => a - b),
    [localFolderConv.id, syncedFolderConv.id].sort((a, b) => a - b)
  );
  assert.equal(db.getAgentConversation(childNoteConv.id).messages.length, 1);
  assert.equal(
    db.getAgentConversation(localNoteConv.id).messages[0].content,
    "local note chat survives denial"
  );
  assert.equal(
    db.getAgentConversation(localFolderConv.id).messages[0].content,
    "local folder chat survives denial"
  );
  assert.deepEqual(
    db.getSpeakerMappings(child.id).map((row) => row.display_name),
    ["Alice"]
  );
  assert.deepEqual([...db.getNoteSpeakerEmbeddings(child.id)[0].embedding], [1, 2, 3, 4]);
  assert.equal(
    db.db.prepare("SELECT deleted_at FROM agent_conversations WHERE id = ?").get(alreadyDeleted.id)
      .deleted_at !== null,
    true,
    "rollback does not revive a conversation deleted before the folder action"
  );
  assert.equal(
    db.db.prepare("SELECT sync_status FROM agent_conversations WHERE id = ?").get(alreadyDeleted.id)
      .sync_status,
    "pending"
  );
  assert.equal(
    db.db
      .prepare("SELECT COUNT(*) AS count FROM optimistic_folder_delete_rows WHERE folder_id = ?")
      .get(folder.id).count,
    0
  );
});

test("denied folder delete rollback reports a name clash instead of failing hard", (t) => {
  const db = createDb(t);
  if (!db) return;
  const space = createTestTeamSpace(db, { name: "Eng" }).space;
  const folder = db.createFolder("Docs", space.id).folder;
  linkRow(db, "folders", folder.id, "cloud-folder-held");
  const child = db.saveNote("Child", "body", "personal", null, null, folder.id).note;

  assert.equal(db.deleteFolder(folder.id).success, true);
  const journalBefore = db.db
    .prepare("SELECT COUNT(*) AS count FROM optimistic_folder_delete_rows WHERE folder_id = ?")
    .get(folder.id).count;
  assert.ok(journalBefore > 0);

  // A pull inserts a teammate's live folder reusing the held name (the pull
  // path bypasses the local name reservation, and the held row is deleted_at so
  // the partial unique index doesn't stop the insert), so the name is no longer
  // free when the server later denies the delete.
  db.upsertFolderFromCloud(
    {
      client_folder_id: "cf-remote-docs",
      id: "cloud-folder-live",
      name: "Docs",
      sort_order: 0,
      created_at: "2026-07-01T00:00:00.000Z",
      updated_at: "2026-07-02T00:00:00.000Z",
    },
    space.id
  );

  const restored = db.restoreFolderAfterDeniedDelete(folder.id);
  assert.equal(restored.success, false);
  assert.equal(
    restored.reason,
    "name-taken",
    "a name clash is a recoverable, surfaced outcome — not a hard error the sync pass rethrows"
  );

  // The rollback transaction is atomic: a clash restores nothing, so the held
  // folder and its journal stay intact for the next pass to retry once the user
  // frees the name.
  assert.ok(db.db.prepare("SELECT deleted_at FROM folders WHERE id = ?").get(folder.id).deleted_at);
  assert.equal(
    db.db
      .prepare("SELECT COUNT(*) AS count FROM optimistic_folder_delete_rows WHERE folder_id = ?")
      .get(folder.id).count,
    journalBefore
  );
  assert.equal(db.getNote(child.id).sync_status, "folder_delete_pending");
});

for (const destination of ["personal", "team"]) {
  test(`moveFolderToSpace preserves folder chats when moving to ${destination}`, (t) => {
    const db = createDb(t);
    if (!db) return;
    t.after(() => db.db.close());
    const source = createTestTeamSpace(db, { name: "Source" }).space;
    const destinationId =
      destination === "personal"
        ? db.getPrivateSpaceId()
        : createTestTeamSpace(db, { name: "Destination" }).space.id;
    const folder = db.createFolder("Moved", source.id).folder;
    const chat = db.createAgentConversation("Moved chat", null, source.id, folder.id);
    db.addAgentMessage(chat.id, "user", "Keep this history");
    const messages = db.getAgentMessages(chat.id);
    const stationary = db.createAgentConversation("Source chat", null, source.id);
    db.addAgentMessage(stationary.id, "user", "Retire this history");
    const privateChat = db.createAgentConversation("Private chat");

    const moved = db.moveFolderToSpace(folder.id, destinationId);
    assert.equal(moved.success, true);
    assert.equal(moved.folder.space_id, destinationId);
    assert.equal(db.getAgentConversation(chat.id).space_id, destinationId);
    assert.deepEqual(
      db.getConversationsForContainer(destinationId, folder.id).map((row) => row.id),
      [chat.id]
    );

    assert.equal(db.purgeSpace(source.id).success, true);
    assert.equal(db.getAgentConversation(chat.id).space_id, destinationId);
    assert.deepEqual(db.getAgentMessages(chat.id), messages);
    assert.deepEqual(
      db.getConversationsForContainer(destinationId, folder.id).map((row) => row.id),
      [chat.id]
    );
    assert.equal(db.getAgentConversation(stationary.id), null);
    assert.deepEqual(db.getAgentMessages(stationary.id), []);
    assert.ok(db.getAgentConversation(privateChat.id));
  });
}

test("failed and unchanged folder moves preserve chat ownership and history", (t) => {
  const db = createDb(t);
  if (!db) return;
  t.after(() => db.db.close());
  const source = createTestTeamSpace(db, { name: "Source" }).space;
  const destination = createTestTeamSpace(db, { name: "Destination" }).space;
  const folder = db.createFolder("Docs", source.id).folder;
  db.createFolder("Docs", destination.id);
  const chat = db.createAgentConversation("Docs chat", null, source.id, folder.id);
  db.addAgentMessage(chat.id, "user", "Keep this history");
  const before = db.getAgentConversation(chat.id);
  const messages = db.getAgentMessages(chat.id);

  assert.equal(db.moveFolderToSpace(folder.id, source.id).success, true);
  assert.equal(db.moveFolderToSpace(folder.id, destination.id).success, false);
  assert.deepEqual(db.getAgentConversation(chat.id), before);
  assert.deepEqual(db.getAgentMessages(chat.id), messages);
});

function createMovedFolderChat(db) {
  const source = createTestTeamSpace(db, { name: "Source" }).space;
  const destination = createTestTeamSpace(db, { name: "Destination" }).space;
  const folder = db.createFolder("Moved", source.id).folder;
  linkRow(db, "folders", folder.id, "cloud-folder-moved");
  const chat = db.createAgentConversation("Moved chat", null, source.id, folder.id);
  db.addAgentMessage(chat.id, "user", "Keep this history");
  const sourceRootChat = db.createAgentConversation("Source chat", null, source.id);
  return { source, destination, folder, chat, sourceRootChat };
}

test("a folder moved by a pull keeps its chats when the old space is purged", (t) => {
  const db = createDb(t);
  if (!db) return;
  t.after(() => db.db.close());
  const { source, destination, folder, chat, sourceRootChat } = createMovedFolderChat(db);
  const messages = db.getAgentMessages(chat.id);

  db.upsertFolderFromCloud(
    {
      id: "cloud-folder-moved",
      client_folder_id: folder.client_folder_id,
      name: folder.name,
      created_at: folder.created_at,
      updated_at: new Date().toISOString(),
    },
    destination.id
  );
  assert.equal(db.getAgentConversation(chat.id).space_id, destination.id);

  assert.equal(db.purgeSpace(source.id).success, true);
  assert.deepEqual(db.getAgentMessages(chat.id), messages);
  assert.deepEqual(
    db.getConversationsForContainer(destination.id, folder.id).map((row) => row.id),
    [chat.id]
  );
  assert.equal(db.getAgentConversation(sourceRootChat.id), null);

  assert.equal(db.purgeSpace(destination.id).success, true);
  assert.equal(db.getAgentConversation(chat.id), null);
  assert.deepEqual(db.getAgentMessages(chat.id), []);
});

for (const mode of ["preserve-dirty", "destructive"]) {
  test(`${mode} purge matches folder chats through their folder, not a stale space_id`, (t) => {
    const db = createDb(t);
    if (!db) return;
    t.after(() => db.db.close());
    const { source, destination, folder, chat, sourceRootChat } = createMovedFolderChat(db);
    const sourceNote = db.saveNote(
      "Source note",
      "body",
      "personal",
      null,
      null,
      null,
      source.id
    ).note;
    linkNote(db, sourceNote.id, "cloud-source-note");
    const sourceNoteChat = db.createAgentConversation("Source note chat", sourceNote.id);
    assert.equal(db.moveFolderToSpace(folder.id, destination.id).success, true);
    // Folders moved before chats followed them still carry the old space.
    db.db
      .prepare("UPDATE agent_conversations SET space_id = ? WHERE id = ?")
      .run(source.id, chat.id);
    const messages = db.getAgentMessages(chat.id);

    assert.equal(db.purgeSpace(source.id, { mode }).success, true);
    assert.deepEqual(db.getAgentMessages(chat.id), messages);
    assert.deepEqual(
      db.getConversationsForContainer(destination.id, folder.id).map((row) => row.id),
      [chat.id]
    );
    assert.equal(db.getAgentConversation(sourceRootChat.id), null);
    assert.equal(db.getAgentConversation(sourceNoteChat.id), null);

    assert.equal(db.purgeSpace(destination.id, { mode }).success, true);
    assert.equal(
      db.db.prepare("SELECT COUNT(*) AS n FROM agent_conversations WHERE id = ?").get(chat.id).n,
      0
    );
    assert.deepEqual(db.getAgentMessages(chat.id), []);
  });
}

test("the chat list and chat search say which note a chat came from", (t) => {
  const db = createDb(t);
  if (!db) return;
  const team = createTestTeamSpace(db, { name: "Planning" }).space;
  const note = db.saveNote("Q3 planning sync", "body", "personal", null, null, null, team.id).note;
  const fromNote = db.createAgentConversation("Onboarding decisions · Q3 planning sync", note.id);
  const plain = db.createAgentConversation("Summarize my week");
  db.addAgentMessage(fromNote.id, "user", "What did we decide?");

  const rows = (list) => Object.fromEntries(list.map((row) => [row.id, row]));
  for (const list of [
    db.getAgentConversationsWithPreview(),
    db.searchAgentConversations("decid"),
  ]) {
    const byId = rows(list);
    assert.equal(byId[fromNote.id].note_id, note.id);
    assert.equal(byId[fromNote.id].note_title, "Q3 planning sync");
    assert.equal(byId[fromNote.id].note_deleted_at, null);
  }
  assert.equal(rows(db.getAgentConversationsWithPreview())[plain.id].note_id, null);

  linkNote(db, note.id, "cloud-source-note");
  db.deleteNote(note.id);
  const afterDelete = rows(db.getAgentConversationsWithPreview())[fromNote.id];
  assert.equal(afterDelete.note_title, "Q3 planning sync", "a soft-deleted note keeps its title");
  assert.ok(afterDelete.note_deleted_at);
});

test("a legacy chat's source note shows only to the account that can open it", (t) => {
  const db = createDb(t);
  if (!db) return;
  const note = db.saveNote("Board-only plan", "body").note;
  const chat = db.createAgentConversation("Question", note.id);
  // From before chats carried an owner, so every account still lists it.
  db.db.prepare("UPDATE agent_conversations SET account_id = NULL WHERE id = ?").run(chat.id);

  db.setActiveAccountId("other-account");
  assert.equal(db.getNote(note.id), null);
  const row = db.getAgentConversationsWithPreview().find((c) => c.id === chat.id);
  assert.equal(row.note_title, null, "another account doesn't see the note's title");
  const found = db.searchAgentConversations("Question").find((c) => c.id === chat.id);
  assert.equal(found.note_title, null);

  db.setActiveAccountId("test-account");
  const own = db.getAgentConversationsWithPreview().find((c) => c.id === chat.id);
  assert.equal(own.note_title, "Board-only plan");
});

test("deleting a never-synced chat removes it with every message", (t) => {
  const db = createDb(t);
  if (!db) return;
  const chat = db.createAgentConversation("Private chat");
  db.addAgentMessage(chat.id, "user", "one");
  db.addAgentMessage(chat.id, "assistant", "two");

  assert.deepEqual(db.deleteAgentConversation(chat.id), { success: true });

  assert.equal(
    db.db.prepare("SELECT COUNT(*) AS n FROM agent_conversations WHERE id = ?").get(chat.id).n,
    0
  );
  assert.equal(db.getAgentMessages(chat.id).length, 0);
  assert.deepEqual(db.deleteAgentConversation(chat.id), { success: false });
});

test("rows held by a pending folder delete survive a repeated delete and roll back intact", (t) => {
  const db = createDb(t);
  if (!db) return;
  const space = createTestTeamSpace(db, { name: "Eng" }).space;
  const folder = db.createFolder("Docs", space.id).folder;
  linkRow(db, "folders", folder.id, "cloud-folder-held");
  const note = db.saveNote("Held draft", "never uploaded", "personal", null, null, folder.id).note;
  const chat = db.createAgentConversation("Held chat", null, space.id, folder.id);
  db.addAgentMessage(chat.id, "user", "keep me");
  assert.equal(db.deleteFolder(folder.id).success, true);

  assert.equal(db.deleteNote(note.id).success, false);
  db.deleteAgentConversation(chat.id);

  assert.equal(db.restoreFolderAfterDeniedDelete(folder.id).success, true);
  assert.equal(db.getNote(note.id).deleted_at, null);
  assert.equal(db.getAgentConversation(chat.id).messages.length, 1);
});

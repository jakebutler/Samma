const test = require("node:test");
const assert = require("node:assert/strict");
const { createDb } = require("./harness/db.js");

function seedConversation(db, title = "Plan the launch") {
  const conversation = db.createAgentConversation(title);
  const rows = [
    db.addAgentMessage(conversation.id, "user", "Draft the launch email"),
    db.addAgentMessage(conversation.id, "assistant", "Here is a draft.", {
      toolCalls: [{ id: "call-1", name: "search_notes", arguments: "{}", status: "completed" }],
      turn: { startedAt: 1, finishedAt: 2, status: "complete" },
    }),
    db.addAgentMessage(conversation.id, "user", "Make it shorter"),
    db.addAgentMessage(conversation.id, "assistant", "Shorter draft."),
  ];
  return { conversation, rows };
}

test("history and search previews use the newest row when saved timestamps tie", (t) => {
  const db = createDb(t);
  if (!db) return;
  const { conversation } = seedConversation(db);
  db.db
    .prepare("UPDATE agent_messages SET created_at = ? WHERE conversation_id = ?")
    .run("2026-10-23 10:00:00", conversation.id);
  for (const rows of [
    db.getAgentConversationsWithPreview(),
    db.searchAgentConversations("launch"),
  ]) {
    const preview = rows.find((row) => row.id === conversation.id);
    assert.equal(preview.last_message, "Shorter draft.");
    assert.equal(preview.last_message_role, "assistant");
  }
});

test("a fork copies the history through its message, in order, with metadata", (t) => {
  const db = createDb(t);
  if (!db) return;
  const { conversation, rows } = seedConversation(db);

  const fork = db.forkAgentConversation(conversation.id, rows[1].id, null);

  assert.notEqual(fork.id, conversation.id);
  assert.equal(fork.title, "Plan the launch");
  assert.equal(fork.parent_conversation_id, conversation.id);
  assert.equal(fork.parent_client_conversation_id, conversation.client_conversation_id);
  assert.equal(fork.fork_message_count, 2);
  assert.equal(fork.fork_context, null);
  assert.equal(fork.parent_title, "Plan the launch");
  assert.notEqual(fork.client_conversation_id, null);
  assert.deepEqual(
    fork.messages.map((m) => [m.role, m.content]),
    [
      ["user", "Draft the launch email"],
      ["assistant", "Here is a draft."],
    ]
  );
  assert.deepEqual(JSON.parse(fork.messages[1].metadata).turn.status, "complete");
});

test("the original chat is untouched and both continue independently", (t) => {
  const db = createDb(t);
  if (!db) return;
  const { conversation, rows } = seedConversation(db);

  const first = db.forkAgentConversation(conversation.id, rows[1].id, null);
  const second = db.forkAgentConversation(conversation.id, rows[3].id, "Shorter draft.");
  db.addAgentMessage(first.id, "user", "Only in the first fork");
  db.addAgentMessage(conversation.id, "user", "Only in the original");

  const original = db.getAgentConversation(conversation.id);
  assert.equal(original.messages.length, 5);
  assert.equal(original.parent_conversation_id, null);
  assert.equal(db.getAgentConversation(first.id).messages.length, 3);
  assert.equal(db.getAgentConversation(second.id).messages.length, 4);
  assert.equal(db.getAgentConversation(second.id).fork_context, "Shorter draft.");
  assert.equal(db.getAgentConversation(first.id).messages.at(-1).content, "Only in the first fork");
});

test("a fork knows how much of its history came from its parent", (t) => {
  const db = createDb(t);
  if (!db) return;
  const { conversation, rows } = seedConversation(db);
  const fork = db.forkAgentConversation(conversation.id, rows[1].id, null);
  db.addAgentMessage(fork.id, "user", "Only in the fork");
  const forkOfFork = db.forkAgentConversation(fork.id, fork.messages[1].id, null);

  assert.equal(db.getAgentConversation(fork.id).fork_message_count, 2);
  assert.equal(forkOfFork.fork_message_count, 2);
  assert.equal(db.getAgentConversation(conversation.id).fork_message_count, null);
});

// A pulled message's time is ISO ("…T…Z"), a local one SQLite's ("… …"):
// compared as text, a later local message of the same day would sort first,
// and the fork view (which hides its copied messages) would hide it instead.
test("messages added to a pulled chat stay after the pulled ones", (t) => {
  const db = createDb(t);
  if (!db) return;
  const pulled = db.createAgentConversation("Plan the launch");
  for (const [role, text, time] of [
    ["user", "Draft the launch email", "2026-10-23T09:00:00.000Z"],
    ["assistant", "Here is a draft.", "2026-10-23T09:00:05.000Z"],
  ]) {
    const message = db.addAgentMessage(pulled.id, role, text);
    db.db.prepare("UPDATE agent_messages SET created_at = ? WHERE id = ?").run(time, message.id);
  }
  const mine = db.addAgentMessage(pulled.id, "user", "Make it shorter");
  db.db
    .prepare("UPDATE agent_messages SET created_at = ? WHERE id = ?")
    .run("2026-10-23 10:00:00", mine.id);

  const order = (rows) => rows.map((message) => message.content);
  const expected = ["Draft the launch email", "Here is a draft.", "Make it shorter"];
  assert.deepEqual(order(db.getAgentConversation(pulled.id).messages), expected);
  assert.deepEqual(order(db.getAgentMessages(pulled.id)), expected);
  const preview = db.getAgentConversationsWithPreview().find((row) => row.id === pulled.id);
  assert.equal(preview.last_message, "Make it shorter");
});

test("a fork refuses a message from another chat, and a deleted chat", (t) => {
  const db = createDb(t);
  if (!db) return;
  const { conversation, rows } = seedConversation(db);
  const other = seedConversation(db, "Other");

  assert.equal(db.forkAgentConversation(conversation.id, other.rows[0].id, null), null);
  db.deleteAgentConversation(conversation.id);
  assert.equal(db.forkAgentConversation(conversation.id, rows[0].id, null), null);
});

test("a fork is an ordinary chat in the list, marked with its parent", (t) => {
  const db = createDb(t);
  if (!db) return;
  const { conversation, rows } = seedConversation(db);
  const fork = db.forkAgentConversation(conversation.id, rows[1].id, null);

  const list = db.getAgentConversationsWithPreview(50, 0, false);
  const listed = list.find((c) => c.id === fork.id);
  assert.equal(listed.parent_conversation_id, conversation.id);
  assert.equal(list.find((c) => c.id === conversation.id).parent_conversation_id, null);
  assert.ok(db.searchAgentConversations("launch").some((c) => c.id === fork.id));
});

test("a deleted parent leaves the fork without a parent title", (t) => {
  const db = createDb(t);
  if (!db) return;
  const { conversation, rows } = seedConversation(db);
  const fork = db.forkAgentConversation(conversation.id, rows[1].id, null);
  db.deleteAgentConversation(conversation.id);

  const loaded = db.getAgentConversation(fork.id);
  assert.equal(loaded.parent_conversation_id, conversation.id);
  assert.equal(loaded.parent_title, null);
});

test("updating a message replaces its content and metadata in place", (t) => {
  const db = createDb(t);
  if (!db) return;
  const { conversation, rows } = seedConversation(db);

  const updated = db.updateAgentMessage(rows[3].id, "Final answer", {
    turn: { startedAt: 1, finishedAt: 3, status: "complete" },
  });

  assert.equal(updated.id, rows[3].id);
  const messages = db.getAgentConversation(conversation.id).messages;
  assert.equal(messages.length, 4);
  assert.equal(messages[3].content, "Final answer");
  assert.equal(JSON.parse(messages[3].metadata).turn.finishedAt, 3);
  assert.equal(db.updateAgentMessage(rows[3].id, "x", null).metadata, null);

  db.deleteAgentConversation(conversation.id);
  assert.equal(db.updateAgentMessage(rows[3].id, "after delete", null), null);
});

test("the fork columns migrate idempotently on an existing database", (t) => {
  const db = createDb(t);
  if (!db) return;
  db.initDatabase();
  const columns = db.db
    .prepare("PRAGMA table_info(agent_conversations)")
    .all()
    .map((column) => column.name);
  for (const name of [
    "parent_conversation_id",
    "parent_client_conversation_id",
    "fork_message_count",
    "fork_context",
  ]) {
    assert.equal(columns.filter((column) => column === name).length, 1);
  }
});

test("a fork belongs to the account that made it, and no other account can fork a chat", (t) => {
  const db = createDb(t);
  if (!db) return;
  db.setActiveAccountId("account-a");
  const { conversation, rows } = seedConversation(db, "A's negotiation");
  const fork = db.forkAgentConversation(conversation.id, rows[1].id, "A's selection");
  assert.equal(
    db.db.prepare("SELECT account_id FROM agent_conversations WHERE id = ?").get(fork.id)
      .account_id,
    "account-a"
  );

  db.setActiveAccountId("account-b");
  assert.equal(db.getAgentConversation(fork.id), null, "B can't open A's fork");
  assert.deepEqual(db.getAgentConversationsWithPreview(), [], "or list it");
  assert.equal(
    db.forkAgentConversation(conversation.id, rows[1].id, null),
    null,
    "or fork A's chat by its id"
  );
  // A fork in a space is not waiting for whoever signs in next.
  db.db.prepare("UPDATE agent_conversations SET space_id = 1 WHERE id = ?").run(fork.id);
  db.claimSignedOutLocalRows();
  assert.equal(
    db.db.prepare("SELECT account_id FROM agent_conversations WHERE id = ?").get(fork.id)
      .account_id,
    "account-a"
  );

  db.setActiveAccountId("account-a");
  assert.equal(db.getAgentConversation(fork.id).fork_context, "A's selection");
});

test("a fork hides a legacy parent link when the parent belongs to another account", (t) => {
  const db = createDb(t);
  if (!db) return;
  db.setActiveAccountId("account-a");
  const { conversation } = seedConversation(db, "A's private title");
  db.setActiveAccountId("account-b");
  const fork = db.createAgentConversation("B's fork");
  db.db.prepare("UPDATE agent_conversations SET parent_conversation_id = ? WHERE id = ?").run(conversation.id, fork.id);
  assert.equal(db.getAgentConversation(fork.id).parent_title, null);
});

test("another account can't rewrite a saved message", (t) => {
  const db = createDb(t);
  if (!db) return;
  db.setActiveAccountId("account-a");
  const { conversation, rows } = seedConversation(db);
  const before = db.getAgentConversation(conversation.id);

  db.setActiveAccountId("account-b");
  assert.equal(db.updateAgentMessage(rows[0].id, "B's text", null), null);

  db.setActiveAccountId("account-a");
  const after = db.getAgentConversation(conversation.id);
  assert.equal(after.messages[0].content, "Draft the launch email");
  assert.equal(after.updated_at, before.updated_at, "the chat isn't touched either");
  assert.equal(db.updateAgentMessage(rows[0].id, "A's edit", null).content, "A's edit");
});

// The Chat list hides a chat whose note sits outside the active workspace, so each row names
// the space its note is in (M6).
test("the Chat list rows name the space their note sits in", (t) => {
  const db = createDb(t);
  if (!db) return;
  const note = db.saveNote("Planning", "body").note;
  const chat = db.createAgentConversation("About planning", note.id);
  const plain = db.createAgentConversation("Plain");

  const list = db.getAgentConversationsWithPreview(50, 0, false);
  assert.equal(list.find((c) => c.id === chat.id).note_space_id, note.space_id);
  assert.equal(list.find((c) => c.id === plain.id).note_space_id, null);
});

test("privacy survives forks, source removal and account changes", (t) => {
  const db = createDb(t);
  if (!db) return;
  db.setActiveAccountId("owner");
  const { conversation, rows } = seedConversation(db);
  const note = db.saveNote("private", "secret", "personal").note;
  assert.deepEqual(db.protectConversation(conversation.id, [note], false, "other"), {
    success: false,
  });
  assert.equal(db.protectConversation(conversation.id, [note], false, "owner").success, true);
  const before = db.getAgentConversation(conversation.id);
  assert.equal(db.getAgentConversation(conversation.id).device_only, 1);
  assert.equal(db.forkAgentConversation(conversation.id, rows[1].id).device_only, 1);
  db.db.prepare("DELETE FROM notes WHERE id = ?").run(note.id);
  db.setActiveAccountId("other");
  assert.deepEqual(db.protectConversation(conversation.id, [], true, "owner"), { success: false });
  db.setActiveAccountId("owner");
  assert.equal(db.getAgentConversation(before.id).device_only, 1);
  const ordinary = db.createAgentConversation("ordinary new root");
  assert.equal(db.getAgentConversation(ordinary.id).device_only, 0);
});

test("historical root privacy migration runs once and survives reopen", (t) => {
  const db = createDb(t);
  if (!db) return;
  const { conversation } = seedConversation(db);
  const empty = db.createAgentConversation("empty old chat");
  // Recreate the pre-migration schema without replacing its saved history.
  for (const trigger of [
    "private_note_conversations_after_move",
    "private_note_conversations_before_delete",
    "private_conversation_after_insert",
    "private_conversation_after_move",
  ]) {
    db.db.exec(`DROP TRIGGER ${trigger}`);
  }
  db.db.exec("ALTER TABLE agent_conversations DROP COLUMN device_only");
  db.db.close();
  db.initDatabase();
  assert.equal(db.getAgentConversation(conversation.id).device_only, 1);
  assert.equal(db.getAgentConversation(empty.id).device_only, 1);
  const newer = seedConversation(db, "new root").conversation;
  assert.equal(db.getAgentConversation(newer.id).device_only, 0);
  db.db.close();
  db.initDatabase();
  assert.equal(db.getAgentConversation(conversation.id).device_only, 1);
  assert.equal(db.getAgentConversation(newer.id).device_only, 0);
});

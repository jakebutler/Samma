const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { createDb } = require("../../helpers/harness/db");
const DatabaseManager = require("../../../src/helpers/database");
const { FakeServer } = require("../fakeServer");
const { createSyncEngine } = require("../../../src/helpers/sync/engine");
const { importRows } = require("../../../src/helpers/sync/accountEntities");
const { chatMetadata } = require("../../../src/helpers/sync/chatMetadata");
const {
  exportLibrary,
  previewRestore,
  restoreExport,
} = require("../../../src/helpers/sync/export");

function connect(manager, server, options = {}) {
  const binding = {
    library_id: server.libraryId,
    instance_id: server.instanceId,
    epoch: server.epoch,
    device_id: randomUUID(),
  };
  const transport = server.transport({ deviceId: binding.device_id });
  const engine = createSyncEngine({ db: manager, binding, transport, ...options });
  return { manager, db: manager.db, engine, transport };
}
const chat = (mac, id) => {
  const row = mac.db
    .prepare("SELECT id FROM agent_conversations WHERE client_conversation_id=?")
    .get(id);
  return row && mac.manager.getAgentConversation(row.id);
};
const sync = async (...macs) => {
  for (const mac of macs) {
    const result = await mac.engine.syncUntilQuiet();
    assert.equal(result.status, "quiet", JSON.stringify(result));
  }
};
function pair(t, options) {
  const a = createDb(t);
  if (!a) return {};
  const server = new FakeServer();
  const events = [];
  const left = connect(a, server);
  const right = connect(createDb(t), server, {
    onRemoteApply: (entity, id) => events.push([entity, id]),
    ...options,
  });
  const root = a.createAgentConversation("First");
  const msg = a.addAgentMessage(root.id, "user", "First message");
  return { server, left, right, events, root, msg, id: root.client_conversation_id };
}
const sensitive = {
  selectedContext: "Excerpt",
  selectedContextSource: "external",
  debug: "SECRET",
  turn: {
    status: "complete",
    startedAt: 1,
    reasoning: "data:image/png;base64,SECRET",
    nested: "SECRET",
  },
  toolCalls: [
    {
      id: "skill",
      name: "propose_skill",
      status: "completed",
      arguments: '{"files":["SECRET"]}',
      metadata: { kind: "create", name: "memo", title: "Memo", status: "saved", files: ["SECRET"] },
    },
    { name: "update_skill", arguments: '{"name":"SECRET"}' },
    {
      name: "search",
      metadata: { untrusted: true, items: ["SECRET"], title: "SECRET" },
      result: "SECRET",
    },
    {
      name: "web_search",
      arguments: '{"query":"useful","parts":[{"type":"image","image":"SECRET"}]}',
      result: "iVBORw0KGgoSECRET",
      image: "SECRET",
      metadata: { url: "data:image/jpeg;base64,SECRET" },
    },
  ],
};
test("image stripping leaves ordinary prose alone", () => {
  const { withoutImages } = require("../../../src/helpers/sync/chatMetadata");
  for (const text of ["the data: apples,oranges", "metadata:x,y", "see /9j/ and iVBORw0KGgo"])
    assert.equal(withoutImages(text), text);
  assert.equal(withoutImages("a data:image/png;base64,AAAA b"), "a  b");
  assert.equal(withoutImages(`x /9j/${"A".repeat(64)} y`), "x  y");
});
test("metadata is rebuilt from the saved view, without skill drafts, untrusted results or images", () => {
  const saved = chatMetadata(sensitive);
  assert.deepEqual(saved.turn, { status: "complete", startedAt: 1 });
  assert.equal(saved.selectedContext, "Excerpt");
  assert.equal(saved.toolCalls[0].arguments, "{}");
  assert.equal(saved.toolCalls[0].metadata.title, "Memo");
  assert.equal(saved.toolCalls[1].arguments, "{}");
  assert.equal(saved.toolCalls[2].metadata, undefined);
  assert.equal(saved.toolCalls[3].arguments, '{"query":"useful"}');
  assert.doesNotMatch(JSON.stringify(saved), /SECRET/);
  assert.deepEqual(chatMetadata(JSON.stringify(saved)), saved);
  assert.equal(chatMetadata("{"), null);
});
test("explicit import counts only eligible chats and their messages, with no auto-import on binding", async (t) => {
  const manager = createDb(t);
  if (!manager) return;
  const eligible = manager.createAgentConversation("Eligible");
  manager.addAgentMessage(eligible.id, "user", "keep");
  const hidden = manager.createAgentConversation("Device");
  const msg = manager.addAgentMessage(hidden.id, "user", "hidden");
  manager.protectConversation(hidden.id, [], true, null);
  assert.equal(manager.forkAgentConversation(hidden.id, msg.id).device_only, 1);
  manager.db.exec("INSERT INTO spaces(kind,name,client_space_id) VALUES ('team','Team','team')");
  const team = manager.db.prepare("SELECT id FROM spaces WHERE kind='team'").get();
  manager.db
    .prepare(
      "INSERT INTO agent_conversations(title,client_conversation_id,space_id) VALUES ('Container',?,?)"
    )
    .run(randomUUID(), team.id);
  const server = new FakeServer();
  const note = manager.saveNote("Private", "content").note;
  const mac = connect(manager, server);
  const privateChat = manager.createAgentConversation("Private chat", note.id);
  manager.addAgentMessage(privateChat.id, "user", "hidden");
  assert.equal(mac.engine.status().dirty, 0);
  assert.deepEqual(
    importRows(manager.db, "conversation", null).map((row) => row.id),
    [eligible.id]
  );
  assert.equal(importRows(manager.db, "message", null).length, 1);
  assert.throws(() => mac.engine.importLocal({ conversations: [hidden.id] }));
  assert.deepEqual(mac.engine.importLocal({ conversations: [eligible.id] }), { imported: 2 });
  await sync(mac);
  assert.equal(server.items.size, 2);
});
test("round trip strips metadata on the wire and on incoming messages and handles blobs", async (t) => {
  const { left, right, events, server, id, root } = pair(t);
  if (!left) return;
  const content = "a".repeat(70000);
  const reply = left.manager.addAgentMessage(root.id, "assistant", content, sensitive);
  left.manager.addAgentMessage(root.id, "user", "text data:image/png;base64,SECRET");
  await sync(left, right);
  const loaded = chat(right, id);
  assert.equal(loaded.messages[1].content, content);
  assert.equal(loaded.messages[2].content, "text ");
  assert.equal(loaded.messages[1].turn_client_id, loaded.messages[0].client_message_id);
  assert.deepEqual(JSON.parse(loaded.messages[1].metadata), chatMetadata(sensitive));
  assert.doesNotMatch(JSON.stringify(server.calls.filter((c) => c.method === "push")), /SECRET/);
  assert.ok(events.some(([entity]) => entity === "conversation"));
  assert.ok(events.some(([entity]) => entity === "message"));
  assert.equal(right.engine.status().dirty, 0);
  const item = server.items.get(reply.client_message_id);
  server.apply({
    id: item.id,
    entity: "message",
    op: "patch",
    expected: { lifecycle_rev: item.lifecycle_rev, fields: item.field_revs },
    set: { metadata: { ...sensitive, selectedContext: "changed" } },
  });
  await sync(right);
  assert.doesNotMatch(chat(right, id).messages[1].metadata, /SECRET/);
  assert.equal(JSON.parse(chat(right, id).messages[1].metadata).selectedContext, "changed");
});
test("concurrent sibling turns use time then UUID, fork prefixes and previews use the same walk", async (t) => {
  const { left, right, id } = pair(t);
  if (!left) return;
  await sync(left, right);
  const ids = [];
  for (const [mac, name] of [
    [left, "A"],
    [right, "B"],
  ]) {
    const row = chat(mac, id);
    const user = mac.manager.addAgentMessage(row.id, "user", name);
    mac.manager.addAgentMessage(row.id, "assistant", name + " reply");
    mac.db.prepare("UPDATE agent_messages SET created_at='same' WHERE id=?").run(user.id);
    ids.push([user.client_message_id, name]);
  }
  await sync(right, left, right);
  const names = ids.sort().map(([, name]) => name);
  for (const mac of [left, right]) {
    const row = chat(mac, id);
    assert.deepEqual(
      row.messages.map((m) => m.content),
      ["First message", ...names.flatMap((name) => [name, name + " reply"])]
    );
    assert.equal(
      mac.manager.getAgentConversationsWithPreview()[0].last_message,
      names[1] + " reply"
    );
    const fork = mac.manager.forkAgentConversation(row.id, row.messages[2].id, "context");
    assert.equal(fork.fork_message_count, 3);
    assert.deepEqual(
      fork.messages.map((m) => m.content),
      row.messages.slice(0, 3).map((m) => m.content)
    );
    assert.equal(fork.messages[2].predecessor_client_id, fork.messages[1].client_message_id);
    assert.equal(fork.messages[2].turn_client_id, fork.messages[1].client_message_id);
    assert.notEqual(fork.messages[1].client_message_id, row.messages[1].client_message_id);
  }
});
test("a message delivered before its parent's latest sequence waits in the inbox", async (t) => {
  const { left, right, id, root } = pair(t, { maxPullItems: 1 });
  if (!left) return;
  await sync(left);
  left.manager.updateAgentConversationTitle(root.id, "latest");
  await sync(left);
  await right.engine.pullOnce();
  assert.equal(right.engine.status().inboxReasons.conversation_missing, 1);
  await sync(right);
  assert.equal(chat(right, id).title, "latest");
  assert.equal(chat(right, id).messages.length, 1);
});
test("one transactional withdrawal protects the whole fork tree and retires all remote identities", async (t) => {
  const { left, right, server, id, root, msg } = pair(t);
  if (!left) return;
  const fork = left.manager.forkAgentConversation(root.id, msg.id);
  const leaf = left.manager.forkAgentConversation(fork.id, fork.messages[0].id);
  await sync(left, right);
  for (const row of [root, fork, leaf]) left.manager.addAgentMessage(row.id, "assistant", "SECRET");
  left.manager.protectConversation(root.id, [], true, null);
  assert.deepEqual(left.db.prepare("SELECT entity,item_id,withdraw FROM sync_dirty").all(), [
    { entity: "conversation", item_id: id, withdraw: 1 },
  ]);
  for (const row of [root, fork, leaf]) {
    assert.equal(left.manager.getAgentConversation(row.id).device_only, 1);
    left.manager.addAgentMessage(row.id, "user", "SECRET");
  }
  await sync(left, right);
  assert.ok([...server.items.values()].every((item) => item.withdrawn && item.deleted));
  assert.ok(server.inventory({ epoch: 1 }).items.every((item) => item.withdrawn));
  assert.equal(right.db.prepare("SELECT count(*) n FROM agent_conversations").get().n, 0);
  assert.equal(left.manager.getAgentConversation(root.id).messages.length, 3);
  const pushes = server.calls.filter((c) => c.method === "push");
  assert.doesNotMatch(JSON.stringify(pushes), /SECRET/);
  assert.deepEqual(Object.keys(pushes.at(-1).args[0].items[0]).sort(), [
    "entity",
    "id",
    "op",
    "origin",
  ]);
});
for (const pullFirst of [true, false])
  test(
    "a peer with unacknowledged typing detaches its whole chat, pull first " + pullFirst,
    async (t) => {
      const { left, right, root, id } = pair(t);
      if (!left) return;
      await sync(left, right);
      right.manager.addAgentMessage(chat(right, id).id, "user", "unsent");
      left.manager.protectConversation(root.id, [], true, null);
      await sync(left);
      if (pullFirst) await right.engine.pullOnce();
      await sync(right);
      const saved = chat(right, id);
      assert.equal(saved.device_only, 1);
      assert.deepEqual(
        saved.messages.map((m) => m.content),
        ["First message", "unsent"]
      );
      assert.equal(
        right.db
          .prepare(
            "SELECT count(*) n FROM sync_membership WHERE entity IN ('conversation','message')"
          )
          .get().n,
        0
      );
    }
  );
test("frozen creates replay verbatim before withdrawal, and an unseen id is retired", async (t) => {
  const { left, server, root, id } = pair(t);
  if (!left) return;
  server.injectFault("drop_request");
  assert.equal((await left.engine.pushOnce()).status, "network");
  left.manager.protectConversation(root.id, [], true, null);
  const unseen = left.manager.createAgentConversation("SECRET");
  left.manager.protectConversation(unseen.id, [], true, null);
  await sync(left);
  const pushes = server.calls.filter((c) => c.method === "push");
  assert.deepEqual(pushes[0], pushes[1]);
  assert.ok(server.items.get(id).withdrawn);
  assert.ok(server.items.get(unseen.client_conversation_id).withdrawn);
  assert.doesNotMatch(JSON.stringify(pushes), /SECRET/);
});
test("a busy conversation holds sends and incoming edits until release, including withdrawal", async (t) => {
  const busy = new Set();
  const { left, right, root, id, server } = pair(t, { isConversationBusy: (id) => busy.has(id) });
  if (!left) return;
  await sync(left, right);
  const local = chat(right, id);
  busy.add(local.id);
  const partial = right.manager.addAgentMessage(local.id, "assistant", "partial");
  left.manager.updateAgentConversationTitle(root.id, "from peer");
  await sync(left);
  assert.equal((await right.engine.syncUntilQuiet()).status, "inbox_pending");
  assert.equal(right.engine.status().inboxReasons.busy, 1);
  assert.equal(right.engine.status().heldReasons.busy, 1);
  assert.equal(chat(right, id).title, "First");
  assert.equal(server.items.has(partial.client_message_id), false);
  right.manager.updateAgentMessage(partial.id, "final");
  busy.clear();
  await sync(right);
  assert.equal(chat(right, id).title, "from peer");
  assert.equal(server.items.get(partial.client_message_id).fields.content, "final");
  busy.add(local.id);
  left.manager.protectConversation(root.id, [], true, null);
  await sync(left);
  await right.engine.pullOnce();
  assert.ok(chat(right, id));
  assert.ok(right.engine.status().inboxReasons.busy);
  busy.clear();
  await sync(right);
  assert.equal(chat(right, id), undefined);
});
test("a privacy withdrawal leaves even while its conversation is busy", async (t) => {
  const busy = new Set();
  const { left, root, id, server } = pair(t, { isConversationBusy: (id) => busy.has(id) });
  if (!left) return;
  await sync(left);
  assert.ok(server.items.has(id));
  busy.add(root.id);
  left.manager.protectConversation(root.id, [], true, null);
  await left.engine.syncUntilQuiet();
  assert.equal(server.items.get(id).withdrawn, true);
});
test("an old backend gets no chat or blob bytes while unrelated items continue syncing", async (t) => {
  const { left, server, root } = pair(t);
  if (!left) return;
  server.schemaVersion = 10;
  left.manager.addAgentMessage(root.id, "assistant", "SECRET".repeat(13000));
  left.manager.saveTranscription("ok");
  assert.equal((await left.engine.syncUntilQuiet()).heldReasons.backend_too_old, 3);
  assert.equal(server.items.size, 1);
  assert.equal(server.blobs.size, 0);
  assert.doesNotMatch(JSON.stringify(server.calls), /SECRET|First message/);
  server.schemaVersion = 11;
  await sync(left);
  assert.equal(server.items.size, 4);
});
test("account switches suspend, account erasure detaches chats without publishing deletes", async (t) => {
  const db = createDb(t);
  if (!db) return;
  db.setActiveAccountId("owner");
  const server = new FakeServer();
  const mac = connect(db, server);
  const root = db.createAgentConversation("mine");
  db.addAgentMessage(root.id, "user", "message");
  await sync(mac);
  db.setActiveAccountId("other");
  db.createAgentConversation("theirs");
  assert.equal((await mac.engine.syncUntilQuiet()).status, "suspended");
  db.setActiveAccountId("owner");
  await mac.engine.resume(db.getPrivateSpaceId());
  await sync(mac);
  db.deleteAccountData("owner");
  assert.equal(mac.engine.status().state, "suspended");
  assert.equal(mac.engine.status().dirty, 0);
  assert.equal(
    mac.db
      .prepare("SELECT COUNT(*) n FROM sync_membership WHERE entity IN ('conversation','message')")
      .get().n,
    0
  );
  assert.equal(server.items.size, 2);
});
test("user deletes also tombstone the known messages", async (t) => {
  const { left, right, server, root } = pair(t);
  if (!left) return;
  await sync(left, right);
  left.manager.deleteAgentConversation(root.id);
  await sync(left, right);
  assert.ok([...server.items.values()].every((item) => item.deleted && !item.withdrawn));
  assert.equal(right.db.prepare("SELECT count(*) n FROM agent_messages").get().n, 0);
});
test("v7 backfills separate chains, preserves historical privacy and upgrades a bound sync v6", async (t) => {
  const manager = createDb(t);
  if (!manager) return;
  const server = new FakeServer();
  const a = manager.createAgentConversation("Historical");
  const b = manager.createAgentConversation("Other");
  manager.addAgentMessage(a.id, "user", "start");
  manager.addAgentMessage(b.id, "user", "other");
  manager.addAgentMessage(a.id, "assistant", "end");
  connect(manager, server);
  const db = manager.db;
  for (const { name } of db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='trigger' AND (name GLOB 'sync_*' OR name GLOB 'private_*conversation*')"
    )
    .all())
    db.exec(`DROP TRIGGER "${name}"`);
  db.exec(`DROP INDEX idx_agent_messages_client;
    ALTER TABLE agent_messages DROP COLUMN client_message_id;
    ALTER TABLE agent_messages DROP COLUMN turn_client_id;
    ALTER TABLE agent_messages DROP COLUMN predecessor_client_id;
    ALTER TABLE agent_conversations DROP COLUMN device_only;
    UPDATE sync_meta SET version=6; PRAGMA user_version=7;`);
  db.close();
  const reopened = new DatabaseManager();
  t.after(() => reopened.db.close());
  const mac = connect(reopened, server);
  const [first, second] = reopened.getAgentMessages(a.id);
  assert.equal(first.turn_client_id, first.client_message_id);
  assert.equal(second.turn_client_id, first.client_message_id);
  assert.equal(second.predecessor_client_id, first.client_message_id);
  assert.equal(reopened.getAgentMessages(b.id)[0].predecessor_client_id, null);
  assert.equal(reopened.getAgentConversation(a.id).device_only, 1);
  assert.equal(importRows(reopened.db, "conversation", null).length, 0);
  assert.equal(mac.engine.status().dirty, 0);
  reopened.createAgentConversation("New");
  assert.equal(mac.engine.status().dirty, 1);
});
test("export and restore carry live chats, chain and forks to a new library", async (t) => {
  const { left, root, msg, id } = pair(t);
  if (!left) return;
  const fork = left.manager.forkAgentConversation(root.id, msg.id, "selected");
  await sync(left);
  const directory = left.db.name + ".archive";
  const counts = exportLibrary({ db: left.manager, directory });
  assert.equal(counts.conversations, 2);
  assert.equal(counts.messages, 2);
  const server = new FakeServer({ libraryId: randomUUID() });
  const target = connect(createDb(t), server);
  await restoreExport({ db: target.manager, directory, transport: target.transport });
  await sync(target);
  assert.equal(server.items.size, 4);
  assert.equal(server.items.get(fork.client_conversation_id).fields.fork_parent_id, id);
  assert.equal(chat(target, id).messages[0].client_message_id, msg.client_message_id);
});

test("a delayed withdrawal cannot expose the last synced shadows in an export", async (t) => {
  const { left, root, msg } = pair(t);
  if (!left) return;
  left.manager.updateAgentMessage(msg.id, "Large message".repeat(6000));
  left.manager.forkAgentConversation(root.id, msg.id);
  await sync(left);
  assert.ok(left.db.prepare("SELECT 1 FROM sync_blobs WHERE data IS NOT NULL").get());
  left.manager.protectConversation(root.id, [], true, null);
  const preview = exportLibrary({ db: left.manager, directory: left.db.name + ".archive" });
  assert.equal(preview.blobs, 0);
  assert.deepEqual(previewRestore(preview).inventories.blob, []);
  assert.equal(preview.messages, 0);
  assert.equal(preview.conversations, 0);
  assert.equal(preview.tombstones, 4);
});
for (const withdraw of [true, false])
  test("restore preserves retired chat ids, withdrawal " + withdraw, async (t) => {
    const { left, root, msg, id } = pair(t);
    if (!left) return;
    await sync(left);
    if (withdraw) left.manager.protectConversation(root.id, [], true, null);
    else left.manager.deleteAgentConversation(root.id);
    await sync(left);
    const directory = left.db.name + ".archive";
    exportLibrary({ db: left.manager, directory });
    const server = new FakeServer({ libraryId: randomUUID() });
    const target = connect(createDb(t), server);
    await restoreExport({ db: target.manager, directory, transport: target.transport });
    await sync(target);
    for (const itemId of [id, msg.client_message_id]) {
      assert.equal(server.items.get(itemId)?.deleted, true);
      assert.equal(!!server.items.get(itemId)?.withdrawn, withdraw);
    }
    assert.equal(target.db.prepare("SELECT COUNT(*) n FROM agent_conversations").get().n, 0);
  });

test("an unresolved source stays opaque through edits, archive and reconciliation", async (t) => {
  const { left, right, server, root, id } = pair(t);
  if (!left) return;
  const source = randomUUID();
  left.db.exec("INSERT INTO spaces(kind,name,client_space_id) VALUES ('team','Team','team')");
  const team = left.db.prepare("SELECT id FROM spaces WHERE kind='team'").get();
  const note = left.db
    .prepare("INSERT INTO notes(title,content,client_note_id,space_id) VALUES ('Shared','',?,?)")
    .run(source, team.id).lastInsertRowid;
  left.db.prepare("UPDATE agent_conversations SET note_id=? WHERE id=?").run(note, root.id);
  await sync(left, right);
  const peer = chat(right, id);
  assert.equal(peer.note_id, null);
  right.manager.updateAgentConversationTitle(peer.id, "renamed");
  right.manager.archiveAgentConversation(peer.id);
  await sync(right);
  assert.equal(server.items.get(id).fields.source_note_id, source);
  await left.engine.reconcile();
  assert.equal(chat(left, id).note_id, note);
  assert.ok(chat(left, id).archived_at);
});

test("service sends only tagged chat refreshes after remote apply", async (t) => {
  const { left, right, root, msg, id } = pair(t);
  if (!left) return;
  await sync(left);
  const events = [];
  right.db.exec(`UPDATE sync_binding SET backend='{"migrationVersion":10}'`);
  const service = require("../../../src/helpers/sync/service").createSyncService({
    database: right.manager,
    makeTransport: () => right.transport,
    notify: (channel, data) => events.push([channel, data]),
    cloud: null,
    writerIdStore: { get: () => right.engine.status().binding.writer_id, set: () => {} },
    secretCrypto: { encrypt: (s) => Buffer.from(s), decrypt: (b) => ({ value: b.toString() }) },
  });
  t.after(() => service.close());
  await service.syncNow();
  assert.deepEqual(
    events.filter(([channel]) => channel !== "sync-status-changed"),
    [
      ["conversation-synced", { origin: "remote", itemId: id }],
      ["message-synced", { origin: "remote", itemId: msg.client_message_id }],
    ]
  );
  assert.equal(chat(right, id).title, root.title);
});

test("a peer keeping its edited parent still removes a clean fork", async (t) => {
  const { left, right, root, msg, id } = pair(t);
  if (!left) return;
  const fork = left.manager.forkAgentConversation(root.id, msg.id);
  await sync(left, right);
  right.manager.updateAgentConversationTitle(chat(right, id).id, "unacknowledged");
  left.manager.protectConversation(root.id, [], true, null);
  await sync(left);
  await right.engine.pullOnce();
  assert.equal(chat(right, id).device_only, 1);
  assert.equal(chat(right, fork.client_conversation_id), undefined);
  await sync(right);
});

test("a downgraded backend cannot receive an earlier frozen chat batch", async (t) => {
  const { left, server } = pair(t);
  if (!left) return;
  server.injectFault("drop_request");
  await left.engine.pushOnce();
  server.calls.length = 0;
  server.schemaVersion = 10;
  left.manager.saveTranscription("history");
  assert.equal((await left.engine.syncUntilQuiet()).heldReasons.backend_too_old, 2);
  assert.doesNotMatch(JSON.stringify(server.calls), /First message/);
  assert.equal(server.items.size, 1);
  server.schemaVersion = 11;
  await sync(left);
  assert.equal(server.items.size, 3);
});

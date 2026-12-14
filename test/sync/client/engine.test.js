const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
let userDataDir;
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "electron")
    return {
      app: { getPath: () => userDataDir, getAppPath: () => process.cwd(), isReady: () => false },
    };
  return originalLoad.call(this, request, parent, isMain);
};
process.env.NODE_ENV = "test";
const DatabaseManager = require("../../../src/helpers/database");
const { createSyncEngine } = require("../../../src/helpers/sync/engine");
const journal = require("../../../src/helpers/sync/journal");
const { uuidv5 } = require("../../../src/helpers/sync/ids");
const { FakeServer } = require("../fakeServer");
const {
  exportLibrary,
  previewRestore,
  restoreExport,
} = require("../../../src/helpers/sync/export");
const { withTranscriptSegmentIds } = require("../../../src/utils/transcriptSegmentIds");
const { sha256 } = require("../../../src/helpers/sync/canonicalJson");
const LIBRARY = "10000000-0000-4000-8000-000000000001";
const NOW = "2026-12-10T00:00:00.000Z";
function id(key) {
  return uuidv5(LIBRARY, key);
}
function database(t) {
  userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "samma-sync-test-"));
  const directory = userDataDir;
  try {
    const probe = new (require("better-sqlite3"))(":memory:");
    probe.close();
  } catch (error) {
    if (/NODE_MODULE_VERSION|Could not locate the bindings file/.test(error.message)) {
      t.skip("better-sqlite3 native binding is not available for this Node runtime");
      fs.rmSync(directory, { recursive: true, force: true });
      return null;
    }
    throw error;
  }
  const db = new DatabaseManager();
  t.after(() => {
    if (db.db.open) db.db.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  assert.equal(db.db.pragma("user_version", { simple: true }), 10);
  return db;
}
function mac(t, server, name, options = {}) {
  const db = database(t);
  if (!db) return null;
  let serial = 0;
  const binding = {
    library_id: server.libraryId,
    instance_id: server.instanceId,
    epoch: server.epoch,
    device_id: id(`device:${name}`),
    writer_id: id(`writer:${name}`),
  };
  const transport = options.transport || server.transport({ deviceId: binding.device_id });
  const engine = createSyncEngine({
    db,
    transport,
    binding,
    now: () => NOW,
    uuid: () => id(`random:${name}:${++serial}`),
    ...options,
  });
  return { db, engine, binding, transport };
}
function note(mac, key = "note", fields = {}) {
  const itemId = id(key);
  const result = mac.db.db
    .prepare(
      "INSERT INTO notes(title,content,client_note_id,space_id,created_at,updated_at,folder_id) VALUES (?,?,?,?,?,?,?)"
    )
    .run(
      fields.title ?? "Original",
      fields.body ?? "Base body",
      itemId,
      mac.db.getPrivateSpaceId(),
      NOW,
      NOW,
      fields.folderId ?? null
    );
  return { id: itemId, localId: Number(result.lastInsertRowid) };
}
function folder(mac, key = "folder", fields = {}) {
  const itemId = id(key);
  const result = mac.db.db
    .prepare(
      "INSERT INTO folders(name,sort_order,client_folder_id,space_id,parent_folder_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?)"
    )
    .run(
      fields.name ?? "Synced folder",
      fields.sortOrder ?? 0,
      itemId,
      mac.db.getPrivateSpaceId(),
      fields.parentId ?? null,
      NOW,
      NOW
    );
  return { id: itemId, localId: Number(result.lastInsertRowid) };
}
function row(mac, itemId) {
  return mac.db.db.prepare("SELECT * FROM notes WHERE client_note_id=?").get(itemId);
}
function edit(mac, itemId, column, value) {
  mac.db.db.prepare(`UPDATE notes SET ${column}=? WHERE client_note_id=?`).run(value, itemId);
}
async function shared(t, options = {}) {
  const server = new FakeServer();
  const a = mac(t, server, "a", options);
  if (!a) return {};
  const b = mac(t, server, "b", options);
  const item = note(a);
  await a.engine.syncUntilQuiet({});
  await b.engine.syncUntilQuiet({});
  return { server, a, b, item };
}
function barrierTransport(transport) {
  let release;
  let entered;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  return {
    transport: {
      ...transport,
      push: async (args) => {
        entered();
        await gate;
        return transport.push(args);
      },
    },
    release,
    started,
  };
}

test("journal origins, membership gating, soft/hard deletes and explicit merge", (t) => {
  const db = database(t);
  if (!db) return;
  const unbound = { db };
  const old = note(unbound, "before-binding");
  const server = new FakeServer();
  const engine = createSyncEngine({
    db,
    transport: server.transport(),
    binding: {
      library_id: LIBRARY,
      instance_id: server.instanceId,
      device_id: id("device"),
      writer_id: id("writer"),
    },
    now: () => NOW,
    uuid: () => id("random"),
  });
  edit(unbound, old.id, "title", "Old remains private");
  assert.equal(engine.status().dirty, 0);
  journal.withOrigin(db, "remote", () => note(unbound, "remote"));
  journal.withOrigin(db, "maintenance", () => note(unbound, "maintenance"));
  assert.equal(engine.status().dirty, 0);
  const current = note(unbound, "user");
  assert.equal(engine.status().dirty, 1);
  const first = db.db
    .prepare("SELECT generation FROM sync_dirty WHERE item_id=?")
    .get(current.id).generation;
  edit(unbound, current.id, "content", "Typed");
  assert.equal(
    db.db.prepare("SELECT generation FROM sync_dirty WHERE item_id=?").get(current.id).generation,
    first + 1
  );
  journal.withOrigin(db, "merge", () => {
    edit(unbound, current.id, "title", "Merged");
    journal.markDirty(db, "note", current.id);
  });
  assert.equal(
    db.db.prepare("SELECT generation FROM sync_dirty WHERE item_id=?").get(current.id).generation,
    first + 2
  );
  edit(unbound, current.id, "deleted_at", NOW);
  assert.equal(
    db.db.prepare("SELECT deleted FROM sync_dirty WHERE item_id=?").get(current.id).deleted,
    1
  );
  db.db.prepare("DELETE FROM notes WHERE client_note_id=?").run(current.id);
  assert.equal(
    db.db.prepare("SELECT deleted FROM sync_dirty WHERE item_id=?").get(current.id).deleted,
    1
  );
  assert.throws(
    () => journal.withOrigin(db, "maintenance", () => Promise.resolve()),
    /synchronous/
  );
  assert.equal(db.db.prepare("SELECT sync_origin() AS origin").get().origin, "user");
  assert.deepEqual(engine.importLocal({ notes: [old.localId] }), { imported: 1 });
});

test("pre-existing rows never upload before explicit import", async (t) => {
  const db = database(t);
  if (!db) return;
  const old = note({ db }, "old");
  const server = new FakeServer();
  const engine = createSyncEngine({
    db,
    transport: server.transport(),
    binding: {
      library_id: LIBRARY,
      instance_id: server.instanceId,
      device_id: id("device"),
      writer_id: id("writer"),
    },
    now: () => NOW,
  });
  await engine.syncUntilQuiet({});
  assert.equal(server.items.size, 0);
  engine.importLocal({ notes: [old.localId] });
  await engine.syncUntilQuiet({});
  assert.equal(server.items.size, 1);
});

test("freeze, push and ack retain typing during flight and never move pull cursor", async (t) => {
  const server = new FakeServer();
  const blocked = barrierTransport(server.transport());
  const a = mac(t, server, "a", { transport: blocked.transport });
  if (!a) return;
  const item = note(a);
  const pushing = a.engine.pushOnce();
  await blocked.started;
  const before = a.db.db.prepare("SELECT request_bytes FROM sync_ops").get().request_bytes;
  edit(a, item.id, "content", "Typed during flight");
  blocked.release();
  await pushing;
  assert.equal(a.engine.status().dirty, 1);
  assert.equal(a.engine.status().binding.cursor, 0);
  assert.equal(a.db.db.prepare("SELECT request_bytes FROM sync_ops").get().request_bytes, before);
  await a.engine.syncUntilQuiet({});
  assert.equal(server.items.get(item.id).fields.body, "Typed during flight");
});

test("lost committed reply retries identical request and receipt", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server, "a");
  if (!a) return;
  const item = note(a);
  server.injectFault("lose_reply");
  assert.equal((await a.engine.pushOnce()).status, "network");
  assert.equal(server.lastSeq, 1);
  edit(a, item.id, "title", "Next typing");
  await a.engine.pushOnce();
  const calls = server.calls.filter((x) => x.method === "push");
  assert.deepEqual(calls[0].args, calls[1].args);
  assert.equal(server.lastSeq, 1);
  assert.equal(a.engine.status().dirty, 1);
  await a.engine.syncUntilQuiet({});
  assert.equal(server.items.get(item.id).fields.title, "Next typing");
});

test("different fields on two Macs combine", async (t) => {
  const { a, b, item, server } = await shared(t);
  if (!a) return;
  edit(a, item.id, "title", "A title");
  edit(b, item.id, "content", "B body");
  await a.engine.pushOnce();
  await b.engine.pushOnce();
  await b.engine.syncUntilQuiet({});
  await a.engine.syncUntilQuiet({});
  assert.equal(row(a, item.id).title, "A title");
  assert.equal(row(a, item.id).content, "B body");
  assert.equal(row(b, item.id).title, "A title");
  assert.equal(server.items.get(item.id).fields.body, "B body");
});

test("same scalar committed value wins everywhere and records losing value", async (t) => {
  const { a, b, item } = await shared(t);
  if (!a) return;
  edit(a, item.id, "title", "Committed");
  edit(b, item.id, "title", "Losing");
  await a.engine.pushOnce();
  await b.engine.syncUntilQuiet({});
  await a.engine.syncUntilQuiet({});
  assert.equal(row(a, item.id).title, "Committed");
  assert.equal(row(b, item.id).title, "Committed");
  const decision = b.db.db
    .prepare("SELECT detail FROM sync_decisions WHERE kind='scalar_conflict'")
    .get();
  assert.equal(JSON.parse(decision.detail).local, "Losing");
});

test("conflict uses frozen original body base and current typing", async (t) => {
  const merges = [];
  const { a, b, item, server } = await shared(t, {
    mergeMarkdown: (input) => {
      merges.push(input);
      return { status: "merged", body: `${input.local} + ${input.remote}` };
    },
  });
  if (!a) return;
  edit(a, item.id, "content", "Remote body");
  await a.engine.pushOnce();
  edit(b, item.id, "content", "Frozen body");
  const blocked = barrierTransport(b.transport);
  const retry = createSyncEngine({
    db: b.db,
    transport: blocked.transport,
    now: () => NOW,
    mergeMarkdown: (input) => {
      merges.push(input);
      return { status: "merged", body: "Combined" };
    },
  });
  const pending = retry.pushOnce();
  await blocked.started;
  edit(b, item.id, "content", "Current typing");
  blocked.release();
  await pending;
  assert.deepEqual(merges[0], {
    base: "Base body",
    local: "Current typing",
    remote: "Remote body",
  });
  await retry.syncUntilQuiet({});
  assert.equal(server.items.get(item.id).fields.body, "Combined");
});

test("body conflict creates one stable complete variant across retry and both Macs", async (t) => {
  const { a, b, item, server } = await shared(t, { mergeMarkdown: () => ({ status: "conflict" }) });
  if (!a) return;
  edit(a, item.id, "content", "Committed body");
  edit(b, item.id, "content", "Losing body");
  await a.engine.pushOnce();
  server.injectFault("lose_reply");
  await b.engine.pushOnce();
  await b.engine.pushOnce();
  const variantId = uuidv5(LIBRARY, `variant:${item.id}:${b.binding.writer_id}:1`);
  await b.engine.syncUntilQuiet({});
  await a.engine.syncUntilQuiet({});
  assert.equal(server.items.size, 2);
  assert.equal(row(a, variantId).content, "Losing body");
  assert.equal(row(b, variantId).content, "Losing body");
  assert.equal(row(a, item.id).content, "Committed body");
  assert.equal(row(b, item.id).content, "Committed body");
});

for (const first of ["delete", "edit"])
  test(`delete versus edit, ${first} commits first: one recovered variant`, async (t) => {
    const { a, b, item, server } = await shared(t);
    if (!a) return;
    edit(a, item.id, "deleted_at", NOW);
    edit(b, item.id, "content", "Recovered body");
    if (first === "delete") {
      await a.engine.pushOnce();
      await b.engine.pushOnce();
    } else {
      await b.engine.pushOnce();
      await a.engine.pushOnce();
    }
    await a.engine.syncUntilQuiet({});
    await b.engine.syncUntilQuiet({});
    await a.engine.syncUntilQuiet({});
    assert.equal(server.items.get(item.id).deleted, true);
    const recovered = [...server.items.values()].filter((x) =>
      x.fields.title?.startsWith("Recovered: ")
    );
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0].fields.body, "Recovered body");
    assert.ok(row(a, item.id).deleted_at);
    assert.ok(row(b, item.id).deleted_at);
    assert.ok(row(a, recovered[0].id));
    assert.ok(row(b, recovered[0].id));
  });

test("folder tombstone explicitly journals notes moving to root on both Macs", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server, "a");
  if (!a) return;
  const b = mac(t, server, "b");
  const f = folder(a);
  const n = note(a, "in-folder", { folderId: f.localId });
  await a.engine.syncUntilQuiet({});
  await b.engine.syncUntilQuiet({});
  a.db.db.prepare("UPDATE folders SET deleted_at=? WHERE client_folder_id=?").run(NOW, f.id);
  await a.engine.pushOnce();
  assert.equal(row(a, n.id).folder_id, null);
  assert.equal(a.engine.status().dirty, 1);
  await b.engine.pullOnce();
  assert.equal(row(b, n.id).folder_id, null);
  assert.equal(b.engine.status().dirty, 1);
  await a.engine.syncUntilQuiet({});
  await b.engine.syncUntilQuiet({});
  assert.equal(Object.hasOwn(server.items.get(n.id).fields, "folder_id"), false);
});

test("missing folder parent goes to inbox and resolves when parent arrives", async (t) => {
  const server = new FakeServer();
  const parent = id("parent");
  const child = id("child");
  server.commit({
    id: parent,
    entity: "folder",
    fields: { name: "Parent", sort_order: 0 },
    field_revs: { name: 1 },
    lifecycle_rev: 1,
    deleted: false,
  });
  server.commit({
    id: child,
    entity: "folder",
    fields: { name: "Child", parent_id: parent, sort_order: 1 },
    field_revs: { name: 2, parent_id: 2 },
    lifecycle_rev: 2,
    deleted: false,
  });
  server.commit({
    ...server.items.get(parent),
    fields: { name: "Parent renamed", sort_order: 0 },
    field_revs: { name: 3 },
  });
  const a = mac(t, server, "a", { maxPullItems: 1 });
  if (!a) return;
  await a.engine.pullOnce();
  assert.equal(a.engine.status().inbox, 1);
  assert.equal(
    a.db.db.prepare("SELECT 1 FROM folders WHERE client_folder_id=?").get(child),
    undefined
  );
  await a.engine.pullOnce();
  assert.equal(a.engine.status().inbox, 0);
  const p = a.db.db.prepare("SELECT * FROM folders WHERE client_folder_id=?").get(parent);
  assert.equal(
    a.db.db.prepare("SELECT parent_folder_id FROM folders WHERE client_folder_id=?").get(child)
      .parent_folder_id,
    p.id
  );
});

test("nullable note folder defers and a local move cancels its link", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server, "a");
  if (!a) return;
  const adapter = require("../../../src/helpers/sync/adapters/note");
  const f = id("future-folder");
  const n = id("deferred-note");
  adapter.applyItem({
    db: a.db,
    binding: a.engine.status().binding,
    item: { id: n, entity: "note", fields: { title: "Deferred", body: "", folder_id: f } },
    now: () => NOW,
  });
  assert.equal(row(a, n).folder_id, null);
  assert.equal(a.db.db.prepare("SELECT COUNT(*) n FROM sync_deferred_links").get().n, 1);
  edit(a, n, "folder_id", null);
  assert.equal(a.db.db.prepare("SELECT COUNT(*) n FROM sync_deferred_links").get().n, 0);
});

test("large body blob round trip is byte bounded and verified", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server, "a");
  if (!a) return;
  const b = mac(t, server, "b", { maxBlobBytes: 1048576 });
  const body = "large body \ud83d\ude00\n".repeat(90000);
  const n = note(a, "large", { body });
  await a.engine.syncUntilQuiet({});
  const wire = server.items.get(n.id).fields.body;
  assert.ok(wire.$blob);
  assert.equal(server.blobs.size, 1);
  await b.engine.pullOnce();
  assert.equal(b.engine.status().inbox, 1);
  const chunks = server.calls.filter((x) => x.method === "getBlob");
  assert.equal(chunks.length, 1);
  await b.engine.syncUntilQuiet({});
  assert.equal(row(b, n.id).content, body);
  const data = b.db.db.prepare("SELECT data FROM sync_blobs WHERE hash=?").get(wire.$blob).data;
  assert.equal(sha256(data), wire.$blob);
});

test("pull paging applies all rows with no skips", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server, "a");
  if (!a) return;
  const b = mac(t, server, "b", { maxPullItems: 2, maxPullBytes: 1 });
  for (let n = 0; n < 7; n++) note(a, `paged-${n}`);
  await a.engine.syncUntilQuiet({});
  await b.engine.syncUntilQuiet({});
  assert.equal(
    b.db.db.prepare("SELECT COUNT(*) n FROM sync_membership WHERE entity='note'").get().n,
    7
  );
  assert.equal(b.engine.status().binding.cursor, server.lastSeq);
});

test("server restore republishes a missing live note and sends nothing for a soft-deleted note", async (t) => {
  const server = new FakeServer();
  const empty = server.snapshot();
  const a = mac(t, server, "a");
  if (!a) return;
  const live = note(a, "surviving");
  const dead = note(a, "deleted");
  await a.engine.syncUntilQuiet({});
  edit(a, dead.id, "deleted_at", NOW);
  await a.engine.syncUntilQuiet({});
  server.restore(empty);
  server.calls.length = 0;
  assert.equal((await a.engine.syncUntilQuiet({})).status, "quiet");
  assert.equal(a.engine.status().dirty, 0);
  assert.deepEqual(
    server.calls
      .filter((c) => c.method === "push")
      .flatMap((c) => c.args[0].items.map((item) => item.id)),
    [live.id]
  );
  assert.equal(server.items.get(live.id).fields.body, "Base body");
  assert.equal(server.items.has(dead.id), false);
  assert.ok(row(a, live.id));
  assert.ok(row(a, dead.id).deleted_at);
});

test("regression to earlier content restores acknowledged edits", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server, "a");
  if (!a) return;
  const n = note(a);
  await a.engine.syncUntilQuiet({});
  const old = server.snapshot();
  edit(a, n.id, "content", "Acknowledged newer body");
  await a.engine.syncUntilQuiet({});
  server.restore(old);
  await a.engine.syncUntilQuiet({});
  assert.equal(server.items.get(n.id).fields.body, "Acknowledged newer body");
});

test("clone detection rotates writer, settles old ambiguous request and reconciles", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server, "a");
  if (!a) return;
  const n = note(a);
  server.injectFault("lose_reply");
  await a.engine.pushOnce();
  const values = new Map([["db-key", id("different-installation")]]);
  const store = {
    get: async (key) => values.get(key),
    set: async (key, value) => values.set(key, value),
  };
  const engine = createSyncEngine({
    db: a.db,
    transport: a.transport,
    now: () => NOW,
    uuid: () => id("new-writer"),
    writerIdStore: store,
    writerIdKey: "db-key",
  });
  await engine.syncUntilQuiet({});
  assert.equal(server.lastSeq, 1);
  assert.equal(server.items.size, 1);
  assert.equal(engine.status().binding.writer_id, id("new-writer"));
  assert.equal(values.get("db-key"), id("new-writer"));
  assert.equal(row(a, n.id).content, "Base body");
});

test("ack prior_seq never skips unseen fields and late receipts preserve newer pull", async (t) => {
  const { a, b, item, server } = await shared(t);
  if (!a) return;
  edit(a, item.id, "title", "Unseen title");
  await a.engine.pushOnce();
  edit(b, item.id, "content", "Independent body");
  await b.engine.pushOnce();
  const shadow = b.db.db.prepare("SELECT seq FROM sync_shadow WHERE item_id=?").get(item.id);
  assert.equal(shadow.seq, 1);
  assert.equal(server.lastSeq, 3);
  await b.engine.pullOnce();
  assert.equal(row(b, item.id).title, "Unseen title");
});

test("a quota refusal releases the writer and retries the held note after a delete", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server, "quota");
  if (!a) return;
  const original = note(a, "original");
  await a.engine.syncUntilQuiet();
  let full = true;
  const push = a.transport.push;
  a.transport.push = async (request) => {
    if (full && request.items.some((item) => item.op !== "delete"))
      return { status: "library_full" };
    full = false;
    return push(request);
  };
  const added = note(a, "added");
  assert.equal((await a.engine.syncUntilQuiet()).status, "library_full");
  assert.equal(a.engine.status().pending, 0);
  a.db.deleteNote(original.localId);
  assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
  assert.equal(server.items.get(original.id).deleted, true);
  assert.ok(server.items.has(added.id));
});

for (const code of ["too_large", "invalid_request"]) {
  test(code + " partitions the batch and holds only the refused generation", async (t) => {
    const server = new FakeServer();
    const a = mac(t, server, "partition");
    if (!a) return;
    const notes = Array.from({ length: 4 }, (_, i) => note(a, "partition-" + i));
    const bad = notes[1].id;
    const push = a.transport.push;
    const groups = [];
    a.transport.push = async (request) => {
      groups.push(request.items.map((r) => r.id));
      if (request.items.some((r) => r.id === bad && r.set.title !== "Fixed"))
        return { status: code };
      return push(request);
    };
    await a.engine.pushOnce();
    // Split boundaries survive a restart and intervening local writes.
    const later = note(a, "after-partition");
    a.engine = createSyncEngine({ db: a.db, transport: a.transport });
    await a.engine.syncUntilQuiet();
    assert.equal(groups[0].length, 4);
    assert.deepEqual(
      groups[1],
      notes.slice(0, code === "too_large" ? 2 : 1).map((n) => n.id)
    );
    assert.equal(server.items.size, 4);
    assert.ok(server.items.has(later.id));
    assert.deepEqual(a.engine.status().heldReasons, { [code]: 1 });
    assert.equal(a.engine.status().dirty, 1);
    assert.equal(a.engine.status().pending, 0);
    assert.ok(
      a.db.db.prepare("SELECT 1 FROM sync_decisions WHERE kind=? AND item_id=?").get(code, bad)
    );
    const count = groups.length;
    const held = await a.engine.syncUntilQuiet();
    assert.equal(held.status, "outbound_held");
    assert.deepEqual(held.heldReasons, { [code]: 1 });
    assert.equal(groups.length, count);
    edit(a, bad, "title", "Fixed");
    await a.engine.syncUntilQuiet();
    assert.equal(server.items.get(bad).fields.title, "Fixed");
    assert.equal(a.engine.status().held, 0);
  });
}

for (const code of [
  "batch_hash_mismatch",
  "batch_too_old",
  "batch_out_of_order",
  "too_large",
  "invalid_request",
]) {
  test(code + " releases a parked snapshot before rebuilding", async (t) => {
    const { a, b, item, server } = await shared(t);
    if (!a) return;
    edit(a, item.id, "content", "Local body");
    const second = note(a, "another");
    server.injectFault("drop_request");
    assert.equal((await a.engine.pushOnce()).status, "network");
    edit(b, item.id, "title", "Remote title");
    await b.engine.pushOnce();
    await a.engine.pullOnce();
    assert.equal(a.engine.status().inbox, 1);
    const previous = a.engine.status().binding.writer_id;
    const push = a.transport.push;
    a.transport.push = async () => {
      a.transport.push = push;
      return { status: code };
    };
    await a.engine.pushOnce();
    assert.equal(a.engine.status().inbox, 0);
    assert.equal(row(a, item.id).title, "Remote title");
    assert.notEqual(a.engine.status().binding.writer_id, previous);
    await a.engine.syncUntilQuiet();
    assert.equal(server.items.get(item.id).fields.body, "Local body");
    assert.equal(server.items.get(item.id).fields.title, "Remote title");
    assert.ok(server.items.get(second.id));
  });
}

for (const [code, state] of [
  ["writer_too_old", "update_required"],
  ["moved_or_frozen", "library_frozen"],
]) {
  test(code + " reports queued items and permits pulls", async (t) => {
    const { a, b, item, server } = await shared(t);
    if (!a) return;
    note(a, "blocked");
    const push = a.transport.push;
    let calls = 0;
    a.transport.push = async () => {
      calls++;
      return { status: code };
    };
    assert.equal((await a.engine.pushOnce()).status, code);
    edit(b, item.id, "title", "Readable");
    await b.engine.pushOnce();
    assert.equal((await a.engine.syncUntilQuiet()).status, code);
    assert.equal(row(a, item.id).title, "Readable");
    assert.equal(a.engine.status().state, state);
    assert.equal(a.engine.status().blocked, 1);
    assert.equal(a.engine.status().blockedReason, code);
    if (code === "writer_too_old") assert.equal(calls, 1);
    a.transport.push = push;
    a.engine = createSyncEngine({ db: a.db, transport: a.transport, writerVersion: 2 });
    assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
    assert.equal(server.items.size, 2);
    assert.equal(a.engine.status().blocked, 0);
  });
}

test("stale epoch during push reconciles before replaying edits", async (t) => {
  const { a, item, server } = await shared(t);
  if (!a) return;
  edit(a, item.id, "title", "After epoch change");
  const push = a.transport.push;
  a.transport.push = async (args) => {
    a.transport.push = push;
    server.epoch++;
    return push(args);
  };
  assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
  assert.equal(a.engine.status().binding.epoch, server.epoch);
  assert.ok(server.calls.some((c) => c.method === "inventory"));
  assert.equal(server.items.get(item.id).fields.title, "After epoch change");
});

test("export hashes and restore preview counts, then restore into an empty binding", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server, "a");
  if (!a) return;
  const f = folder(a);
  const n = note(a, "export-note", { folderId: f.localId, body: "Export body" });
  await a.engine.syncUntilQuiet({});
  edit(a, n.id, "content", "Unsynced latest body");
  a.db.db
    .prepare("UPDATE notes SET transcript=? WHERE client_note_id=?")
    .run('[{"text":"Saved transcript"}]', n.id);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "samma-sync-export-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  exportLibrary({ db: a.db, directory: dir });
  const preview = previewRestore({ directory: dir });
  assert.deepEqual(preview.counts, {
    items: 3,
    notes: 1,
    folders: 1,
    transcriptEditions: 1,
    dictations: 0,
    dictionaryWords: 0,
    snippets: 0,
    templates: 0,
    conversations: 0,
    messages: 0,
    tombstones: 0,
    blobs: 1,
  });
  const targetServer = new FakeServer({ libraryId: id("restored-library") });
  const b = mac(t, targetServer, "b");
  await restoreExport({ db: b.db, transport: b.transport, directory: dir, now: () => NOW });
  await b.engine.syncUntilQuiet({});
  assert.equal(row(b, n.id).content, "Unsynced latest body");
  assert.equal(targetServer.items.size, 3);
  assert.deepEqual(
    JSON.parse(row(b, n.id).transcript),
    withTranscriptSegmentIds([{ text: "Saved transcript" }])
  );
  await assert.rejects(
    restoreExport({ db: b.db, transport: b.transport, directory: dir }),
    /empty_binding/
  );
  fs.writeFileSync(path.join(dir, `bodies/${n.id}.md`), "corrupt");
  assert.throws(() => previewRestore({ directory: dir }), /hash_mismatch/);
});

test("deterministic replay of the same seed and schedule has identical final state", async (t) => {
  async function run() {
    const server = new FakeServer();
    const a = mac(t, server, "a");
    if (!a) return null;
    const b = mac(t, server, "b");
    const n = note(a);
    await a.engine.syncUntilQuiet({});
    await b.engine.syncUntilQuiet({});
    edit(a, n.id, "title", "First");
    edit(b, n.id, "content", "Second");
    server.injectFault("lose_reply");
    await a.engine.pushOnce();
    await b.engine.pushOnce();
    await a.engine.syncUntilQuiet({});
    await b.engine.syncUntilQuiet({});
    await a.engine.syncUntilQuiet({});
    return server.snapshot();
  }
  const first = await run();
  if (!first) return;
  assert.deepEqual(await run(), first);
});

test("cascading folder deletes freeze children before parents", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server, "cascade");
  if (!a) return;
  const p = folder(a, "cascade-parent", { name: "Cascade parent" });
  const c = folder(a, "cascade-child", { name: "Cascade child", parentId: p.localId });
  const n = note(a, "cascade-note", { folderId: c.localId });
  await a.engine.syncUntilQuiet({});
  // Journal parent first to prove batch ordering does not depend on edit order.
  a.db.db.prepare("UPDATE folders SET deleted_at=? WHERE client_folder_id=?").run(NOW, p.id);
  a.db.db.prepare("UPDATE folders SET deleted_at=? WHERE client_folder_id=?").run(NOW, c.id);
  await a.engine.syncUntilQuiet({});
  const deletes = server.calls
    .filter((x) => x.method === "push")
    .flatMap((x) => x.args[0].items)
    .filter((x) => x.op === "delete");
  assert.deepEqual(
    deletes.map((x) => x.id),
    [c.id, p.id]
  );
  assert.equal(server.items.get(p.id).deleted, true);
  assert.equal(row(a, n.id).folder_id, null);
});

test("parent delete races a new remote subfolder: pull, cascade and retry", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server, "race-a");
  if (!a) return;
  const b = mac(t, server, "race-b");
  const p = folder(a, "race-parent", { name: "Race parent" });
  await a.engine.syncUntilQuiet({});
  await b.engine.syncUntilQuiet({});
  a.db.db.prepare("UPDATE folders SET deleted_at=? WHERE client_folder_id=?").run(NOW, p.id);
  const parentB = b.db.db.prepare("SELECT id FROM folders WHERE client_folder_id=?").get(p.id);
  const child = folder(b, "race-child", { name: "Race child", parentId: parentB.id });
  const n = note(b, "race-note", { folderId: child.localId });
  await b.engine.syncUntilQuiet({});
  const rejection = await a.engine.pushOnce();
  assert.equal(rejection.results[0].code, "folder_graph");
  await a.engine.syncUntilQuiet({});
  await b.engine.syncUntilQuiet({});
  await a.engine.syncUntilQuiet({});
  assert.equal(server.items.get(p.id).deleted, true);
  assert.equal(server.items.get(child.id).deleted, true);
  assert.equal(row(a, n.id).folder_id, null);
  assert.equal(row(b, n.id).folder_id, null);
  assert.equal(a.engine.status().dirty, 0);
});

test("canonical folder name applies while an unrelated edit is in flight", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server, "names-a");
  if (!a) return;
  folder(a, "name-first", { name: "Clash" });
  await a.engine.syncUntilQuiet({});
  const blocked = barrierTransport(server.transport());
  const b = mac(t, server, "names-b", { transport: blocked.transport });
  const f = folder(b, "name-second", { name: "Clash" });
  const pushing = b.engine.pushOnce();
  await blocked.started;
  b.db.db.prepare("UPDATE folders SET sort_order=9 WHERE client_folder_id=?").run(f.id);
  blocked.release();
  await pushing;
  assert.equal(
    b.db.db.prepare("SELECT name FROM folders WHERE client_folder_id=?").get(f.id).name,
    "Clash (2)"
  );
  await b.engine.pushOnce();
  assert.equal(server.items.get(f.id).fields.sort_order, 9);
  assert.equal(b.engine.status().dirty, 0);
  // Renaming back to the colliding stem resolves to the existing name: equivalent.
  b.db.db.prepare("UPDATE folders SET name='Clash' WHERE client_folder_id=?").run(f.id);
  const result = await b.engine.pushOnce();
  assert.equal(result.results[0].outcome, "equivalent");
  assert.equal(
    b.db.db.prepare("SELECT name FROM folders WHERE client_folder_id=?").get(f.id).name,
    "Clash (2)"
  );
});

test("default folders use library-scoped ids and adopt only a matching unbound built-in", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server, "defaults-a");
  if (!a) return;
  const b = mac(t, server, "defaults-b");
  const personal = a.db.db
    .prepare("SELECT id FROM folders WHERE is_default=1 AND name='Personal' AND space_id=?")
    .get(a.db.getPrivateSpaceId());
  a.engine.importLocal({ folders: [personal.id] });
  await a.engine.syncUntilQuiet({});
  const stableId = uuidv5(LIBRARY, "folder:default:personal");
  assert.ok(server.items.has(stableId));
  await b.engine.syncUntilQuiet({});
  assert.equal(b.engine.status().inbox, 0);
  assert.equal(
    b.db.db
      .prepare("SELECT COUNT(*) n FROM folders WHERE name='Personal' AND space_id=?")
      .get(b.db.getPrivateSpaceId()).n,
    1
  );
  assert.equal(
    b.db.db
      .prepare("SELECT client_folder_id FROM folders WHERE name='Personal' AND space_id=?")
      .get(b.db.getPrivateSpaceId()).client_folder_id,
    stableId
  );
});

test("a stale conflict receipt cannot overwrite a newer pull", async (t) => {
  const { a, b, item, server } = await shared(t);
  if (!a) return;
  edit(a, item.id, "title", "First committed");
  await a.engine.syncUntilQuiet({});
  edit(b, item.id, "title", "Losing edit");
  server.injectFault("lose_reply");
  await b.engine.pushOnce();
  edit(a, item.id, "title", "Newer committed");
  await a.engine.syncUntilQuiet({});
  await b.engine.pullOnce();
  assert.equal(row(b, item.id).title, "Losing edit");
  await b.engine.pushOnce();
  assert.equal(row(b, item.id).title, "Newer committed");
  assert.equal(
    b.db.db.prepare("SELECT seq FROM sync_shadow WHERE item_id=?").get(item.id).seq,
    server.items.get(item.id).seq
  );
});

test("a Mac that first sees a tombstone can restore it after server regression", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server, "tombstone-a");
  if (!a) return;
  const n = note(a);
  await a.engine.syncUntilQuiet({});
  const liveBackup = server.snapshot();
  edit(a, n.id, "deleted_at", NOW);
  await a.engine.syncUntilQuiet({});
  const b = mac(t, server, "tombstone-b");
  await b.engine.syncUntilQuiet({});
  assert.ok(row(b, n.id).deleted_at);
  server.restore(liveBackup);
  await b.engine.syncUntilQuiet({});
  assert.equal(server.items.get(n.id).deleted, true);
});

test("maintenance eviction stays local even through server regression", async (t) => {
  const server = new FakeServer();
  const empty = server.snapshot();
  const a = mac(t, server, "eviction");
  if (!a) return;
  const n = note(a);
  await a.engine.syncUntilQuiet({});
  journal.withOrigin(a.db, "maintenance", () => {
    a.db.db.prepare("INSERT INTO sync_evicted(entity,item_id) VALUES ('note',?)").run(n.id);
    a.db.db.prepare("DELETE FROM notes WHERE client_note_id=?").run(n.id);
  });
  assert.equal(a.engine.status().dirty, 0);
  server.restore(empty);
  await a.engine.syncUntilQuiet({});
  assert.equal(server.items.get(n.id).fields.body, "Base body");
  assert.equal(server.items.get(n.id).deleted, false);
  assert.equal(row(a, n.id), undefined);
});

test("sealed binding neither journals new rows nor contacts the server", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server, "sealed");
  if (!a) return;
  a.db.db.prepare("UPDATE sync_binding SET state='sealed'").run();
  note(a, "sealed-local");
  assert.equal(a.engine.status().dirty, 0);
  assert.equal(a.db.db.prepare("SELECT sync_bound() AS active").get().active, 0);
  assert.equal((await a.engine.pushOnce()).status, "sealed");
  assert.equal((await a.engine.pullOnce()).status, "sealed");
  assert.equal(server.calls.length, 0);
});

test("divergent restored branch preserves an acknowledged body in a variant", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server, "branch");
  if (!a) return;
  const n = note(a);
  await a.engine.syncUntilQuiet({});
  const old = server.snapshot();
  edit(a, n.id, "content", "Acknowledged branch");
  await a.engine.syncUntilQuiet({});
  server.restore(old);
  const commit = (body) =>
    server.commit({
      ...server.items.get(n.id),
      fields: { ...server.items.get(n.id).fields, body },
      field_revs: { ...server.items.get(n.id).field_revs, body: server.lastSeq + 1 },
    });
  commit("Different branch");
  commit("New branch commit");
  await a.engine.syncUntilQuiet({});
  assert.equal(row(a, n.id).content, "New branch commit");
  assert.equal(
    [...server.items.values()].filter((x) => x.fields.body === "Acknowledged branch").length,
    1
  );
  assert.equal(
    a.db.db.prepare("SELECT COUNT(*) n FROM sync_decisions WHERE kind='server_regression'").get().n,
    1
  );
});

test("a newer tombstone cancels an older missing-parent inbox item", async (t) => {
  const server = new FakeServer();
  const p = id("inbox-parent");
  const c = id("inbox-child");
  server.commit({
    id: p,
    entity: "folder",
    fields: { name: "Inbox parent" },
    field_revs: { name: 1 },
    lifecycle_rev: 1,
    deleted: false,
  });
  server.commit({
    id: c,
    entity: "folder",
    fields: { name: "Inbox child", parent_id: p },
    field_revs: { name: 2, parent_id: 2 },
    lifecycle_rev: 2,
    deleted: false,
  });
  server.commit({
    ...server.items.get(p),
    fields: { name: "Renamed inbox parent" },
    field_revs: { name: 3 },
  });
  const a = mac(t, server, "inbox-delete", { maxPullItems: 1 });
  if (!a) return;
  await a.engine.pullOnce();
  assert.equal(a.engine.status().inbox, 1);
  server.commit({
    ...server.items.get(c),
    deleted: true,
    lifecycle_rev: 4,
    fields: {},
    field_revs: {},
  });
  server.commit({
    ...server.items.get(p),
    fields: { name: "Latest inbox parent" },
    field_revs: { name: 5 },
  });
  await a.engine.pullOnce();
  await a.engine.pullOnce();
  assert.equal(a.engine.status().inbox, 0);
  assert.ok(
    a.db.db.prepare("SELECT deleted_at FROM folders WHERE client_folder_id=?").get(c).deleted_at
  );
});

test("typing while a remote blob is downloading merges against the visible original base", async (t) => {
  const { a, b, item, server } = await shared(t, {
    maxBlobBytes: 1048576,
    mergeMarkdown: () => ({ status: "conflict" }),
  });
  if (!a) return;
  const body = "R".repeat(1100000);
  edit(a, item.id, "content", body);
  await a.engine.syncUntilQuiet({});
  await b.engine.pullOnce();
  assert.equal(b.engine.status().inbox, 1);
  assert.equal(row(b, item.id).content, "Base body");
  edit(b, item.id, "content", "Typed while downloading");
  edit(a, item.id, "title", "Remote title during download");
  await a.engine.syncUntilQuiet({});
  const result = await b.engine.syncUntilQuiet({});
  assert.equal(result.status, "quiet");
  const variants = [...server.items.values()].filter((x) =>
    x.fields.title?.startsWith("Variant: ")
  );
  assert.equal(variants.length, 1);
  assert.equal(variants[0].fields.body, "Typed while downloading");
  assert.equal(row(b, item.id).content, body);
  assert.equal(b.engine.status().inbox, 0);
});

test("lost patch reply parks the pull and preserves subsequent title and body", async (t) => {
  const { server, a, b, item } = await shared(t);
  if (!a) return;
  edit(a, item.id, "title", "Draft");
  edit(a, item.id, "content", "Draft body");
  server.injectFault("lose_reply", "push");
  assert.equal((await a.engine.pushOnce()).status, "network");
  edit(a, item.id, "title", "Final");
  edit(a, item.id, "content", "Final body");
  await a.engine.pullOnce();
  const inbox = a.db.db.prepare("SELECT * FROM sync_inbox WHERE item_id=?").get(item.id);
  assert.equal(inbox.reason, "awaiting_ack");
  assert.equal(JSON.parse(inbox.raw).seq, a.engine.status().binding.cursor);
  assert.equal(row(a, item.id).title, "Final");
  assert.equal(row(a, item.id).content, "Final body");
  await a.engine.pushOnce();
  assert.equal(a.engine.status().inbox, 0);
  await a.engine.syncUntilQuiet({});
  await b.engine.syncUntilQuiet({});
  assert.equal(row(b, item.id).content, "Final body");
  assert.equal(server.items.get(item.id).fields.title, "Final");
  assert.equal(server.items.size, 1);
});

test("two pull conflicts before a push retain both losing texts", async (t) => {
  const { server, a, b, item } = await shared(t);
  if (!a) return;
  const { hashJson } = require("../../../src/helpers/sync/canonicalJson");
  for (const n of [1, 2]) {
    edit(a, item.id, "content", "Local " + n);
    edit(b, item.id, "content", "Remote " + n);
    await b.engine.syncUntilQuiet({});
    const { seq, fields } = server.items.get(item.id);
    const variant = id(
      `variant:${item.id}:seq:${seq}:${hashJson({ ...fields, body: "Local " + n })}`
    );
    await a.engine.pullOnce();
    assert.equal(row(a, variant).content, "Local " + n);
  }
  await a.engine.syncUntilQuiet({});
  assert.deepEqual([...server.items.values()].map((i) => i.fields.body).sort(), [
    "Local 1",
    "Local 2",
    "Remote 2",
  ]);
});

function otherSpace(a, kind = "private", account = null) {
  return Number(
    a.db.db
      .prepare(
        "INSERT INTO spaces(kind,name,client_space_id,workspace_id,account_id) VALUES (?,?,?,?,?)"
      )
      .run(kind, "Other", id("space-" + kind), "other-workspace", account).lastInsertRowid
  );
}
test("bound Private space gates inserts, explicit imports, moves and legacy cloud writes", async (t) => {
  const server = new FakeServer(),
    a = mac(t, server, "scope");
  if (!a) return;
  const scope = a.engine.status().binding.space_id;
  const other = otherSpace(a),
    team = otherSpace(a, "team");
  for (const space of [other, team]) {
    const local = a.db.db
      .prepare(
        "INSERT INTO notes(title,content,client_note_id,space_id) VALUES ('Imported','Private bytes',?,?)"
      )
      .run(id("import-" + space), space).lastInsertRowid;
    assert.throws(() => a.engine.importLocal({ notes: [Number(local)] }), /outside_bound_space/);
  }
  a.db.upsertNoteFromCloud(
    {
      id: id("cloud"),
      client_note_id: id("cloud note"),
      title: "Legacy",
      content: "Legacy",
      created_at: NOW,
      updated_at: NOW,
    },
    null,
    scope
  );
  a.db.upsertFolderFromCloud(
    {
      id: id("cloud folder"),
      client_folder_id: id("legacy folder"),
      name: "Legacy",
      sort_order: 1,
      created_at: NOW,
      updated_at: NOW,
    },
    scope
  );
  assert.ok(row(a, id("cloud note")));
  assert.ok(
    a.db.db.prepare("SELECT id FROM folders WHERE client_folder_id=?").get(id("legacy folder"))
  );
  assert.equal(a.engine.status().dirty, 0);
  const item = id("import-" + other);
  edit(a, item, "space_id", scope);
  await a.engine.syncUntilQuiet({});
  assert.deepEqual([...server.items.keys()], [item]);
  edit(a, item, "space_id", other);
  edit(a, item, "content", "Outside edit");
  await a.engine.syncUntilQuiet({});
  assert.ok(server.items.get(item).deleted);
  assert.equal(row(a, item).space_id, other);
  assert.equal(row(a, item).deleted_at, null);
  assert.equal(row(a, item).content, "Outside edit");
  edit(a, item, "space_id", scope);
  await a.engine.syncUntilQuiet({});
  assert.equal(server.items.size, 2);
  assert.equal([...server.items.values()].find((i) => !i.deleted).fields.body, "Outside edit");
});

test("duplicate default keys stay pushable and other spaces keep their defaults private", async (t) => {
  const server = new FakeServer(),
    a = mac(t, server, "defaults");
  if (!a) return;
  const db = a.db.db,
    space = a.engine.status().binding.space_id;
  a.db.ensureDefaultFolders(otherSpace(a));
  const original = db
    .prepare("SELECT id FROM folders WHERE default_key='personal' AND space_id=?")
    .get(space);
  a.engine.importLocal({ folders: [original.id] });
  db.prepare(
    "INSERT INTO folders(name,is_default,default_key,client_folder_id,space_id) VALUES ('Extra',1,'personal',?,?)"
  ).run(id("extra"), space);
  assert.equal((await a.engine.syncUntilQuiet({})).status, "quiet");
  assert.equal(server.items.size, 2);
  assert.ok(server.items.has(id("folder:default:personal")));
  assert.equal(server.items.get(id("extra")).fields.default_key, undefined);
  assert.equal(
    db.prepare("SELECT COUNT(*) n FROM sync_decisions WHERE kind='duplicate_default_key'").get().n,
    1
  );
});

test("renamed seed converges on the same default ID across two creates", async (t) => {
  const server = new FakeServer();
  const devices = [];
  for (const name of ["My journal", "Personal"]) {
    const db = database(t);
    if (!db) return;
    const space = db.getPrivateSpaceId();
    const seed = db.db
      .prepare("SELECT id FROM folders WHERE space_id=? AND default_key='personal'")
      .get(space);
    db.db.prepare("UPDATE folders SET name=? WHERE id=?").run(name, seed.id);
    db.ensureDefaultFolders(space);
    assert.equal(
      db.db
        .prepare("SELECT COUNT(*) n FROM folders WHERE space_id=? AND default_key='personal'")
        .get(space).n,
      1
    );
    const engine = createSyncEngine({
      db,
      transport: server.transport(),
      binding: {
        library_id: LIBRARY,
        instance_id: server.instanceId,
        device_id: id(name),
        writer_id: id("writer " + name),
      },
    });
    engine.importLocal({ folders: [seed.id] });
    await engine.pushOnce();
    devices.push({ db, engine });
  }
  for (const mac of devices) {
    await mac.engine.syncUntilQuiet({});
    assert.equal(
      mac.db.db
        .prepare("SELECT name FROM folders WHERE client_folder_id=?")
        .get(id("folder:default:personal")).name,
      "My journal"
    );
  }
  assert.equal(server.items.size, 1);
  assert.equal(server.items.get(id("folder:default:personal")).fields.name, "My journal");
});

test("partial Private moves preserve membership, peer edits and local placement", async (t) => {
  const { a, b, item, server } = await shared(t);
  if (!a) return;
  const f = folder(a),
    other = otherSpace(b);
  note(a, "member staying behind");
  await a.engine.syncUntilQuiet({});
  await b.engine.syncUntilQuiet({});
  journal.withOrigin(b.db, "maintenance", () => {
    edit(b, item.id, "space_id", other);
    b.db.db.prepare("UPDATE folders SET space_id=? WHERE client_folder_id=?").run(other, f.id);
  });
  b.db.getPrivateSpaceId = () => other;
  const fresh = note(a, "new"),
    freshFolder = folder(a, "new folder", { name: "Fresh" });
  edit(a, item.id, "title", "Remote edit");
  a.db.db.prepare("UPDATE folders SET name='Rename' WHERE id=?").run(f.localId);
  await a.engine.syncUntilQuiet({});
  await b.engine.syncUntilQuiet({});
  const folderRow = (i) => b.db.db.prepare("SELECT * FROM folders WHERE client_folder_id=?").get(i);
  assert.equal(folderRow(f.id).space_id, other);
  assert.equal(folderRow(f.id).name, "Rename");
  assert.equal(row(b, item.id).space_id, other);
  assert.equal(row(b, item.id).title, "Remote edit");
  for (const { id: moved } of [item, f]) {
    assert.ok(b.db.db.prepare("SELECT 1 FROM sync_membership WHERE item_id=?").get(moved));
    assert.equal(server.items.get(moved).deleted, false);
  }
  assert.equal(row(b, fresh.id).space_id, b.engine.status().binding.space_id);
  assert.equal(folderRow(freshFolder.id).space_id, b.engine.status().binding.space_id);
});

for (const [operation, method] of [
  ["pushOnce", "push"],
  ["pullOnce", "pull"],
  ["reconcile", "inventory"],
]) {
  test(
    operation + " discards an old result after the binding changes and changes back",
    async (t) => {
      const server = new FakeServer(),
        a = mac(t, server, "fence");
      if (!a) return;
      const n = note(a);
      const original = a.transport[method];
      a.transport[method] = async (...args) => {
        const response = await original(...args);
        a.db.db.exec(
          "UPDATE sync_binding SET state='sealed'; UPDATE sync_binding SET state='active'"
        );
        return response;
      };
      assert.equal((await a.engine[operation]()).status, "binding_changed");
      assert.equal(a.engine.status().dirty, 1);
      assert.equal(a.engine.status().binding.cursor, 0);
      assert.equal(
        a.db.db.prepare("SELECT seq FROM sync_shadow WHERE item_id=?").get(n.id),
        undefined
      );
      if (operation === "pushOnce") assert.equal(a.engine.status().pending, 1);
    }
  );
}

test("push, pull and reconcile share the connection mutex", async (t) => {
  const server = new FakeServer(),
    blocked = barrierTransport(server.transport());
  const a = mac(t, server, "mutex", { transport: blocked.transport });
  if (!a) return;
  note(a);
  const push = a.engine.pushOnce();
  await blocked.started;
  const pull = a.engine.pullOnce(),
    reconcile = a.engine.reconcile();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(server.calls.filter((c) => ["pull", "inventory"].includes(c.method)).length, 0);
  blocked.release();
  assert.deepEqual(
    (await Promise.all([push, pull, reconcile])).map((r) => r.status),
    ["ok", "ok", "ok"]
  );
});

test("never-uploaded deletes send nothing while an ambiguous create settles first", async (t) => {
  const server = new FakeServer(),
    a = mac(t, server, "new-deletes");
  if (!a) return;
  const hard = note(a, "hard"),
    soft = note(a, "soft");
  a.db.deleteNote(hard.localId);
  edit(a, soft.id, "deleted_at", NOW);
  assert.equal((await a.engine.pushOnce()).status, "quiet");
  assert.equal(server.calls.filter((c) => c.method === "push").length, 0);
  const sent = note(a, "already sent");
  server.injectFault("lose_reply", "push");
  await a.engine.pushOnce();
  a.db.deleteNote(sent.localId);
  await a.engine.pullOnce();
  await a.engine.syncUntilQuiet({});
  assert.ok(server.items.get(sent.id).deleted);
  assert.equal(server.items.size, 1);
});

test("account erasure, retention and tombstone cleanup never publish deletes", async (t) => {
  const db = database(t);
  if (!db) return;
  db.setActiveAccountId("acct");
  const server = new FakeServer(),
    engine = createSyncEngine({
      db,
      transport: server.transport(),
      binding: {
        library_id: LIBRARY,
        instance_id: server.instanceId,
        device_id: id("account"),
        writer_id: id("account writer"),
      },
    });
  const saved = db.saveNote(
    "account note",
    "body",
    "personal",
    null,
    null,
    null,
    db.getPrivateSpaceId()
  );
  const kept = { id: saved.note.client_note_id, localId: saved.note.id };
  assert.equal(row({ db }, kept.id).account_id, "acct");
  await engine.syncUntilQuiet({});
  const expired = note({ db }, "maintenance tombstone");
  await engine.syncUntilQuiet({});
  journal.withOrigin(db, "maintenance", () => edit({ db }, expired.id, "deleted_at", NOW));
  db.deleteTranscriptionsExpiredBefore(1);
  db._removeNeverSyncedTombstones();
  assert.equal(row({ db }, expired.id), undefined);
  assert.equal(server.items.get(expired.id).deleted, false);
  edit({ db }, kept.id, "title", "pending local edit");
  db.deleteAccountData("acct");
  assert.equal(row({ db }, kept.id), undefined);
  assert.equal(engine.status().dirty, 0);
  assert.equal(db.db.prepare("SELECT count(*) AS n FROM sync_membership").get().n, 0);
  const peer = mac(t, server, "survivor");
  await peer.engine.syncUntilQuiet();
  edit(peer, kept.id, "title", "peer edit");
  const fresh = note(peer, "peer new");
  await peer.engine.syncUntilQuiet();
  for (let pass = 0; pass < 2; pass++)
    assert.equal((await engine.syncUntilQuiet()).status, "suspended");
  assert.equal(engine.status().inbox, 0);
  assert.equal(server.items.get(kept.id).deleted, false);
  db.setActiveAccountId(null);
  engine.resume(db.getPrivateSpaceId());
  assert.equal((await engine.syncUntilQuiet()).status, "quiet");
  assert.equal(row({ db }, fresh.id).title, "Original");
});

test("malformed local fields do not block other dirty items", async (t) => {
  const server = new FakeServer(),
    a = mac(t, server, "bad-local");
  if (!a) return;
  const bad = note(a, "bad"),
    good = note(a, "good");
  edit(a, bad.id, "participants", "invalid JSON");
  const result = await a.engine.pushOnce();
  assert.deepEqual(
    result.results.map((r) => r.id),
    [good.id]
  );
  assert.equal(
    a.db.db.prepare("SELECT kind FROM sync_decisions WHERE item_id=?").get(bad.id).kind,
    "invalid_local_fields"
  );
  edit(a, bad.id, "participants", "[]");
  await a.engine.syncUntilQuiet({});
  assert.ok(server.items.has(bad.id));
});

test("restoring seq 1 discards a parked seq 2 and re-sends Draft", async (t) => {
  const { a, b, item, server } = await shared(t);
  if (!a) return;
  const original = server.snapshot();
  edit(a, item.id, "title", "Draft");
  server.injectFault("lose_reply");
  assert.equal((await a.engine.pushOnce()).status, "network");
  await a.engine.pullOnce();
  const parked = a.db.db.prepare("SELECT reason,raw FROM sync_inbox WHERE item_id=?").get(item.id);
  assert.equal(parked.reason, "awaiting_ack");
  assert.equal(JSON.parse(parked.raw).seq, 2);
  server.restore(original);
  assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
  await b.engine.syncUntilQuiet();
  assert.equal(server.items.get(item.id).fields.title, "Draft");
  assert.equal(row(b, item.id).title, "Draft");
  assert.equal(
    a.db.db.prepare("SELECT seq FROM sync_shadow WHERE item_id=?").get(item.id).seq,
    server.lastSeq
  );
  edit(b, item.id, "title", "Later edit");
  await b.engine.syncUntilQuiet();
  await a.engine.syncUntilQuiet();
  assert.equal(row(a, item.id).title, "Later edit");
});

test("a deadline releases the mutex and retries the committed request bytes", async (t) => {
  const server = new FakeServer(),
    a = mac(t, server, "timeout", { timeoutMs: 50 });
  if (!a) return;
  note(a);
  const push = a.transport.push;
  a.transport.push = async (args) => {
    await push(args);
    a.transport.push = push;
    return new Promise(() => {});
  };
  const timedOut = a.engine.pushOnce(),
    queued = a.engine.pullOnce();
  assert.equal((await timedOut).status, "network");
  assert.equal((await queued).status, "ok");
  assert.equal(a.db.db.prepare("SELECT state FROM sync_ops").get().state, "sent");
  await a.engine.syncUntilQuiet();
  const requests = server.calls.filter((call) => call.method === "push");
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0].args, requests[1].args);
  assert.equal(server.lastSeq, 1);
});

test("a refused singleton replays the parked edit and remains held", async (t) => {
  const { a, b, item, server } = await shared(t);
  if (!a) return;
  edit(a, item.id, "content", "Needs attention");
  server.injectFault("drop_request");
  await a.engine.pushOnce();
  edit(b, item.id, "title", "New remote title");
  await b.engine.pushOnce();
  await a.engine.pullOnce();
  a.transport.push = async () => ({ status: "invalid_request" });
  assert.equal((await a.engine.syncUntilQuiet()).status, "outbound_held");
  assert.equal(a.engine.status().held, 1);
  assert.equal(a.engine.status().inbox, 0);
  assert.equal(row(a, item.id).title, "New remote title");
  assert.equal(row(a, item.id).content, "Needs attention");
});

test("queued operations read the binding after the preceding writer rotation", async (t) => {
  const server = new FakeServer(),
    a = mac(t, server, "queue");
  if (!a) return;
  note(a);
  const push = a.transport.push;
  a.transport.push = async () => {
    a.transport.push = push;
    return { status: "batch_hash_mismatch" };
  };
  const old = a.engine.status().binding.writer_id;
  const results = await Promise.all([a.engine.pushOnce(), a.engine.pushOnce()]);
  assert.deepEqual(
    results.map((r) => r.status),
    ["ok", "ok"]
  );
  assert.notEqual(a.engine.status().binding.writer_id, old);
  assert.equal(server.lastSeq, 1);
});

test("parking preserves the first visible merge base through later snapshots", async (t) => {
  const { a, b, item, server } = await shared(t);
  if (!a) return;
  edit(a, item.id, "content", "A".repeat(1100000));
  await a.engine.pushOnce();
  b.transport.getBlob = async () => ({ status: "not_found" });
  await b.engine.pullOnce();
  const inbox = () =>
    JSON.parse(b.db.db.prepare("SELECT raw FROM sync_inbox WHERE item_id=?").get(item.id).raw);
  const base = inbox()._mergeBase;
  assert.equal(base.fields.body, "Base body");
  edit(a, item.id, "title", "Remote title");
  await a.engine.pushOnce();
  await b.engine.pullOnce();
  assert.deepEqual(inbox()._mergeBase, base);
  assert.equal(inbox().seq, server.lastSeq);
});

test("binding requires a live Private space and never re-resolves persisted placement", async (t) => {
  const db = database(t);
  if (!db) return;
  const server = new FakeServer();
  const options = {
    db,
    transport: server.transport(),
    binding: { library_id: LIBRARY, instance_id: server.instanceId, device_id: id("scope") },
  };
  const scope = db.getPrivateSpaceId();
  for (const unknown of [null, -1, otherSpace({ db }, "team")]) {
    db.getPrivateSpaceId = () => unknown;
    assert.throws(() => createSyncEngine(options), /private_space_unavailable/);
    assert.equal(db.db.prepare("SELECT COUNT(*) n FROM sync_binding").get().n, 0);
  }
  db.getPrivateSpaceId = () => scope;
  const engine = createSyncEngine(options);
  const n = note({ db });
  await engine.syncUntilQuiet();
  journal.withOrigin(db, "maintenance", () =>
    db.db.prepare("DELETE FROM notes WHERE id=?").run(n.localId)
  );
  db.getPrivateSpaceId = () => {
    throw new Error("unexpected lookup");
  };
  const reopened = createSyncEngine(options);
  assert.equal(reopened.status().binding.space_id, scope);
  assert.equal((await reopened.pullOnce()).status, "ok");
});

test("Private merge retargets membership and relocation enrolls incoming rows", async (t) => {
  const db = database(t);
  if (!db) return;
  db.setActiveAccountId("owner");
  const server = new FakeServer(),
    engine = createSyncEngine({
      db,
      transport: server.transport(),
      binding: {
        library_id: LIBRARY,
        instance_id: server.instanceId,
        device_id: id("maintenance"),
      },
    });
  const owned = note({ db }, "owned"),
    ownedFolder = folder({ db }, "owned-folder"),
    returned = note({ db }, "explicit departure");
  await engine.syncUntilQuiet();
  db.setActiveWorkspaceScope({ activeWorkspaceId: "home" });
  const home = db.getPrivateSpaceId(),
    incoming = note({ db }, "new-home");
  assert.notEqual(engine.status().binding.space_id, home);
  edit({ db }, returned.id, "space_id", home);
  await engine.syncUntilQuiet();
  assert.equal(server.items.get(returned.id).deleted, true);
  db.bindDefaultPrivateSpace("home");
  assert.equal(engine.status().binding.space_id, home);
  assert.equal(row({ db }, owned.id).space_id, home);
  db.setActiveWorkspaceScope({ activeWorkspaceId: "old", defaultWorkspaceId: "home" });
  const moved = note({ db }, "relocated"),
    movedFolder = folder({ db }, "relocated-folder", { name: "Moved" });
  db.relocatePrivateSpace("old");
  await engine.syncUntilQuiet();
  const newId = db.db
    .prepare("SELECT client_note_id FROM notes WHERE id=?")
    .get(returned.localId).client_note_id;
  assert.notEqual(newId, returned.id);
  assert.equal(server.items.get(newId)?.deleted, false);
  for (const item of [owned, ownedFolder, incoming, moved, movedFolder])
    assert.equal(server.items.get(item.id)?.deleted, false, item.id);
});

test("legacy cloud adoption, duplicate repair and forks preserve member IDs", async (t) => {
  const server = new FakeServer(),
    a = mac(t, server, "ids");
  if (!a) return;
  const f = folder(a),
    n = note(a);
  const db = a.db,
    scope = a.engine.status().binding.space_id;
  const snapshot = db.db.prepare("SELECT * FROM folders WHERE id=?").get(f.localId);
  const cloud = {
    id: id("cloud folder"),
    client_folder_id: id("replacement"),
    name: snapshot.name,
    created_at: NOW,
    updated_at: NOW,
  };
  assert.equal(db.forkFolderIdentity(f.localId).success, false);
  assert.equal(
    db.acknowledgeFolderCreate(f.localId, snapshot, null, cloud.client_folder_id, cloud.id).changes,
    0
  );
  assert.equal(db.upsertFolderFromCloud(cloud, scope), null);
  assert.equal(
    db.db.prepare("SELECT client_folder_id FROM folders WHERE id=?").get(f.localId)
      .client_folder_id,
    f.id
  );
  const copy = note(a, "duplicate", { body: "Keep both" });
  journal.withOrigin(db, "maintenance", () =>
    db.db
      .prepare("UPDATE notes SET cloud_id=? WHERE id IN (?,?)")
      .run(id("cloud note"), n.localId, copy.localId)
  );
  db.mergeDuplicateCloudNotes();
  db.upsertNoteFromCloud(
    {
      id: id("cloud note"),
      client_note_id: id("other note"),
      title: "Legacy",
      content: "changed",
      created_at: NOW,
      updated_at: NOW,
    },
    null,
    scope
  );
  assert.equal(row(a, n.id).id, n.localId);
  assert.equal(row(a, copy.id).id, copy.localId);
  await a.engine.syncUntilQuiet();
  assert.ok([n, copy, f].every((item) => server.items.has(item.id)));
});

test("manual repair removes future unknown inbox items and their shadows", async (t) => {
  const { a, server } = await shared(t);
  if (!a) return;
  const first = server.snapshot();
  const unknownId = id("future entity");
  server.commit({
    id: unknownId,
    entity: "future",
    deleted: false,
    fields: { name: "Lost" },
    field_revs: { name: 2 },
    lifecycle_rev: 2,
  });
  await a.engine.pullOnce();
  const shadow = a.db.db.prepare("SELECT seq FROM sync_shadow WHERE item_id=?");
  assert.equal(a.engine.status().inbox, 1);
  const pending = await a.engine.syncUntilQuiet();
  assert.equal(pending.status, "inbox_pending");
  assert.deepEqual(pending.inboxReasons, { unknown_entity: 1 });
  assert.equal(a.engine.status().lastStatus, "inbox_pending");
  assert.equal(shadow.get(unknownId).seq, 2);
  server.restore(first);
  assert.equal((await a.engine.reconcile()).status, "ok");
  assert.equal(a.engine.status().inbox, 0);
  assert.equal(shadow.get(unknownId), undefined);
});

for (const edits of [1, 3]) {
  test(`restore merges branches when the new server sequence is ${edits === 1 ? "equal" : "lower"}`, async (t) => {
    const { a, b, server, item } = await shared(t);
    if (!a) return;
    const backup = server.snapshot();
    for (let i = 1; i <= edits; i++) {
      edit(a, item.id, "content", "A body " + i);
      await a.engine.syncUntilQuiet();
    }
    server.restore(backup);
    edit(b, item.id, "title", "B title");
    edit(b, item.id, "content", "B body");
    await b.engine.syncUntilQuiet();
    edit(a, item.id, "meeting_type", "A pending");
    assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
    await b.engine.syncUntilQuiet();
    for (const mac of [a, b]) {
      const primary = row(mac, item.id);
      assert.deepEqual(
        [primary.title, primary.content, primary.meeting_type],
        ["B title", "B body", "A pending"]
      );
    }
    const variants = [...server.items.values()].filter((x) => x.id !== item.id);
    assert.equal(variants.length, 1);
    assert.equal(variants[0].fields.body, "A body " + edits);
    assert.equal(server.items.get(item.id).fields.title, "B title");
  });
}

test("item rejection holds one generation and reuses its decision after a new edit", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server, "reject");
  if (!a) return;
  const clash = note(a, "clash");
  server.commit({
    id: clash.id,
    entity: "folder",
    lifecycle_rev: 1,
    deleted: false,
    fields: { name: "F", sort_order: 0 },
    field_revs: { name: 1, sort_order: 1 },
    origin: {},
  });
  const count = () => server.calls.filter((c) => c.method === "push").length;
  for (let generation = 1; generation <= 2; generation++) {
    if (generation === 2) edit(a, clash.id, "title", "Another edit");
    assert.equal((await a.engine.syncUntilQuiet({ maxRounds: 4 })).status, "outbound_held");
    assert.equal(count(), generation);
    assert.deepEqual(a.engine.status().heldReasons, { entity_mismatch: 1 });
    assert.equal(
      a.db.db.prepare("SELECT COUNT(*) AS n FROM sync_decisions WHERE kind='rejected'").get().n,
      1
    );
  }
});

for (const stalePush of [false, true]) {
  test(`verified epoch change ${stalePush ? "during push" : "at hello"} preserves pending edits without a variant`, async (t) => {
    const { a, b, item, server } = await shared(t);
    if (!a) return;
    edit(b, item.id, "content", "B ordinary edit");
    await b.engine.syncUntilQuiet();
    edit(a, item.id, "title", "A pending");
    if (stalePush) {
      const push = a.transport.push;
      a.transport.push = (args) => {
        a.transport.push = push;
        server.epoch++;
        return push(args);
      };
    } else server.epoch++;
    const before = a.engine.status().binding;
    assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
    assert.equal(a.engine.status().binding.writer_id, before.writer_id);
    assert.equal(a.engine.status().decisions, 0);
    assert.equal(server.items.size, 1);
    assert.equal(row(a, item.id).content, "B ordinary edit");
    assert.equal(server.items.get(item.id).fields.title, "A pending");
  });
}

test("blob_missing reuploads once across restart and then holds until edit", async (t) => {
  const server = new FakeServer(),
    a = mac(t, server, "blob-reject");
  if (!a) return;
  const n = note(a, "large", { body: "x".repeat(70000) });
  const push = a.transport.push;
  a.transport.push = (args) => {
    server.blobs.clear();
    return push(args);
  };
  assert.equal((await a.engine.pushOnce()).results[0].code, "blob_missing");
  a.engine = createSyncEngine({ db: a.db, transport: a.transport });
  assert.equal((await a.engine.syncUntilQuiet()).status, "outbound_held");
  assert.deepEqual(a.engine.status().heldReasons, { blob_missing: 1 });
  assert.equal(server.calls.filter((c) => c.method === "putBlobChunks").length, 2);
  assert.equal(a.engine.status().decisions, 1);
  a.transport.push = push;
  edit(a, n.id, "title", "Retried");
  await a.engine.syncUntilQuiet();
  assert.equal(server.items.get(n.id).fields.title, "Retried");
});

for (const reason of ["blob_missing", "blob_upload_incomplete"]) {
  test(`${reason} at upload holds only affected frozen items`, async (t) => {
    const server = new FakeServer(),
      a = mac(t, server, reason);
    if (!a) return;
    const bad = note(a, "bad", { body: "x".repeat(70000) });
    const good = note(a, "good");
    const upload = a.transport.putBlobChunks;
    let attempts = 0;
    if (reason === "blob_missing") {
      server.injectFault("drop_request", "putBlobChunks");
      assert.equal((await a.engine.pushOnce()).status, "network");
      a.db.db.prepare("DELETE FROM sync_blobs").run();
    } else
      a.transport.putBlobChunks = async () => {
        attempts++;
        return { status: "ok", complete: false };
      };
    assert.equal((await a.engine.syncUntilQuiet()).status, "outbound_held");
    assert.deepEqual(a.engine.status().heldReasons, { [reason]: 1 });
    assert.equal(a.engine.status().pending, 0);
    assert.ok(server.items.has(good.id));
    assert.equal(server.items.has(bad.id), false);
    if (reason === "blob_upload_incomplete") {
      assert.equal(attempts, 1);
      a.transport.putBlobChunks = upload;
      assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
      assert.equal(a.engine.status().held, 0);
      assert.ok(server.items.has(bad.id));
    }
  });
}

test("v7 receipts recover a common base for edits acknowledged before checkpoints", async (t) => {
  const { a, b, item, server } = await shared(t);
  if (!a) return;
  const before = server.snapshot();
  edit(a, item.id, "content", "Acknowledged on old client");
  await a.engine.syncUntilQuiet();
  a.db.db.exec("DROP TABLE sync_history; DROP TABLE sync_meta");
  a.engine = createSyncEngine({ db: a.db, transport: a.transport });
  server.restore(before);
  edit(b, item.id, "title", "Restored title");
  await b.engine.syncUntilQuiet();
  assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
  assert.equal(server.items.size, 1);
  assert.equal(server.items.get(item.id).fields.title, "Restored title");
  assert.equal(server.items.get(item.id).fields.body, "Acknowledged on old client");
});

test("a rejection received after a local edit leaves the newer generation pushable", async (t) => {
  const server = new FakeServer(),
    a = mac(t, server, "generation");
  if (!a) return;
  const f = folder(a);
  const push = a.transport.push;
  a.transport.push = async (args) => {
    a.transport.push = push;
    // Make that first create invalid on the server, then fix it while in flight.
    const next = server.folderFields;
    server.folderFields = () => {
      throw new Error("folder_graph");
    };
    const result = await push(args);
    server.folderFields = next;
    a.db.db.prepare("UPDATE folders SET name='Now valid' WHERE id=?").run(f.localId);
    return result;
  };
  assert.equal((await a.engine.pushOnce()).results[0].code, "folder_graph");
  assert.equal(a.engine.status().held, 0);
  assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
  assert.equal(server.items.get(f.id).fields.name, "Now valid");
});

for (const overwrite of [false, true]) {
  test(`restore before an acknowledged push, reused sequence ${overwrite}`, async (t) => {
    const { a, b, item, server } = await shared(t);
    if (!a) return;
    const backup = server.snapshot();
    edit(a, item.id, "title", "A acknowledged title");
    assert.equal((await a.engine.pushOnce()).status, "ok");
    server.restore(backup);
    if (overwrite) {
      edit(b, item.id, "content", "New timeline");
      await b.engine.syncUntilQuiet();
    }
    await a.engine.syncUntilQuiet();
    await b.engine.syncUntilQuiet();
    for (const mac of [a, b]) {
      assert.equal(row(mac, item.id).content, overwrite ? "New timeline" : "Base body");
      assert.equal(row(mac, item.id).title, "A acknowledged title");
    }
    assert.equal(server.items.get(item.id).fields.title, "A acknowledged title");
  });
}

test("a subfolder moved to another Private survives deletion of its former parent", async (t) => {
  const server = new FakeServer(),
    a = mac(t, server, "evict-parent");
  if (!a) return;
  const parent = folder(a);
  const child = folder(a, "child", { name: "Child", parentId: parent.localId });
  await a.engine.syncUntilQuiet();
  const b = mac(t, server, "remote-folder");
  await b.engine.syncUntilQuiet();
  const team = otherSpace(a);
  journal.withOrigin(a.db, "maintenance", () =>
    a.db.db
      .prepare("UPDATE folders SET space_id=?,parent_folder_id=NULL WHERE id=?")
      .run(team, child.localId)
  );
  a.db.db.prepare("UPDATE folders SET deleted_at=? WHERE id=?").run(NOW, parent.localId);
  assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
  assert.equal(server.items.get(child.id).deleted, false);
  assert.equal(server.items.get(child.id).fields.parent_id, undefined);
  await b.engine.syncUntilQuiet();
  assert.equal(
    b.db.db.prepare("SELECT parent_folder_id FROM folders WHERE client_folder_id=?").get(child.id)
      .parent_folder_id,
    null
  );
  assert.equal(server.items.get(parent.id).deleted, true);
  assert.equal(a.engine.status().held, 0);
});

test("restore detects a reused acknowledgement after an unseen intervening write", async (t) => {
  const { a, b, item, server } = await shared(t);
  if (!a) return;
  const backup = server.snapshot();
  edit(a, item.id, "title", "Acknowledged after a gap");
  // Another Mac commits between A's hello and push. A cannot derive a
  // checkpoint for its acknowledgement from the previous change's hash.
  const push = a.transport.push;
  a.transport.push = async (args) => {
    note(b, "intervening");
    await b.engine.pushOnce();
    return push(args);
  };
  await a.engine.pushOnce();
  a.transport.push = push;
  server.restore(backup);
  const c = mac(t, server, "new-timeline");
  await c.engine.pullOnce();
  note(c, "replacement");
  await c.engine.pushOnce();
  edit(c, item.id, "content", "Different body at the acknowledged sequence");
  await c.engine.pushOnce();
  assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
  assert.equal(row(a, item.id).content, "Different body at the acknowledged sequence");
  assert.equal(server.items.get(item.id).fields.title, "Acknowledged after a gap");
});

for (const restored of [false, true]) {
  test(`a partial field acknowledgement survives a sequence gap, restored ${restored}`, async (t) => {
    const { a, b, item, server } = await shared(t);
    if (!a) return;
    edit(b, item.id, "title", "Peer title");
    await b.engine.pushOnce();
    const backup = server.snapshot();
    edit(a, item.id, "content", "Acknowledged body");
    const receipt = await a.engine.pushOnce();
    assert.equal(receipt.results[0].outcome, "applied");
    const shadow = a.db.db
      .prepare("SELECT seq,known_seq FROM sync_shadow WHERE item_id=?")
      .get(item.id);
    assert.ok(shadow.seq < shadow.known_seq);
    if (restored) server.restore(backup);
    const c = mac(t, server, "peer-after-gap");
    await c.engine.pullOnce();
    edit(c, item.id, "title", "Latest title");
    await c.engine.pushOnce();
    const oldWriter = a.engine.status().binding.writer_id;
    assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
    assert.equal(a.engine.status().binding.writer_id === oldWriter, !restored);
    assert.equal(row(a, item.id).title, "Latest title");
    assert.equal(server.items.get(item.id).fields.body, "Acknowledged body");
  });
}

async function sharedPullVariant(t) {
  const { server, a, b, item } = await shared(t);
  if (!a) return {};
  const c = mac(t, server, "clone");
  edit(a, item.id, "enhanced_content", "Summary");
  await a.engine.syncUntilQuiet();
  await b.engine.pullOnce();
  await c.engine.pullOnce();
  for (const peer of [a, c]) edit(peer, item.id, "content", "Same local body");
  edit(b, item.id, "content", "Remote body");
  await b.engine.pushOnce();
  for (const peer of [a, c]) await peer.engine.pullOnce();
  const variantId = (peer) =>
    peer.db.db.prepare("SELECT client_note_id FROM notes WHERE title LIKE 'Variant:%'").get()
      .client_note_id;
  const variant = variantId(a);
  assert.equal(variantId(c), variant);
  await a.engine.syncUntilQuiet();
  return { server, a, c, variant };
}

for (const change of ["delete", "clear", "clear with local edit"]) {
  test(`shared variant create preserves the peer's ${change}`, async (t) => {
    const { server, a, c, variant } = await sharedPullVariant(t);
    if (!a) return;
    if (change === "delete") edit(a, variant, "deleted_at", NOW);
    else edit(a, variant, "enhanced_content", null);
    await a.engine.syncUntilQuiet();
    if (change === "clear with local edit") edit(c, variant, "content", "New local edit");
    const seq = server.items.get(variant).seq;
    assert.equal((await c.engine.syncUntilQuiet()).status, "quiet");
    assert.equal(server.items.size, 2);
    const result = server.items.get(variant);
    assert.equal(result.deleted, change === "delete");
    assert.equal(result.fields.summary, undefined);
    if (change === "clear with local edit") assert.equal(result.fields.body, "New local edit");
    else assert.equal(result.seq, seq);
    assert.equal(!!row(c, variant).deleted_at, result.deleted);
  });
}

test("a newer field revision preserves a server revert and records the losing scalar", async (t) => {
  const { a, b, item, server } = await shared(t);
  if (!a) return;
  edit(b, item.id, "title", "Intermediate");
  await b.engine.pushOnce();
  edit(b, item.id, "title", "Original");
  await b.engine.pushOnce();
  edit(a, item.id, "title", "My edit");
  assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
  assert.equal(server.items.get(item.id).fields.title, "Original");
  const decision = a.db.db
    .prepare("SELECT detail FROM sync_decisions WHERE kind='scalar_conflict' AND item_id=?")
    .get(item.id);
  assert.deepEqual(JSON.parse(decision.detail), {
    field: "title",
    base: "Original",
    local: "My edit",
    remote: "Original",
  });
});

test("shared variant create merges local typing with a peer's blob-backed edit", async (t) => {
  const { server, a, c, variant } = await sharedPullVariant(t);
  if (!a) return;
  const body = "Long remote edit ".repeat(5000);
  edit(a, variant, "content", body);
  await a.engine.syncUntilQuiet();
  edit(c, variant, "title", "Local title");
  assert.equal((await c.engine.syncUntilQuiet()).status, "quiet");
  assert.equal(server.items.size, 2);
  assert.equal(row(c, variant).content, body);
  assert.equal(server.items.get(variant).fields.title, "Local title");
});

for (const field of ["title", "content"]) {
  test(`restore and peer recreation preserve an offline ${field} edit`, async (t) => {
    const server = new FakeServer();
    const a = mac(t, server, "a");
    if (!a) return;
    const b = mac(t, server, "b");
    const backup = server.snapshot();
    const n = note(a);
    await a.engine.syncUntilQuiet();
    await b.engine.syncUntilQuiet();
    server.restore(backup);
    const c = mac(t, server, "c");
    for (const key of ["x", "y", "z"]) note(c, key);
    await c.engine.syncUntilQuiet();
    edit(a, n.id, field, "Offline edit");
    assert.equal((await b.engine.syncUntilQuiet()).status, "quiet");
    assert.equal(server.items.get(n.id).seq, 4);
    assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
    assert.equal(
      server.items.get(n.id).fields[field === "content" ? "body" : field],
      "Offline edit"
    );
    assert.equal(row(a, n.id)[field], "Offline edit");
    assert.equal(server.items.size, 4);
    assert.equal(
      a.db.db.prepare("SELECT count(*) AS n FROM sync_decisions WHERE kind='scalar_conflict'").get()
        .n,
      0
    );
  });
}

test("deleting an unpushed shared variant keeps only its tombstone", async (t) => {
  const { server, a, c, variant } = await sharedPullVariant(t);
  if (!a) return;
  edit(c, variant, "deleted_at", NOW);
  assert.equal((await c.engine.syncUntilQuiet()).status, "quiet");
  await a.engine.syncUntilQuiet();
  assert.equal(server.items.get(variant).deleted, true);
  assert.equal(server.items.size, 2);
  assert.ok(row(a, variant).deleted_at);
});

test("a cancelled shared variant recovers a peer's later edit", async (t) => {
  const { server, a, c, variant } = await sharedPullVariant(t);
  if (!a) return;
  edit(c, variant, "deleted_at", NOW);
  assert.equal((await c.engine.pushOnce()).status, "quiet");
  edit(a, variant, "content", "Peer edited the variant");
  await a.engine.syncUntilQuiet();
  assert.equal((await c.engine.syncUntilQuiet()).status, "quiet");
  assert.equal(server.items.get(variant).deleted, true);
  const recovered = [...server.items.values()].filter((item) =>
    item.fields.title?.startsWith("Recovered:")
  );
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].fields.body, "Peer edited the variant");
});

for (const field of ["title", "content"]) {
  test(`offline ${field} edit survives restore and peer replay of the acknowledged value`, async (t) => {
    const { a, b, item, server } = await shared(t);
    if (!a) return;
    const backup = server.snapshot();
    edit(a, item.id, field, "Acknowledged then lost");
    await a.engine.syncUntilQuiet();
    await b.engine.syncUntilQuiet();
    server.restore(backup);
    const c = mac(t, server, "restored");
    for (const k of ["x", "y"]) note(c, k);
    await c.engine.syncUntilQuiet();
    await b.engine.syncUntilQuiet();
    const key = field === "content" ? "body" : field;
    assert.equal(server.items.get(item.id).fields[key], "Acknowledged then lost");
    edit(a, item.id, field, "Offline edit typed on top");
    assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
    assert.equal(server.items.get(item.id).fields[key], "Offline edit typed on top");
    assert.equal(server.items.size, 3);
    assert.equal(
      a.db.db.prepare("SELECT count(*) AS n FROM sync_decisions WHERE kind='scalar_conflict'").get()
        .n,
      0
    );
  });
}
test("opening an older sync schema replaces stale journal triggers", async (t) => {
  const server = new FakeServer(),
    a = mac(t, server, "schema");
  if (!a) return;
  const n = note(a);
  await a.engine.syncUntilQuiet();
  a.db.db.exec(
    "UPDATE sync_meta SET version=0; DROP TRIGGER sync_notes_update; CREATE TRIGGER sync_notes_update AFTER UPDATE ON notes WHEN 0 BEGIN SELECT 1; END"
  );
  a.db.db.close();
  const reopened = new DatabaseManager();
  t.after(() => reopened.db.close());
  edit({ db: reopened }, n.id, "title", "After schema upgrade");
  assert.equal(
    reopened.db.prepare("SELECT deleted FROM sync_dirty WHERE item_id=?").get(n.id).deleted,
    0
  );
  assert.ok(reopened.db.prepare("SELECT version FROM sync_meta").get().version > 0);
});

for (const origin of ["user", "remote", "maintenance", "legacy cloud"]) {
  test(`${origin} team departure deletes the library copy and isolates the destination`, async (t) => {
    const { a, b, item, server } = await shared(t);
    if (!a) return;
    const team = otherSpace(a, "team");
    if (origin === "legacy cloud") {
      a.db.upsertNoteFromCloud(
        {
          id: id("cloud-x"),
          client_note_id: item.id,
          title: "Team",
          content: "Team bytes",
          created_at: NOW,
          updated_at: NOW,
          space_id: "team",
        },
        null,
        team
      );
    } else journal.withOrigin(a.db, origin, () => edit(a, item.id, "space_id", team));
    assert.equal(row(a, item.id).space_id, team);
    edit(a, item.id, "content", "Team-only text");
    edit(b, item.id, "content", "Peer edit before delete");
    await b.engine.syncUntilQuiet();
    await a.engine.pullOnce();
    assert.equal(row(a, item.id).content, "Team-only text");
    assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
    await b.engine.syncUntilQuiet();
    assert.equal(server.items.get(item.id).deleted, true);
    assert.ok(row(b, item.id).deleted_at);
    assert.equal(row(a, item.id).deleted_at, null);
    assert.equal(row(a, item.id).content, "Team-only text");
    assert.ok([...server.items.values()].every((item) => item.fields.body !== "Team-only text"));
  });
}

test("Private merge enrolls arrivals and leaves the destination diary unimported", async (t) => {
  const server = new FakeServer(),
    a = mac(t, server, "merge");
  if (!a) return;
  const bound = a.engine.status().binding.space_id,
    pending = otherSpace(a);
  const db = a.db.db;
  journal.withOrigin(db, "maintenance", () => {
    const target = folder(a, "bound-work", { name: "Work" });
    note(a, "diary", { body: "Never imported", folderId: target.localId });
    const source = db
      .prepare(
        "INSERT INTO folders(name,client_folder_id,space_id,cloud_id) VALUES ('Work',?,?,'cloud-work')"
      )
      .run(id("pending-work"), pending).lastInsertRowid;
    db.prepare(
      "INSERT INTO notes(title,content,client_note_id,space_id,folder_id) VALUES ('Arriving','arrival',?,?,?)"
    ).run(id("arrival"), pending, source);
  });
  a.db._mergePrivateSpace(pending, bound, null, { foldNamesakes: true });
  assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
  assert.equal(server.items.has(id("diary")), false);
  const arrived = server.items.get(id("arrival"));
  assert.equal(server.items.get(arrived.fields.folder_id).fields.name, "Work");
});

test("explicit import resolves a legacy identity collision inside the bound Private", async (t) => {
  const server = new FakeServer(),
    a = mac(t, server, "author");
  if (!a) return;
  const n = note(a, "legacy copy");
  await a.engine.syncUntilQuiet();
  const b = mac(t, server, "reader");
  journal.withOrigin(b.db, "remote", () => note(b, "legacy copy"));
  const blocked = await b.engine.syncUntilQuiet();
  assert.equal(blocked.status, "inbox_pending");
  assert.deepEqual(blocked.inboxReasons, { local_identity_collision: 1 });
  b.engine.importLocal({ notes: [n.id] });
  assert.equal((await b.engine.syncUntilQuiet()).status, "quiet");
  edit(a, n.id, "title", "Later");
  await a.engine.syncUntilQuiet();
  await b.engine.syncUntilQuiet();
  assert.equal(row(b, n.id).title, "Later");
});

test("explicit import after a legacy return creates a fresh library item", async (t) => {
  const { a, item, server } = await shared(t);
  if (!a) return;
  const bound = a.engine.status().binding.space_id;
  const team = otherSpace(a, "team");
  const cloud = {
    id: id("legacy-return"),
    client_note_id: item.id,
    title: "From cloud",
    content: "Returned body",
    created_at: NOW,
    updated_at: NOW,
  };
  a.db.upsertNoteFromCloud({ ...cloud, space_id: "team" }, null, team);
  a.db.upsertNoteFromCloud(cloud, null, bound);
  assert.equal(row(a, item.id).space_id, bound);
  assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
  assert.equal(server.items.get(item.id).deleted, true);
  a.engine.importLocal({ notes: [item.id] });
  assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
  const fresh = id("reentry:" + item.id);
  assert.equal(server.items.get(fresh).fields.body, "Returned body");
  assert.equal(row(a, fresh).id, item.localId);
  assert.equal(server.items.get(item.id).deleted, true);
});

test("undo of an unpublished soft delete survives the next peer edit", async (t) => {
  const server = new FakeServer(),
    a = mac(t, server, "restore cancelled");
  if (!a) return;
  const n = note(a, "cloud-backed");
  edit(a, n.id, "cloud_id", "legacy");
  a.db.deleteNote(n.localId);
  assert.ok(row(a, n.id).deleted_at);
  await a.engine.syncUntilQuiet();
  assert.equal(server.items.has(n.id), false);
  edit(a, n.id, "deleted_at", null);
  await a.engine.syncUntilQuiet();
  const b = mac(t, server, "peer");
  await b.engine.syncUntilQuiet();
  edit(b, n.id, "content", "Peer edit after restore");
  await b.engine.syncUntilQuiet();
  assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
  assert.equal(server.items.get(n.id).deleted, false);
  assert.equal(row(a, n.id).content, "Peer edit after restore");
});

test("a Private reclassified as a teamspace detaches its notes and folders", async (t) => {
  const { a, item, server } = await shared(t);
  if (!a) return;
  const f = folder(a);
  await a.engine.syncUntilQuiet();
  journal.withOrigin(a.db, "remote", () =>
    a.db.db
      .prepare("UPDATE spaces SET kind='team' WHERE id=?")
      .run(a.engine.status().binding.space_id)
  );
  edit(a, item.id, "content", "Team-only edit");
  assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
  assert.equal(row(a, item.id).content, "Team-only edit");
  assert.equal(server.items.get(item.id).deleted, true);
  assert.equal(server.items.get(f.id).deleted, true);
});

async function assertSuspended(engine, server) {
  const calls = server.calls.length;
  const status = engine.status();
  assert.equal(status.state, "suspended");
  assert.equal(status.lastStatus, "suspended");
  assert.equal(status.reason, "account_change");
  for (const method of ["pushOnce", "pullOnce", "reconcile", "syncUntilQuiet"])
    assert.deepEqual(await engine[method](), { status: "suspended", reason: "account_change" });
  assert.throws(() => engine.importLocal({}), /active_binding_required/);
  assert.equal(server.calls.length, calls);
}

for (const shape of ["empty", "tombstoned", "peer", "parent with subfolder"]) {
  test(`sign-in with a ${shape} folder suspends and preserves both Macs`, async (t) => {
    const { a, b, item, server } = await shared(t);
    if (!a) return;
    const source = shape === "peer" ? b : a;
    const f = folder(source, "extra");
    let nested;
    if (shape === "parent with subfolder") {
      const child = folder(a, "child", { name: "Child", parentId: f.localId });
      nested = note(a, "filed in child", { folderId: child.localId });
    }
    await source.engine.syncUntilQuiet();
    if (shape === "tombstoned") {
      assert.ok(source.db.deleteFolder(f.localId).success);
      await source.engine.syncUntilQuiet();
    }
    await a.engine.syncUntilQuiet();
    await b.engine.syncUntilQuiet();
    const head = structuredClone([...server.items]);
    a.db.setActiveAccountId("owner");
    assert.equal(a.db.claimSignedOutPrivateNotes().notes, nested ? 2 : 1);
    if (nested) {
      assert.equal(row(a, nested.id).content, "Base body");
      assert.equal(row(b, nested.id).deleted_at, null);
    }
    edit(a, item.id, "title", "Local after sign-in");
    await assertSuspended(a.engine, server);
    assert.deepEqual([...server.items], head);
    assert.equal(row(a, item.id).title, "Local after sign-in");
    assert.equal(row(b, item.id).deleted_at, null);
    assert.equal(server.items.get(f.id).deleted, shape === "tombstoned");
  });
}

for (const path of [
  "sole account",
  "proven",
  "placement",
  "ownership",
  "device",
  "device into folder",
]) {
  test(`account maintenance suspends inside the transaction via ${path}`, async (t) => {
    const { a, b, item, server } = await shared(t);
    if (!a) return;
    const db = a.db.db;
    const from = a.engine.status().binding.space_id;
    if (path !== "sole account")
      db.prepare("INSERT INTO device_accounts(account_id) VALUES ('other')").run();
    a.db.setActiveAccountId("owner");
    const target = a.db.getDefaultPrivateSpaceId();
    // Isolate each maintenance entry point from suspension at sign-in.
    a.engine.resume(from);
    const head = structuredClone([...server.items]);
    if (path === "sole account") a.db._claimStandInNotes(from, target, "owner", new Map());
    if (path === "proven") {
      edit(a, item.id, "owner_user_id", "owner");
      assert.equal(a.db._claimProvenStandInNotes(from, target, "owner"), 1);
    }
    if (path === "placement") a.db._placeStandInNote(item.localId, target, "owner");
    if (path === "ownership") {
      edit(a, item.id, "cloud_id", "old-cloud");
      assert.ok(a.db.resolveStandInOwnership(item.localId, "old-cloud", true).claimed);
    }
    if (path.startsWith("device")) {
      const targetFolderId = path === "device into folder" ? folder(a, "target").localId : null;
      assert.equal(
        a.db.moveDeviceNotesToPrivate({ noteIds: [item.localId], targetFolderId }).moved.length,
        1
      );
    }
    await assertSuspended(a.engine, server);
    assert.deepEqual([...server.items], head);
    assert.equal(row(a, item.id).space_id, target);
    assert.equal(row(a, item.id).content, "Base body");
    assert.equal(row(b, item.id).deleted_at, null);
  });
}

for (const entity of ["note", "folder"]) {
  for (const origin of ["user", "maintenance", "remote"]) {
    test(`${origin} move of a member ${entity} to another account suspends atomically`, async (t) => {
      const server = new FakeServer(),
        a = mac(t, server, "a");
      if (!a) return;
      const item = entity === "note" ? note(a) : folder(a);
      await a.engine.syncUntilQuiet();
      const target = otherSpace(a, "private", "other");
      const db = a.db.db;
      const move = () =>
        journal.withOrigin(db, origin, () =>
          db.prepare(`UPDATE ${entity}s SET space_id=? WHERE id=?`).run(target, item.localId)
        );
      assert.throws(
        db.transaction(() => {
          move();
          assert.equal(a.engine.status().state, "suspended");
          throw new Error("rollback");
        }),
        /rollback/
      );
      assert.equal(a.engine.status().state, "active");
      move();
      await assertSuspended(a.engine, server);
      assert.equal(server.items.get(item.id).deleted, false);
      assert.equal(
        db.prepare(`SELECT space_id FROM ${entity}s WHERE id=?`).get(item.localId).space_id,
        target
      );
    });
  }
}

test("rescoping the bound space suspends even without members", async (t) => {
  const server = new FakeServer(),
    a = mac(t, server, "empty");
  if (!a) return;
  a.db.db
    .prepare("UPDATE spaces SET account_id='different' WHERE id=?")
    .run(a.engine.status().binding.space_id);
  await assertSuspended(a.engine, server);
});

for (const fault of ["drop_request", "lose_reply"]) {
  test(`resume imports the chosen space by identity after ${fault}`, async (t) => {
    const { a, b, item, server } = await shared(t);
    if (!a) return;
    const db = a.db.db;
    const stays = note(a, "left-behind");
    await a.engine.syncUntilQuiet();
    edit(a, item.id, "title", "Pending title");
    edit(a, stays.id, "title", "Left title");
    server.injectFault(fault);
    assert.equal((await a.engine.pushOnce()).status, "network");
    const snapshot = () =>
      ["sync_ops", "sync_dirty"].map((table) =>
        db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()
      );
    const pending = snapshot();
    a.db.setActiveAccountId("owner");
    const target = a.db.getDefaultPrivateSpaceId();
    a.db._placeStandInNote(item.localId, target, "owner");
    const newNote = note(a, "chosen-space-note");
    edit(a, item.id, "title", "Typed while suspended");
    edit(a, stays.id, "title", "Private bytes");
    edit(b, item.id, "content", "Peer body");
    await b.engine.syncUntilQuiet();
    const reopened = createSyncEngine({ db: a.db, transport: a.transport });
    await assertSuspended(reopened, server);
    const [ops, dirty] = snapshot();
    assert.deepEqual(ops, pending[0]);
    assert.ok(
      dirty.find((r) => r.item_id === stays.id).generation >
        pending[1].find((r) => r.item_id === stays.id).generation
    );
    assert.throws(() => reopened.resume(otherSpace(a, "team")), /private_space_unavailable/);
    await assertSuspended(reopened, server);
    reopened.resume(target);
    assert.equal((await reopened.syncUntilQuiet()).status, "quiet");
    assert.equal((await b.engine.syncUntilQuiet()).status, "quiet");
    assert.equal(row(a, item.id).id, item.localId);
    assert.equal(row(a, item.id).content, "Peer body");
    if (fault === "lose_reply") {
      // The old mixed batch committed. The peer's body and committed scalar win,
      // and ordinary scalar conflict handling retains the later typed value.
      assert.equal(row(b, item.id).title, "Pending title");
      assert.equal(
        db
          .prepare(
            `SELECT json_extract(detail,'$.local') AS local FROM sync_decisions
        WHERE item_id=? AND kind='scalar_conflict'`
          )
          .get(item.id).local,
        "Typed while suspended"
      );
    } else assert.equal(row(b, item.id).title, "Typed while suspended");
    assert.equal(row(b, newNote.id).deleted_at, null);
    assert.equal(row(a, stays.id).title, "Private bytes");
    assert.equal(server.items.get(stays.id).deleted, false);
    assert.notEqual(row(b, stays.id).title, "Private bytes");
    assert.ok(!db.prepare("SELECT 1 FROM sync_membership WHERE item_id=?").get(stays.id));
  });
}

test("v2 claim_split upgrades to durable suspension with the journal intact", async (t) => {
  const server = new FakeServer(),
    a = mac(t, server, "upgrade");
  if (!a) return;
  const item = note(a);
  server.injectFault("drop_request");
  await a.engine.pushOnce();
  const db = a.db.db;
  db.exec(
    "ALTER TABLE sync_binding ADD COLUMN claim_split INTEGER NOT NULL DEFAULT 0; UPDATE sync_binding SET claim_split=1; ALTER TABLE sync_binding DROP COLUMN reason; UPDATE sync_meta SET version=2"
  );
  const engine = createSyncEngine({ db: a.db, transport: a.transport });
  await assertSuspended(engine, server);
  assert.equal(db.prepare("SELECT version FROM sync_meta").get().version, 12);
  assert.equal(engine.status().dirty, 1);
  assert.equal(engine.status().pending, 1);
  assert.equal(row(a, item.id).content, "Base body");
  db.close();
  const reopened = new DatabaseManager();
  t.after(() => reopened.db.close());
  const restored = createSyncEngine({ db: reopened, transport: a.transport });
  await assertSuspended(restored, server);
  assert.equal(restored.status().pending, 1);
  assert.equal(restored.status().dirty, 1);
});

test("suspension fences a pull already in flight across reopen and resume", async (t) => {
  const { a, b, item, server } = await shared(t);
  if (!a) return;
  edit(b, item.id, "content", "Delivered after switch");
  await b.engine.pushOnce();
  const pull = a.transport.pull;
  a.transport.pull = async (...args) => {
    const page = await pull(...args);
    a.db.setActiveAccountId("owner");
    return page;
  };
  assert.deepEqual(await a.engine.pullOnce(), { status: "suspended", reason: "account_change" });
  assert.equal(row(a, item.id).content, "Base body");
  a.transport.pull = pull;
  const engine = createSyncEngine({ db: a.db, transport: a.transport });
  await assertSuspended(engine, server);
  engine.resume(engine.status().binding.space_id);
  assert.equal((await engine.syncUntilQuiet()).status, "quiet");
  assert.equal(row(a, item.id).content, "Delivered after switch");
});

test("resume sends a frozen hard delete and leaves a maintenance tombstone local", async (t) => {
  const { a, b, item, server } = await shared(t);
  if (!a) return;
  const soft = note(a, "hidden");
  await a.engine.syncUntilQuiet();
  a.db.db.prepare("DELETE FROM notes WHERE id=?").run(item.localId);
  server.injectFault("drop_request");
  await a.engine.pushOnce();
  a.db.setActiveAccountId("owner");
  journal.withOrigin(a.db, "maintenance", () => edit(a, soft.id, "deleted_at", NOW));
  await assertSuspended(a.engine, server);
  a.engine.resume(a.engine.status().binding.space_id);
  assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
  await b.engine.syncUntilQuiet();
  assert.equal(server.items.get(item.id).deleted, true);
  assert.ok(row(b, item.id).deleted_at);
  assert.equal(server.items.get(soft.id).deleted, false);
  assert.equal(row(b, soft.id).deleted_at, null);
  assert.ok(!a.db.db.prepare("SELECT 1 FROM sync_membership WHERE item_id=?").get(soft.id));
  assert.equal(row(a, soft.id).deleted_at, NOW);
});

test("peer children of a detached folder preserve their link until explicit re-import", async (t) => {
  const server = new FakeServer(),
    a = mac(t, server, "a");
  if (!a) return;
  const b = mac(t, server, "b"),
    parent = folder(a, "parent", { name: "Parent" });
  await a.engine.syncUntilQuiet();
  await b.engine.syncUntilQuiet();
  const original = a.engine.status().binding.space_id,
    foreign = otherSpace(a, "private", "owner");
  a.db.db.prepare("UPDATE folders SET space_id=? WHERE id=?").run(foreign, parent.localId);
  a.engine.resume(original);
  const peerParent = b.db.db
    .prepare("SELECT id FROM folders WHERE client_folder_id=?")
    .get(parent.id);
  const child = folder(b, "child", { name: "Child", parentId: peerParent.id });
  const peerNote = note(b, "child note", { folderId: peerParent.id });
  await b.engine.syncUntilQuiet();
  assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
  assert.equal(row(a, peerNote.id).folder_id, null);
  assert.equal(
    a.db.db.prepare("SELECT parent_folder_id FROM folders WHERE client_folder_id=?").get(child.id)
      .parent_folder_id,
    null
  );
  assert.equal(
    a.db.db
      .prepare("SELECT count(*) AS n FROM sync_deferred_links WHERE parent_id=?")
      .get(parent.id).n,
    2
  );
  // The editor returns the parent without implicitly enrolling it.
  journal.withOrigin(a.db, "remote", () =>
    a.db.db.prepare("UPDATE folders SET space_id=? WHERE id=?").run(original, parent.localId)
  );
  a.engine.importLocal({ folders: [parent.localId] });
  assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
  assert.equal(row(a, peerNote.id).folder_id, parent.localId);
  assert.equal(
    a.db.db.prepare("SELECT parent_folder_id FROM folders WHERE client_folder_id=?").get(child.id)
      .parent_folder_id,
    parent.localId
  );
  assert.equal(server.items.get(parent.id).deleted, false);
});

test("empty launch claims and ownership checks preserve the active generation and next push", async (t) => {
  const server = new FakeServer(),
    a = mac(t, server, "a");
  if (!a) return;
  a.db.setActiveAccountId("owner");
  a.engine.resume(a.db.getPrivateSpaceId());
  const n = note(a);
  await a.engine.syncUntilQuiet();
  const generation = a.engine.status().binding.generation;
  a.db.setActiveAccountId("owner");
  a.db.claimSignedOutLocalRows();
  a.db.claimLegacyRowsOfOnlyAccount();
  assert.deepEqual(a.db.claimSignedOutPrivateNotes(), { notes: 0, folders: 0 });
  assert.equal(a.db.resolveStandInOwnership(999999, "missing", false).claimed, false);
  assert.equal(a.engine.status().binding.generation, generation);
  edit(a, n.id, "title", "After token rotation");
  assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
  assert.equal(server.items.get(n.id).fields.title, "After token rotation");
});

test("a negative ownership lookup for a real candidate leaves its binding active", async (t) => {
  const { a, item } = await shared(t);
  if (!a) return;
  const space = a.engine.status().binding.space_id;
  a.db.db.prepare("INSERT INTO device_accounts(account_id) VALUES ('other')").run();
  a.db.setActiveAccountId("owner");
  await a.engine.resume(space);
  edit(a, item.id, "cloud_id", "legacy-cloud");
  const generation = a.engine.status().binding.generation;
  assert.equal(a.db.resolveStandInOwnership(item.localId, "legacy-cloud", false).claimed, false);
  assert.ok(
    a.db.db
      .prepare("SELECT 1 FROM stand_in_ownership_checks WHERE note_id=? AND account_id='owner'")
      .get(item.localId)
  );
  assert.equal(a.engine.status().binding.generation, generation);
});

test("resume imports live legacy rows without a client ID only from the selected Private", async (t) => {
  const server = new FakeServer(),
    a = mac(t, server, "legacy");
  if (!a) return;
  a.db.setActiveAccountId("owner");
  const target = a.db.getPrivateSpaceId(),
    other = otherSpace(a, "private", "owner");
  const insert = a.db.db.prepare(
    "INSERT INTO notes(title,content,space_id) VALUES ('Legacy','draft',?)"
  );
  const picked = insert.run(target).lastInsertRowid,
    privateId = insert.run(other).lastInsertRowid;
  a.engine.resume(target);
  assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
  const read = a.db.db.prepare("SELECT client_note_id FROM notes WHERE id=?");
  assert.equal(server.items.get(read.get(picked).client_note_id).fields.body, "draft");
  assert.equal(read.get(privateId).client_note_id, null);
});

for (const when of ["before suspension", "during suspension"]) {
  test(`hard delete ${when} reaches the peer after resume`, async (t) => {
    const { a, b, item, server } = await shared(t);
    if (!a) return;
    if (when === "during suspension") {
      a.db.setActiveAccountId("owner");
      a.db.setActiveAccountId(null); // The editor can see its signed-out row again.
      assert.equal(a.engine.status().state, "suspended");
    }
    assert.ok(a.db.deleteNote(item.localId).success);
    assert.equal(row(a, item.id), undefined);
    if (when === "before suspension") a.db.setActiveAccountId("owner");
    await assertSuspended(a.engine, server);
    const target = a.engine.status().binding.space_id;
    await a.engine.resume(target);
    assert.throws(() => a.engine.resume(target), /suspended_binding_required/);
    await a.engine.syncUntilQuiet();
    await b.engine.syncUntilQuiet();
    assert.equal(server.items.get(item.id).deleted, true);
    assert.ok(row(b, item.id).deleted_at);
  });
}

for (const timing of ["before push", "after push"]) {
  test(`suspended trash and restore ${timing} keeps the editor note syncing`, async (t) => {
    const { a, b, item, server } = await shared(t);
    if (!a) return;
    a.db.setActiveAccountId("owner");
    edit(a, item.id, "deleted_at", NOW);
    const restore = () => edit(a, item.id, "deleted_at", null);
    if (timing === "before push") restore();
    await assertSuspended(a.engine, server);
    await a.engine.resume(a.engine.status().binding.space_id);
    await a.engine.syncUntilQuiet();
    if (timing === "after push") {
      assert.equal(server.items.get(item.id).deleted, true);
      restore();
    }
    const id = a.db.db
      .prepare("SELECT client_note_id FROM notes WHERE id=?")
      .get(item.localId).client_note_id;
    assert.equal(id === item.id, timing === "before push");
    edit(a, id, "title", "Restored title");
    await a.engine.syncUntilQuiet();
    await b.engine.syncUntilQuiet();
    assert.equal(row(b, id).title, "Restored title");
    edit(b, id, "content", "Peer edit");
    await b.engine.syncUntilQuiet();
    await a.engine.syncUntilQuiet();
    assert.equal(row(a, id).content, "Peer edit");
  });
}

for (const fault of ["drop_request", "lose_reply"]) {
  test(`restoring during suspension preserves the editor row across a frozen delete (${fault})`, async (t) => {
    const { a, b, item, server } = await shared(t);
    if (!a) return;
    edit(a, item.id, "deleted_at", NOW);
    server.injectFault(fault);
    assert.equal((await a.engine.pushOnce()).status, "network");
    a.db.setActiveAccountId("owner");
    edit(a, item.id, "deleted_at", null);
    await a.engine.resume(a.engine.status().binding.space_id);
    await a.engine.syncUntilQuiet();
    await b.engine.syncUntilQuiet();
    const restored = a.db.db.prepare("SELECT * FROM notes WHERE id=?").get(item.localId);
    assert.equal(restored.deleted_at, null);
    assert.notEqual(restored.client_note_id, item.id);
    assert.equal(row(b, restored.client_note_id).content, "Base body");
    assert.equal(server.items.get(item.id).deleted, true);
  });
}

test("suspended user teamspace departure deletes only the library copy", async (t) => {
  const { a, b, item, server } = await shared(t);
  if (!a) return;
  const team = otherSpace(a, "team");
  a.db.setActiveAccountId("owner");
  edit(a, item.id, "space_id", team);
  edit(a, item.id, "content", "Team-only content");
  await assertSuspended(a.engine, server);
  await a.engine.resume(a.engine.status().binding.space_id);
  await a.engine.syncUntilQuiet();
  await b.engine.syncUntilQuiet();
  assert.equal(server.items.get(item.id).deleted, true);
  assert.ok(row(b, item.id).deleted_at);
  assert.equal(row(a, item.id).space_id, team);
  assert.equal(row(a, item.id).content, "Team-only content");
});

test("suspended edits merge with peer edits across a different same-account Private", async (t) => {
  const { a, b, item } = await shared(t);
  if (!a) return;
  const target = otherSpace(a);
  a.db.setActiveAccountId("owner");
  edit(a, item.id, "title", "Suspended title");
  edit(b, item.id, "content", "Concurrent body");
  await b.engine.syncUntilQuiet();
  await a.engine.resume(target);
  await a.engine.syncUntilQuiet();
  await b.engine.syncUntilQuiet();
  assert.equal(row(b, item.id).title, "Suspended title");
  assert.equal(row(a, item.id).content, "Concurrent body");
});

for (const mode of ["retained", "mixed original space", "mixed new account"]) {
  test(`suspension fences an in-flight push and resumes eligible members (${mode})`, async (t) => {
    const { a, b, item, server } = await shared(t);
    if (!a) return;
    const keep = note(a, "second");
    await a.engine.syncUntilQuiet();
    const gate = barrierTransport(server.transport());
    a.transport.push = gate.transport.push;
    edit(a, item.id, "title", "Sent");
    edit(a, keep.id, "title", "Sent too");
    const fresh = note(a, "in-flight create", { title: "Fresh" });
    const pushing = a.engine.pushOnce();
    await gate.started;
    const original = a.engine.status().binding.space_id;
    a.db.setActiveAccountId("owner");
    const target = a.db.getDefaultPrivateSpaceId();
    if (mode !== "retained") a.db._placeStandInNote(item.localId, target, "owner");
    edit(a, keep.id, "title", "Typed during suspension");
    gate.release();
    assert.deepEqual(await pushing, { status: "suspended", reason: "account_change" });
    assert.equal(a.engine.status().pending, 1);
    await a.engine.resume(mode === "mixed new account" ? target : original);
    assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
    await b.engine.syncUntilQuiet();
    if (mode === "mixed new account") {
      assert.equal(row(b, keep.id).title, "Sent too");
      assert.equal(row(a, keep.id).title, "Typed during suspension");
      assert.equal(
        a.db.db.prepare("SELECT 1 FROM sync_membership WHERE item_id=?").get(keep.id),
        undefined
      );
    } else if (mode === "mixed original space") {
      assert.equal(row(b, keep.id).title, "Sent too");
      assert.equal(
        a.db.db
          .prepare(
            "SELECT json_extract(detail,'$.local') AS local FROM sync_decisions WHERE item_id=? AND kind='scalar_conflict'"
          )
          .get(keep.id).local,
        "Typed during suspension"
      );
    } else assert.equal(row(b, keep.id).title, "Typed during suspension");
    assert.equal(row(b, item.id).title, "Sent");
    assert.equal(row(b, fresh.id).title, "Fresh");
    assert.equal([...server.items.values()].filter((r) => r.fields.title === "Fresh").length, 1);
  });
}

test("library folder links survive a different local Private and resolve after the parent moves", async (t) => {
  const { a, b, item, server } = await shared(t);
  if (!a) return;
  const parent = folder(a, "wire parent"),
    child = folder(a, "wire child", { name: "Child" });
  await a.engine.syncUntilQuiet();
  await b.engine.syncUntilQuiet();
  const space = otherSpace(a);
  journal.withOrigin(a.db, "maintenance", () => {
    edit(a, item.id, "space_id", space);
    a.db.db.prepare("UPDATE folders SET space_id=? WHERE id=?").run(space, child.localId);
  });
  const peerParent = b.db.db
    .prepare("SELECT id FROM folders WHERE client_folder_id=?")
    .get(parent.id);
  edit(b, item.id, "folder_id", peerParent.id);
  b.db.db
    .prepare("UPDATE folders SET parent_folder_id=? WHERE client_folder_id=?")
    .run(peerParent.id, child.id);
  await b.engine.syncUntilQuiet();
  await a.engine.syncUntilQuiet();
  const localChild = () =>
    a.db.db.prepare("SELECT parent_folder_id FROM folders WHERE id=?").get(child.localId);
  assert.equal(row(a, item.id).folder_id, null);
  assert.equal(localChild().parent_folder_id, null);
  assert.equal(
    a.db.db
      .prepare("SELECT count(*) AS n FROM sync_deferred_links WHERE parent_id=?")
      .get(parent.id).n,
    2
  );
  edit(a, item.id, "title", "Edited at local root");
  await a.engine.syncUntilQuiet();
  assert.equal(server.items.get(item.id).fields.folder_id, parent.id);
  journal.withOrigin(a.db, "maintenance", () =>
    a.db.db.prepare("UPDATE folders SET space_id=? WHERE id=?").run(space, parent.localId)
  );
  await a.engine.syncUntilQuiet();
  assert.equal(row(a, item.id).folder_id, parent.localId);
  assert.equal(localChild().parent_folder_id, parent.localId);
});

for (const kind of ["legacy trash", "hard delete"]) {
  for (const batch of ["unfrozen", "retained", "rebased"]) {
    test(`${kind} survives resume with batch state ${batch} in another account's Private`, async (t) => {
      const { a, b, item, server } = await shared(t);
      if (!a) return;
      const db = a.db.db;
      if (kind === "legacy trash") edit(a, item.id, "cloud_id", "legacy-cloud");
      assert.ok(a.db.deleteNote(item.localId).success);
      if (kind === "legacy trash") assert.ok(row(a, item.id).deleted_at);
      else assert.equal(row(a, item.id), undefined);
      if (batch === "rebased") note(a, "foreign unpublished draft");
      const writer = a.engine.status().binding.writer_id;
      if (batch !== "unfrozen") {
        server.injectFault("drop_request");
        assert.equal((await a.engine.pushOnce()).status, "network");
      }
      a.db.setActiveAccountId("owner");
      await a.engine.resume(a.db.getDefaultPrivateSpaceId());
      assert.equal(a.engine.status().binding.writer_id !== writer, batch === "rebased");
      assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
      await b.engine.syncUntilQuiet();
      assert.equal(server.items.get(item.id).deleted, true);
      assert.ok(row(b, item.id).deleted_at);
      assert.ok(!server.items.has(id("foreign unpublished draft")));
      assert.equal(db.prepare("SELECT count(*) AS n FROM sync_dirty").get().n, 0);
    });
  }
}

test("rebasing a mixed batch rebuilds a delete held only in frozen bytes", async (t) => {
  const { a, b, item, server } = await shared(t);
  if (!a) return;
  edit(a, item.id, "deleted_at", NOW);
  note(a, "unclaimed draft");
  server.injectFault("drop_request");
  assert.equal((await a.engine.pushOnce()).status, "network");
  a.db.db.prepare("DELETE FROM sync_dirty WHERE item_id=?").run(item.id);
  a.db.setActiveAccountId("owner");
  await a.engine.resume(a.db.getDefaultPrivateSpaceId());
  assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
  await b.engine.syncUntilQuiet();
  assert.equal(server.items.get(item.id).deleted, true);
  assert.ok(row(b, item.id).deleted_at);
  assert.ok(!server.items.has(id("unclaimed draft")));
});

for (const child of ["note", "subfolder"]) {
  for (const fault of ["drop_request", "lose_reply"]) {
    test(`restored folder keeps its ${child} and original name after ${fault}`, async (t) => {
      const server = new FakeServer();
      const a = mac(t, server, "a");
      if (!a) return;
      const b = mac(t, server, "b");
      const f = folder(a);
      const isNote = child === "note";
      const member = isNote
        ? note(a, "child", { folderId: f.localId })
        : folder(a, "child", { name: "Child", parentId: f.localId });
      await a.engine.syncUntilQuiet();
      await b.engine.syncUntilQuiet();
      // Exercise both the clean child and an edit in the parent's frozen request.
      if (isNote && fault === "lose_reply") edit(a, member.id, "title", "Edited");
      const trash = a.db.db.prepare("UPDATE folders SET deleted_at=? WHERE id=?");
      trash.run(NOW, f.localId);
      server.injectFault(fault);
      assert.equal((await a.engine.pushOnce()).status, "network");
      if (isNote && fault === "lose_reply") {
        await b.engine.syncUntilQuiet();
        assert.equal(row(b, member.id).folder_id, null);
      }
      trash.run(null, f.localId);
      const fresh = a.db.db
        .prepare("SELECT client_folder_id FROM folders WHERE id=?")
        .get(f.localId).client_folder_id;
      assert.notEqual(fresh, f.id);
      assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
      assert.equal(a.engine.status().held, 0);
      assert.equal(a.engine.status().dirty, 0);
      assert.equal((await b.engine.syncUntilQuiet()).status, "quiet");
      assert.equal(server.items.get(f.id).deleted, true);
      assert.equal(server.items.get(fresh).fields.name, "Synced folder");
      assert.equal(server.items.get(member.id).fields[isNote ? "folder_id" : "parent_id"], fresh);
      for (const device of [a, b]) {
        const parent = device.db.db
          .prepare("SELECT id,name FROM folders WHERE client_folder_id=? AND deleted_at IS NULL")
          .get(fresh);
        assert.equal(parent.name, "Synced folder");
        const placed = isNote
          ? row(device, member.id).folder_id
          : device.db.db
              .prepare(
                "SELECT parent_folder_id FROM folders WHERE client_folder_id=? AND deleted_at IS NULL"
              )
              .get(member.id).parent_folder_id;
        assert.equal(placed, parent.id);
      }
    });
  }
}

test("restoring an acknowledged folder delete leaves already released notes at root", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server, "a");
  if (!a) return;
  const b = mac(t, server, "b");
  const parent = folder(a);
  const child = note(a, "child", { folderId: parent.localId });
  await a.engine.syncUntilQuiet();
  await b.engine.syncUntilQuiet();
  const trash = a.db.db.prepare("UPDATE folders SET deleted_at=? WHERE id=?");
  trash.run(NOW, parent.localId);
  await a.engine.syncUntilQuiet();
  assert.equal(row(a, child.id).folder_id, null);
  trash.run(null, parent.localId);
  await a.engine.syncUntilQuiet();
  await b.engine.syncUntilQuiet();
  assert.equal(row(b, child.id).folder_id, null);
  assert.deepEqual(
    [...server.items.values()]
      .filter((i) => i.entity === "folder" && !i.deleted)
      .map((i) => i.fields.name),
    ["Synced folder"]
  );
});

for (const field of ["account_id", "folder_id"]) {
  test(`account operation changing only ${field} suspends a member in place`, async (t) => {
    const { a, item, server } = await shared(t);
    if (!a) return;
    const value = field === "folder_id" ? folder(a).localId : "owner";
    const before = row(a, item.id);
    journal.withAccountChange(a.db.db, () => {
      edit(a, item.id, field, value);
      assert.equal(a.engine.status().state, "suspended");
    });
    assert.deepEqual(row(a, item.id), { ...before, [field]: value });
    await assertSuspended(a.engine, server);
  });
}

test("claim of a note in a trashed cloud folder suspends on its account_id change alone", async (t) => {
  const { a, item, server } = await shared(t);
  if (!a) return;
  const standIn = a.engine.status().binding.space_id;
  const held = journal.withOrigin(a.db, "remote", () => {
    const f = folder(a, "held", { name: "Pending cloud delete" });
    a.db.db
      .prepare("UPDATE folders SET cloud_id='legacy-cloud',deleted_at=? WHERE id=?")
      .run(NOW, f.localId);
    return f.localId;
  });
  edit(a, item.id, "folder_id", held);
  a.db.setActiveAccountId("owner");
  await a.engine.resume(standIn);
  const before = row(a, item.id);
  const result = a.db._claimStandInNotes(
    standIn,
    a.db.getDefaultPrivateSpaceId(),
    "owner",
    new Map()
  );
  assert.deepEqual(result, { notes: 1, folders: 0 });
  assert.deepEqual(row(a, item.id), { ...before, account_id: "owner" });
  await assertSuspended(a.engine, server);
});

for (const version of [1, 2, 3]) {
  test(`opening a populated v${version} sync schema upgrades to v8 and replays its frozen batch`, async (t) => {
    const server = new FakeServer();
    const a = mac(t, server, "migration");
    if (!a) return;
    a.db.setActiveAccountId("owner");
    await a.engine.resume(a.db.getPrivateSpaceId());
    const item = note(a);
    await a.engine.syncUntilQuiet();
    edit(a, item.id, "title", "Frozen edit");
    server.injectFault("drop_request");
    assert.equal((await a.engine.pushOnce()).status, "network");
    edit(a, item.id, "content", "Newer unsent body");
    const db = a.db.db;
    // A crash may leave the immutable request on either side of first send.
    // v2 exercises an ambiguous delivery, v1 and v3 a still-frozen request.
    if (version !== 2)
      assert.equal(
        db.prepare("UPDATE sync_ops SET state='frozen' WHERE state='sent'").run().changes,
        1
      );
    const objects = (connection, type) =>
      connection
        .prepare(
          "SELECT name,sql FROM sqlite_master WHERE type=? AND name GLOB 'sync_*' ORDER BY name"
        )
        .all(type);
    const triggers = objects(db, "trigger");
    const tables = objects(db, "table").map((r) => r.name);
    const data = Object.fromEntries(
      tables.map((name) => [name, db.prepare(`SELECT * FROM ${name}`).all()])
    );
    // Rebuild from historical DDL, preserving realistic editor IDs, checkpoints
    // and wire bytes. None of the current journal tables or triggers survive.
    for (const { name } of triggers) db.exec(`DROP TRIGGER ${name}`);
    for (const name of tables) db.exec(`DROP TABLE ${name}`);
    db.exec(fs.readFileSync(path.join(__dirname, "fixtures", "legacySync.sql"), "utf8"));
    if (version < 3)
      db.exec("CREATE TABLE sync_folder_aliases(old_id TEXT PRIMARY KEY,item_id TEXT NOT NULL)");
    if (version >= 2)
      db.exec(`ALTER TABLE sync_binding ADD COLUMN account_id TEXT;
      ALTER TABLE sync_evicted ADD COLUMN action TEXT CHECK(action IN ('detach','delete'))`);
    if (version === 2)
      db.exec("ALTER TABLE sync_binding ADD COLUMN claim_split INTEGER NOT NULL DEFAULT 0");
    if (version === 3) db.exec("ALTER TABLE sync_binding ADD COLUMN reason TEXT");
    for (const [name, rows] of Object.entries(data)) {
      if (name === "sync_meta" || !rows.length) continue;
      const cols = db
        .pragma(`table_info(${name})`)
        .map((c) => c.name)
        .filter((col) => Object.hasOwn(rows[0], col));
      const insert = db.prepare(`INSERT INTO ${name} (${cols}) VALUES (${cols.map(() => "?")})`);
      for (const r of rows) insert.run(...cols.map((col) => r[col]));
    }
    if (version === 2) db.exec("UPDATE sync_binding SET claim_split=1");
    db.exec("CREATE TRIGGER sync_notes_update AFTER UPDATE ON notes WHEN 0 BEGIN SELECT 1; END");
    db.prepare("INSERT INTO sync_meta VALUES(1,?,?)").run(
      version,
      db.pragma("schema_version", { simple: true })
    );
    db.close();

    const reopened = new DatabaseManager();
    t.after(() => reopened.db.close());
    const upgraded = reopened.db;
    assert.equal(upgraded.prepare("SELECT version FROM sync_meta").get().version, 12);
    assert.deepEqual(upgraded.prepare("SELECT * FROM sync_moves").all(), []);
    assert.deepEqual(objects(upgraded, "trigger"), triggers);
    for (const name of ["sync_membership", "sync_dirty", "sync_shadow", "sync_history", "sync_ops"])
      assert.deepEqual(upgraded.prepare(`SELECT * FROM ${name}`).all(), data[name], name);
    const engine = createSyncEngine({ db: reopened, transport: a.transport });
    const binding = engine.status().binding;
    assert.deepEqual(binding, {
      ...data.sync_binding[0],
      policy_rev: null, // No revision was stored before v7. Hello supplies it.
      state: version === 2 ? "suspended" : "active",
      reason: version === 2 ? "account_change" : null,
    });
    assert.equal(row({ db: reopened }, item.id).content, "Newer unsent body");
    if (version === 2) {
      await assertSuspended(engine, server);
      await engine.resume(binding.space_id);
    }
    assert.equal((await engine.syncUntilQuiet()).status, "quiet");
    assert.equal(engine.status().binding.policy_rev, server.policyRev);
    assert.equal(server.items.get(item.id).fields.title, "Frozen edit");
    assert.equal(server.items.get(item.id).fields.body, "Newer unsent body");
    assert.equal(engine.status().pending, 0);
    assert.equal(engine.status().dirty, 0);
  });
}

for (const entity of ["note", "folder"]) {
  test(`account deletion erases a pulled ${entity} before another account claims Private`, async (t) => {
    const server = new FakeServer();
    const a = mac(t, server, "publisher");
    if (!a) return;
    const b = mac(t, server, "receiver");
    for (const m of [a, b]) {
      m.db.setActiveAccountId("account");
      await m.engine.resume(m.db.getPrivateSpaceId());
    }
    const item = entity === "note" ? note(a) : folder(a);
    const read = () =>
      b.db.db.prepare(`SELECT * FROM ${entity}s WHERE client_${entity}_id=?`).get(item.id);
    await a.engine.syncUntilQuiet();
    await b.engine.syncUntilQuiet();
    const pulled = read();
    const expectedAccount = b.db._accountIdForSpace(pulled.space_id);
    const chat =
      entity === "note"
        ? b.db.createAgentConversation("Private chat", pulled.id)
        : b.db.createAgentConversation("Private chat", null, pulled.space_id, pulled.id);
    b.db.deleteAccountData("account");
    b.db.setActiveAccountId(null);
    b.db.setActiveAccountId("next");
    b.db.claimSignedOutPrivateNotes();
    assert.equal(read(), undefined);
    assert.equal(
      b.db.db.prepare("SELECT id FROM agent_conversations WHERE id=?").get(chat.id),
      undefined
    );
    assert.equal(pulled.account_id, expectedAccount);
  });

  test(`user-created ${entity} publishes its pre-binding default parent`, async (t) => {
    const server = new FakeServer();
    const a = mac(t, server, "a");
    if (!a) return;
    const b = mac(t, server, "b");
    const parent = a.db.db
      .prepare("SELECT * FROM folders WHERE space_id=? AND default_key='personal'")
      .get(a.db.getPrivateSpaceId());
    const child =
      entity === "note"
        ? note(a, "child", { folderId: parent.id })
        : folder(a, "child", { parentId: parent.id });
    assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
    assert.ok(server.items.has(uuidv5(server.libraryId, "folder:default:personal")));
    assert.equal((await b.engine.syncUntilQuiet()).status, "quiet");
    const column = entity === "note" ? "folder_id" : "parent_folder_id";
    assert.equal(
      b.db.db
        .prepare(
          `SELECT f.default_key FROM ${entity}s r JOIN folders f ON r.${column}=f.id WHERE r.client_${entity}_id=?`
        )
        .get(child.id)?.default_key,
      "personal"
    );
  });
}

test("v4 upgrade and resume repair NULL owners of bound members only", async (t) => {
  const a = mac(t, new FakeServer(), "repair");
  if (!a) return;
  a.db.setActiveAccountId("account");
  await a.engine.resume(a.db.getPrivateSpaceId());
  const child = note(a);
  const parent = folder(a);
  const db = a.db.db;
  const unbound = journal.withOrigin(db, "maintenance", () => note(a, "unbound"));
  db.exec("UPDATE sync_meta SET version=4");
  require("../../../src/helpers/sync/localSchema").createSyncSchema(db);
  assert.equal(row(a, unbound.id).account_id, null);
  for (const [entity, key] of [
    ["note", child.id],
    ["folder", parent.id],
  ]) {
    assert.equal(
      db.prepare(`SELECT account_id FROM ${entity}s WHERE client_${entity}_id=?`).get(key)
        .account_id,
      "account"
    );
    journal.withOrigin(db, "maintenance", () =>
      db.prepare(`UPDATE ${entity}s SET account_id=NULL WHERE client_${entity}_id=?`).run(key)
    );
  }
  db.exec("UPDATE sync_binding SET state='suspended'");
  await a.engine.resume(a.db.getPrivateSpaceId());
  assert.equal(row(a, child.id).account_id, "account");
  assert.equal(
    db.prepare("SELECT account_id FROM folders WHERE id=?").get(parent.localId).account_id,
    "account"
  );
});

test("a detached folder that a new note re-enrolls takes remote edits again", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server, "a");
  if (!a) return;
  const b = mac(t, server, "b");
  const parent = folder(a, "detached-parent", { name: "Projects" });
  note(a, "before-detach", { folderId: parent.localId });
  assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
  assert.equal((await b.engine.syncUntilQuiet()).status, "quiet");
  const db = a.db.db;
  // What resume() does for a member it cannot keep.
  journal.withOrigin(db, "maintenance", () => journal.detachLocal(db, "folder", parent.id));
  note(a, "after-detach", { folderId: parent.localId });
  assert.equal(
    db.prepare("SELECT 1 FROM sync_evicted WHERE entity='folder' AND item_id=?").get(parent.id),
    undefined
  );
  db.prepare("UPDATE folders SET name='Local name' WHERE id=?").run(parent.localId);
  assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
  await b.engine.syncUntilQuiet();
  b.db.db.prepare("UPDATE folders SET name='Remote name' WHERE client_folder_id=?").run(parent.id);
  assert.equal((await b.engine.syncUntilQuiet()).status, "quiet");
  assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
  assert.equal(
    db.prepare("SELECT name FROM folders WHERE id=?").get(parent.localId).name,
    "Remote name"
  );
});

test("account entities converge, resaves stay quiet, and concurrent snippet bodies use scalar decisions", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server, "a");
  if (!a) return;
  const events = [];
  const b = mac(t, server, "b", { onRemoteApply: (entity, id) => events.push([entity, id]) });
  const dictation = a.db.saveTranscription("spoken", "raw").transcription;
  a.db.updateTranscriptionAudio(dictation.id, {
    hasAudio: 1,
    audioDurationMs: 1234,
    provider: "local",
    model: "fixture",
  });
  const template = a.db.createAction("Custom", "Description", "Prompt").action;
  for (const peer of [a, b]) {
    peer.db.setDictionary(["École"]);
    peer.db.setSnippets([{ trigger: "Äbc", replacement: "original" }]);
  }
  assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
  assert.equal(
    (await b.engine.pushOnce()).results.filter((r) => r.outcome === "equivalent").length,
    2
  );
  assert.equal((await b.engine.syncUntilQuiet()).status, "quiet");
  assert.equal(server.items.size, 4);
  const history = b.db.getTranscriptions()[0];
  assert.equal(history.text, "spoken");
  assert.equal(history.has_audio, 0);
  assert.equal(history.audio_duration_ms, 1234);
  assert.equal(b.db.getActions().find((r) => r.client_id === template.client_id).prompt, "Prompt");
  for (const value of ["dictation", "template"])
    assert.ok(events.some(([entity]) => entity === value));
  for (const peer of [a, b]) {
    peer.db.setDictionary(["École"]);
    peer.db.setSnippets([{ trigger: "Äbc", replacement: "original" }]);
    assert.equal(peer.engine.status().dirty, 0);
  }
  a.db.setSnippets([{ trigger: "Äbc", replacement: "first" }]);
  b.db.setSnippets([{ trigger: "Äbc", replacement: "second" }]);
  await a.engine.syncUntilQuiet();
  await b.engine.syncUntilQuiet();
  assert.equal(b.db.getSnippets()[0].replacement, "first");
  assert.deepEqual(
    b.db.db
      .prepare("SELECT kind,json_extract(detail,'$.local') AS local FROM sync_decisions")
      .all(),
    [{ kind: "scalar_conflict", local: "second" }]
  );
});

test("permanent tombstones advance folded identities including an unseen delete", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server, "a");
  if (!a) return;
  const b = mac(t, server, "b");
  const words = (w) => a.db.setDictionary(w);
  const trigger = (name) => a.db.setSnippets([{ trigger: name, replacement: "body" }]);
  words(["Word"]);
  trigger("old");
  await a.engine.syncUntilQuiet();
  words([]);
  trigger("new");
  await a.engine.syncUntilQuiet();
  // B never pulled either of the first lives. Its frozen creates hit both tombstones.
  b.db.setDictionary(["Word"]);
  b.db.setSnippets([{ trigger: "old", replacement: "body" }]);
  assert.deepEqual(
    (await b.engine.pushOnce()).results.map((r) => r.outcome),
    ["conflict", "conflict"]
  );
  words(["Word"]);
  trigger("old");
  for (const peer of [a, b, a]) assert.equal((await peer.engine.syncUntilQuiet()).status, "quiet");
  for (const prefix of ["dict:word", "snippet:old"]) {
    const old = uuidv5(server.libraryId, prefix);
    assert.ok(server.items.get(old).deleted);
    assert.equal(server.items.get(uuidv5(server.libraryId, "reentry:" + old)).deleted, false);
  }
  for (const peer of [a, b]) {
    assert.deepEqual(peer.db.getDictionary(), ["Word"]);
    assert.deepEqual(peer.db.getSnippets(), [{ trigger: "old", replacement: "body" }]);
    assert.equal(peer.db.db.prepare("SELECT COUNT(*) AS n FROM sync_decisions").get().n, 0);
  }
});

test("retention detaches dictations, a library purge keeps the local copy, and seeds stay local", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server, "a");
  if (!a) return;
  const b = mac(t, server, "b");
  a.db.seedDictionary(["seed"]);
  a.db.seedSnippets([{ trigger: "seed", replacement: "fixture" }]);
  const item = a.db.saveTranscription("retain me").transcription;
  journal.withOrigin(a.db.db, "maintenance", () =>
    a.db.db.prepare("UPDATE transcriptions SET created_at='2001-01-01' WHERE id=?").run(item.id)
  );
  await a.engine.syncUntilQuiet();
  await b.engine.syncUntilQuiet();
  assert.equal(server.items.size, 1);
  a.db.deleteTranscriptionsExpiredBefore(30);
  assert.equal(a.engine.status().dirty, 0);
  assert.equal(
    a.db.db
      .prepare("SELECT action FROM sync_evicted WHERE item_id=?")
      .get(item.client_transcription_id).action,
    "detach"
  );
  const remote = server.items.get(item.client_transcription_id);
  const deletion = {
    id: remote.id,
    entity: "dictation",
    op: "delete",
    expected: { seq: remote.seq },
    set: {},
    clear: [],
    origin: { reason: "library_purge" },
  };
  server.push({
    epoch: 1,
    writerId: id("purger"),
    batchNo: 1,
    requestHash: "fixture",
    items: [deletion],
  });
  assert.equal((await b.engine.syncUntilQuiet()).status, "quiet");
  assert.equal(b.db.getTranscriptions()[0].text, "retain me");
  assert.equal(
    b.db.db.prepare("SELECT action FROM sync_evicted WHERE item_id=?").get(remote.id).action,
    "detach"
  );
  assert.equal(b.engine.status().dirty, 0);
});

test("v5 upgrade installs account triggers without importing, and explicit import respects ownership", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server, "upgrade-account");
  if (!a) return;
  const db = a.db.db;
  // Remove precisely the v6 account triggers and columns from this bound fixture.
  for (const { name } of db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='trigger' AND (tbl_name IN ('actions','custom_dictionary','snippets','transcriptions')) AND (name GLOB 'sync_*' OR name='actions_track_builtin_edit')"
    )
    .all())
    db.exec('DROP TRIGGER "' + name + '"');
  db.exec(
    "ALTER TABLE actions DROP COLUMN account_id; ALTER TABLE actions DROP COLUMN builtin_edited; UPDATE sync_meta SET version=5"
  );
  const transcript = a.db.saveTranscription("prior").transcription;
  a.db.setDictionary(["before"]);
  const word = db.prepare("SELECT id FROM custom_dictionary").get();
  db.prepare(
    "INSERT INTO custom_dictionary(word,client_dict_id,account_id) VALUES ('foreign',?,'other')"
  ).run(id("foreign"));
  db.prepare(
    "INSERT INTO custom_dictionary(word,client_dict_id,legacy_unattributed) VALUES ('unknown',?,1)"
  ).run(id("unknown"));
  const engine = createSyncEngine({ db: a.db, transport: a.transport });
  assert.equal(engine.status().dirty, 0);
  assert.equal(db.prepare("SELECT version FROM sync_meta").get().version, 12);
  const wordId = (name) => db.prepare("SELECT id FROM custom_dictionary WHERE word=?").get(name).id;
  assert.throws(
    () => engine.importLocal({ dictionaryWords: [wordId("foreign")] }),
    /outside_bound_account/
  );
  // Pre-attribution rows are the signed-out user's until another account uses this device.
  db.prepare("INSERT INTO device_accounts(account_id) VALUES ('other')").run();
  assert.throws(
    () => engine.importLocal({ dictionaryWords: [wordId("unknown")] }),
    /outside_bound_account/
  );
  db.prepare("DELETE FROM device_accounts").run();
  engine.importLocal({
    dictations: [transcript.id],
    dictionaryWords: [word.id, wordId("unknown")],
  });
  a.db.setSnippets([{ trigger: "new", replacement: "new" }]);
  assert.equal((await engine.syncUntilQuiet()).status, "quiet");
  assert.equal(server.items.size, 4);
});

test("edited built-in keeps its editor key, order and prompt through download and restart", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server, "builtin-a");
  if (!a) return;
  const b = mac(t, server, "builtin-b");
  const builtin = a.db.getActions().find((r) => r.is_builtin && r.kind === "template");
  a.db.updateAction(builtin.id, { prompt: "edited prompt", sort_order: 83 });
  assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
  assert.equal((await b.engine.syncUntilQuiet()).status, "quiet");
  const stable = uuidv5(server.libraryId, "builtin:" + builtin.translation_key);
  assert.equal(server.items.size, 1);
  assert.equal(server.items.get(stable).fields.prompt, "edited prompt");
  b.db.db.close();
  const reopened = new DatabaseManager();
  t.after(() => reopened.db.close());
  const matches = reopened.getActions().filter((r) => r.client_id === builtin.client_id);
  assert.equal(matches.length, 1);
  assert.equal(matches[0].sort_order, 83);
  assert.equal(matches[0].prompt, "edited prompt");
  assert.equal(reopened.db.prepare("SELECT COUNT(*) AS n FROM sync_dirty").get().n, 0);
});

test("duplicate live folds keep the same representative across pull order and patches", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server, "duplicates");
  if (!a) return;
  const b = mac(t, server, "duplicates-reversed");
  const ids = [id("duplicate1"), id("duplicate2")].sort();
  let n = 0;
  function send(index, op, set = {}) {
    const current = server.items.get(ids[index]);
    const result = server.push({
      epoch: 1,
      writerId: id("external"),
      batchNo: ++n,
      requestHash: String(n),
      items: [
        {
          entity: "snippet",
          id: ids[index],
          op,
          set,
          clear: [],
          expected: {
            seq: current?.seq || 0,
            lifecycle_rev: current?.lifecycle_rev || 0,
            fields: current?.field_revs || {},
          },
        },
      ],
    });
    assert.equal(result.results[0].outcome, "applied");
  }
  a.db.seedSnippets([{ trigger: "éx", replacement: "unbound seed" }]);
  const localId = a.db.db.prepare("SELECT id FROM snippets").get().id;
  send(1, "create", { trigger: "Éx", body: "second" });
  await a.engine.syncUntilQuiet();
  send(0, "create", { trigger: "éx", body: "first" });
  await a.engine.syncUntilQuiet();
  send(1, "patch", { body: "still second" });
  for (const peer of [a, b]) {
    await peer.engine.syncUntilQuiet();
    assert.deepEqual(peer.db.getSnippets(), [{ trigger: "éx", replacement: "first" }]);
    assert.equal(
      peer.db.db.prepare("SELECT item_id FROM sync_membership WHERE entity='snippet'").get()
        .item_id,
      ids[0]
    );
  }
  assert.equal(
    a.db.db.prepare("SELECT id FROM snippets WHERE deleted_at IS NULL").get().id,
    localId
  );
  send(0, "delete");
  for (const peer of [a, b]) {
    await peer.engine.syncUntilQuiet();
    assert.deepEqual(peer.db.getSnippets(), [{ trigger: "Éx", replacement: "still second" }]);
  }
});

test("account switch fences an in-flight personal batch and excludes other owners on resume", async (t) => {
  const server = new FakeServer();
  const databaseA = database(t);
  if (!databaseA) return;
  databaseA.setActiveAccountId("owner-a");
  const gated = barrierTransport(server.transport());
  const binding = {
    library_id: server.libraryId,
    instance_id: server.instanceId,
    device_id: id("account-device"),
  };
  const engine = createSyncEngine({ db: databaseA, transport: gated.transport, binding });
  const item = databaseA.saveTranscription("owner A").transcription;
  databaseA.setDictionary(["Owner A"]);
  databaseA.createAction("My template", "", "owner A");
  const pending = engine.pushOnce();
  await gated.started;
  databaseA.setActiveAccountId("owner-b");
  databaseA.saveTranscription("private B");
  databaseA.setDictionary(["Owner B"]);
  databaseA.setSnippets([{ trigger: "other", replacement: "private B" }]);
  databaseA.createAction("Other template", "", "private B");
  const builtinB = databaseA.getActions().find((r) => r.is_builtin);
  databaseA.updateAction(builtinB.id, { prompt: "private B" });
  gated.release();
  await pending;
  assert.equal(engine.status().binding.state, "suspended");
  const db = databaseA.db;
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sync_membership").get().n, 3);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sync_shadow").get().n, 0);
  databaseA.setActiveAccountId("owner-a");
  await engine.resume(databaseA.getPrivateSpaceId());
  await engine.syncUntilQuiet();
  assert.equal(server.items.get(item.client_transcription_id).fields.text, "owner A");
  assert.ok(
    [...server.items.values()].every((i) => !JSON.stringify(i.fields).includes("private B"))
  );
  assert.ok(!databaseA.getActions().some((r) => r.prompt === "private B"));
});

test("the service downloads every account entity as a remote refresh without outbound work", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server, "source");
  if (!a) return;
  a.db.saveTranscription("remote");
  a.db.setDictionary(["new"]);
  a.db.setSnippets([{ trigger: "key", replacement: "replacement" }]);
  a.db.createAction("Instructions", "", "prompt");
  await a.engine.syncUntilQuiet();
  const b = mac(t, server, "destination");
  b.db.db
    .prepare("UPDATE sync_binding SET backend=?")
    .run(JSON.stringify({ mode: "own", migrationVersion: 9 }));
  const notified = [];
  const fetch = t.mock.method(globalThis, "fetch", () => {
    throw new Error("non-sync network call");
  });
  const { createSyncService } = require("../../../src/helpers/sync/service");
  const service = createSyncService({
    database: b.db,
    protocol: "samma",
    notify: (channel, payload) => notified.push([channel, payload]),
    writerIdStore: new Map(),
    makeTransport: () => b.transport,
    secretCrypto: { encrypt: Buffer.from, decrypt: (b) => ({ value: b.toString() }) },
  });
  t.after(() => service.close());
  const before = server.calls.length;
  const status = await service.syncNow();
  assert.equal(status.state, "idle");
  assert.equal(fetch.mock.callCount(), 0);
  assert.ok(
    server.calls.slice(before).every((c) => ["pull", "hello", "inventory"].includes(c.method))
  );
  const applied = notified.filter(([ch]) => ch !== "sync-status-changed");
  assert.deepEqual(applied.map(([ch]) => ch).sort(), [
    "dictation-synced",
    "dictionary_word-synced",
    "snippet-synced",
    "template-synced",
  ]);
  assert.ok(
    applied.every(([_, data]) => data.origin === "remote" && server.items.has(data.itemId))
  );
  assert.equal(b.db.getTranscriptions()[0].text, "remote");
  assert.equal(b.db.getSnippets()[0].replacement, "replacement");
  assert.equal(b.db.db.prepare("SELECT COUNT(*) AS n FROM sync_dirty").get().n, 0);
});

test("account export restores pending fields, history, tombstones and an edited built-in into a new library", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server, "export");
  if (!a) return;
  const builtin = a.db.getActions().find((r) => r.is_builtin);
  a.db.updateAction(builtin.id, { prompt: "Edited on A" });
  a.db.setSnippets([{ trigger: "key", replacement: "old body" }]);
  a.db.saveTranscription("history");
  a.db.setDictionary(["gone"]);
  await a.engine.syncUntilQuiet();
  a.db.setSnippets([{ trigger: "key", replacement: "pending edit" }]);
  a.db.setDictionary([]);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "samma-personal-export-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  exportLibrary({ db: a.db, directory });
  const archive = previewRestore({ directory });
  assert.equal(archive.counts.tombstones, 1);
  assert.equal(archive.counts.templates, 1);
  assert.equal(archive.items.find((r) => r.entity === "snippet").fields.body, "pending edit");
  const fresh = new FakeServer({ libraryId: id("new-library") });
  const b = mac(t, fresh, "restore-account");
  await restoreExport({ db: b.db, transport: b.transport, directory });
  assert.equal((await b.engine.syncUntilQuiet()).status, "quiet");
  assert.deepEqual(b.db.getSnippets(), [{ trigger: "key", replacement: "pending edit" }]);
  assert.equal(b.db.getTranscriptions()[0].text, "history");
  assert.equal(
    b.db.getActions().find((r) => r.client_id === builtin.client_id).prompt,
    "Edited on A"
  );
  assert.equal(fresh.items.get(uuidv5(fresh.libraryId, "snippet:key")).fields.body, "pending edit");
  assert.equal([...fresh.items.values()].filter((r) => r.deleted).length, 1);
});

test("a successor downloaded before a stale create's receipt keeps its committed snippet body", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server, "committer");
  if (!a) return;
  const b = mac(t, server, "stale-writer");
  b.db.setSnippets([{ trigger: "key", replacement: "offline draft" }]);
  server.injectFault("drop_request");
  assert.equal((await b.engine.pushOnce()).status, "network");
  for (const list of [
    [{ trigger: "key", replacement: "first life" }],
    [],
    [{ trigger: "key", replacement: "committed successor" }],
  ]) {
    a.db.setSnippets(list);
    assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
  }
  assert.equal((await b.engine.pullOnce()).status, "ok");
  assert.equal((await b.engine.syncUntilQuiet()).status, "quiet");
  assert.deepEqual(b.db.getSnippets(), [{ trigger: "key", replacement: "committed successor" }]);
  assert.deepEqual(
    b.db.db.prepare("SELECT json_extract(detail,'$.local') AS losing FROM sync_decisions").all(),
    [{ losing: "offline draft" }]
  );
  assert.equal([...server.items.values()].filter((row) => !row.deleted).length, 1);
});

const editions = require("../../../src/helpers/sync/adapters/transcriptEdition");
const { canonicalJson } = require("../../../src/helpers/sync/canonicalJson");
const { readInventory, contentHash } = require("../../../src/helpers/sync/inventory");
const { CHUNK_SIZE } = require("../../../src/helpers/sync/blobs");
const lifecycle = require("../../../src/helpers/meetingTranscriptionLifecycle");

function storedEditions(server) {
  return [...server.items.values()].filter((item) => item.entity === "transcript_edition");
}
function saveTranscript(mac, noteId, segments) {
  const local = row(mac, noteId);
  assert.ok(mac.db.updateNote(local.id, { transcript: JSON.stringify(segments) }).success);
  return editions.current(mac.db.db, noteId);
}
function archive(t, mac) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "samma-editions-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  exportLibrary({ db: mac.db, directory });
  return { ...previewRestore({ directory }), directory };
}

test("transcript editions wait for main stop, omit private data and preserve ids through corrections", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server, "record");
  if (!a) return;
  const n = note(a);
  const segments = [
    { id: "stable", text: "hi", speaker: "spk0", speakerName: "Lee" },
    { id: "second", text: "legacy" },
  ];
  const local = segments.map((segment, i) => ({
    ...segment,
    suggestedProfileId: 41 + i,
    speakerEmbedding: [11, 12],
    profile_id: 44,
  }));
  const meeting = lifecycle({
    start: async () => ({ success: true }),
    stop: async () => {
      assert.equal(saveTranscript(a, n.id, local), null);
      return { success: true };
    },
    onRemoved: (session) => editions.recordingEnded(a.db, session),
  });
  await meeting.startSession({
    sessionId: "active",
    onQueued: () => editions.recordingStarted(a.db, "active", n.localId),
  });
  a.db.db
    .prepare("INSERT INTO note_speaker_embeddings(note_id,speaker_id,embedding) VALUES (?,?,?)")
    .run(n.localId, "spk0", Buffer.from("private voice"));
  assert.equal(saveTranscript(a, n.id, [{ text: "partial" }]), null);
  edit(a, n.id, "title", "Sync while live");
  await meeting.stopSession("stale");
  assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
  assert.equal(server.items.get(n.id).fields.title, "Sync while live");
  assert.equal(storedEditions(server).length, 0);
  assert.equal(archive(t, a).counts.blobs, 0);
  await meeting.stopSession("active", "policy");
  const hash = sha256(canonicalJson(segments));
  const first = id(n.id + ":" + hash);
  assert.equal(editions.current(a.db.db, n.id), first);
  await a.engine.syncUntilQuiet();
  assert.equal(server.items.get(n.id).fields.transcript_edition, first);
  const initial = structuredClone(server.items.get(first));
  assert.deepEqual(initial.fields, {
    note_id: n.id,
    blob: { $blob: hash, size: Buffer.byteLength(canonicalJson(segments)) },
    format_version: 2,
    speaker_labels: { spk0: "Lee" },
    parent_edition: null,
    created_by_device: a.binding.device_id,
  });
  assert.equal(server.blobs.get(hash).chunks.get(0).toString(), canonicalJson(segments));
  assert.equal(JSON.parse(row(a, n.id).transcript)[0].suggestedProfileId, 41);
  const seq = server.lastSeq;
  saveTranscript(a, n.id, [
    { speakerName: "Lee", speaker: "spk0", text: "hi", id: "stable", suggestedProfileId: 99 },
    segments[1],
  ]);
  await a.engine.syncUntilQuiet();
  assert.equal(server.lastSeq, seq);
  const next = saveTranscript(a, n.id, [{ ...segments[0], speakerName: "Kai" }, segments[1]]);
  await a.engine.syncUntilQuiet();
  assert.equal(server.items.get(next).fields.parent_edition, first);
  assert.equal(server.items.get(n.id).fields.transcript_edition, next);
  assert.deepEqual(server.items.get(first), initial);
  assert.equal(saveTranscript(a, n.id, segments), first);
  await a.engine.syncUntilQuiet();
  assert.equal(storedEditions(server).length, 2);
  assert.deepEqual(server.items.get(first), initial);
});

test("transcript edition survives an interrupted recording with an already acknowledged note", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server, "interrupted");
  if (!a) return;
  const n = note(a);
  const parent = saveTranscript(a, n.id, [{ text: "seed" }]);
  await a.engine.syncUntilQuiet();
  editions.recordingStarted(a.db, "crash", n.localId);
  saveTranscript(a, n.id, [{ text: "recovered" }]);
  await a.engine.syncUntilQuiet();
  assert.equal(a.engine.status().dirty, 0);
  assert.equal(server.items.get(n.id).fields.transcript_edition, parent);
  a.db.db.close();
  const db = new DatabaseManager();
  t.after(() => db.db.close());
  const engine = createSyncEngine({ db, transport: a.transport });
  assert.equal((await engine.syncUntilQuiet()).status, "quiet");
  const current = server.items.get(n.id).fields.transcript_edition;
  assert.equal(server.items.get(current).fields.parent_edition, parent);
  assert.equal(storedEditions(server).length, 2);
});

test("transcript editions branch without changing the committed pointer and notify both Macs and a new reader", async (t) => {
  const { a, b, server, item: n } = await shared(t);
  if (!a) return;
  const parent = saveTranscript(a, n.id, [{ id: "utterance", text: "base" }]);
  await a.engine.syncUntilQuiet();
  await b.engine.syncUntilQuiet();
  const winner = saveTranscript(a, n.id, [{ id: "utterance", text: "first" }]);
  const sibling = saveTranscript(b, n.id, [{ id: "utterance", text: "second" }]);
  await a.engine.syncUntilQuiet();
  assert.equal((await b.engine.syncUntilQuiet()).status, "quiet");
  await a.engine.syncUntilQuiet();
  assert.equal(server.items.get(n.id).fields.transcript_edition, winner);
  for (const eid of [winner, sibling])
    assert.equal(server.items.get(eid).fields.parent_edition, parent);
  assert.equal(storedEditions(server).length, 3);
  const decision = b.db.db
    .prepare("SELECT detail FROM sync_decisions WHERE item_id=? AND kind='scalar_conflict'")
    .get(n.id);
  assert.deepEqual(JSON.parse(decision.detail), {
    field: "transcript_edition",
    base: parent,
    local: sibling,
    remote: winner,
  });
  const c = mac(t, server, "new", { maxPullItems: 1 });
  assert.equal((await c.engine.syncUntilQuiet()).status, "quiet");
  for (const other of [a, b, c]) {
    const noteRow = row(other, n.id);
    assert.deepEqual(JSON.parse(noteRow.transcript), [{ id: "utterance", text: "first" }]);
    assert.equal(editions.variantDevice(other.db.db, noteRow.id), b.binding.device_id);
  }
  const { createSyncService } = require("../../../src/helpers/sync/service");
  const service = createSyncService({
    database: c.db,
    protocol: "samma",
    notify: () => {},
    writerIdStore: new Map(),
    makeTransport: () => ({
      ...c.transport,
      listDevices: async () => [{ device_id: b.binding.device_id, name: "Other Mac" }],
    }),
    secretCrypto: { encrypt: Buffer.from, decrypt: (b) => ({ value: b.toString() }) },
  });
  t.after(() => service.close());
  assert.deepEqual(await service.transcriptVariant(row(c, n.id).id), { name: "Other Mac" });
  saveTranscript(a, n.id, [{ id: "utterance", text: "another correction" }]);
  await a.engine.syncUntilQuiet();
  const late = mac(t, server, "late");
  assert.equal((await late.engine.syncUntilQuiet()).status, "quiet");
  assert.equal(editions.variantDevice(late.db.db, row(late, n.id).id), b.binding.device_id);
});

test("transcript edition blob fetch waits, resumes by chunk and preserves edits made in the inbox", async (t) => {
  const { a, b, server, item: n } = await shared(t, { maxBlobBytes: CHUNK_SIZE });
  if (!a) return;
  saveTranscript(a, n.id, [{ text: "old" }]);
  await a.engine.syncUntilQuiet();
  await b.engine.syncUntilQuiet();
  const large = [{ text: "🎙".repeat(300000), id: "audio" }];
  const eid = saveTranscript(a, n.id, large);
  await a.engine.syncUntilQuiet();
  const ref = server.items.get(eid).fields.blob;
  const blob = server.blobs.get(ref.$blob);
  assert.equal(blob.chunks.size, 2);
  assert.equal(blob.chunks.get(0).length, CHUNK_SIZE);
  server.blobs.delete(ref.$blob);
  const page = await b.engine.pullOnce();
  assert.ok(Buffer.byteLength(JSON.stringify(page.items)) < 4096);
  assert.equal(page.blobs.status, "not_found");
  assert.equal(b.engine.status().inboxReasons.blob_missing, 1);
  assert.deepEqual(
    JSON.parse(row(b, n.id).transcript),
    withTranscriptSegmentIds([{ text: "old" }])
  );
  edit(b, n.id, "title", "Still editing");
  server.blobs.set(ref.$blob, blob);
  const first = await b.engine.pullOnce();
  assert.equal(first.blobs.downloaded, CHUNK_SIZE);
  assert.equal(first.blobs.more, true);
  assert.deepEqual(
    JSON.parse(row(b, n.id).transcript),
    withTranscriptSegmentIds([{ text: "old" }])
  );
  const resumed = createSyncEngine({ db: b.db, transport: b.transport, maxBlobBytes: CHUNK_SIZE });
  assert.equal((await resumed.syncUntilQuiet()).status, "quiet");
  assert.deepEqual(JSON.parse(row(b, n.id).transcript), large);
  assert.equal(server.items.get(n.id).fields.title, "Still editing");
  assert.equal(server.calls.filter((c) => c.method === "getBlob").at(-1).args[0].fromChunk, 1);
});

test("transcript editions coalesce concurrent identical creates with different device ids", async (t) => {
  const { a, b, server, item: n } = await shared(t);
  if (!a) return;
  const key = saveTranscript(a, n.id, [{ text: "same" }]);
  assert.equal(saveTranscript(b, n.id, [{ text: "same" }]), key);
  await a.engine.syncUntilQuiet();
  assert.equal((await b.engine.syncUntilQuiet()).status, "quiet");
  assert.equal(storedEditions(server).length, 1);
  assert.equal(
    editions.toFields(b.db.db, editions.readRow(b.db, key)).created_by_device,
    a.binding.device_id
  );
  assert.equal(editions.variantDevice(b.db.db, row(b, n.id).id), null);
  assert.equal(b.engine.status().decisions, 0);
});

test("transcript editions import legacy rows, inventory and restore the whole chain in a new library", async (t) => {
  const db = database(t);
  if (!db) return;
  const n = note({ db });
  edit({ db }, n.id, "transcript", '[{"text":"legacy","suggestedProfileId":123}]');
  const server = new FakeServer();
  const transport = server.transport();
  const engine = createSyncEngine({
    db,
    transport,
    binding: { library_id: LIBRARY, instance_id: server.instanceId, device_id: id("owner") },
  });
  const { toFields } = require("../../../src/helpers/sync/adapters/note");
  const local = row({ db }, n.id);
  const preview = toFields(db, local, LIBRARY);
  assert.equal(toFields(db, { ...local, transcript: "[" }, LIBRARY).transcript_edition, undefined);
  assert.equal(engine.status().dirty, 0);
  assert.equal(db.db.prepare("SELECT count(*) AS n FROM sync_blobs").get().n, 0);
  engine.importLocal({ notes: [n.localId] });
  const p = editions.current(db.db, n.id);
  assert.equal(preview.transcript_edition, p);
  const [segment] = withTranscriptSegmentIds([{ text: "legacy" }]);
  assert.match(segment.id, /^legacy-0-[a-f0-9]{8}$/);
  assert.equal(p, id(n.id + ":" + sha256(canonicalJson([segment]))));
  const correction = { ...segment, text: "correction" };
  const next = saveTranscript({ db }, n.id, [{ ...correction, suggestedProfileId: 9 }]);
  await engine.syncUntilQuiet();
  const inv = await readInventory({ transport, epoch: 1, limit: 1 });
  for (const eid of [p, next])
    assert.equal(inv.items.get(eid).content_hash, contentHash(server.items.get(eid)));
  const out = archive(t, { db });
  assert.equal(out.counts.transcriptEditions, 2);
  assert.equal(out.counts.blobs, 2);
  for (const filename of Object.keys(out.manifest.files))
    assert.ok(
      !fs.readFileSync(path.join(out.directory, filename), "utf8").includes("suggestedProfileId")
    );
  const fresh = new FakeServer({ libraryId: id("destination") });
  const b = mac(t, fresh, "restore");
  await restoreExport({ db: b.db, directory: out.directory, transport: b.transport });
  assert.equal((await b.engine.syncUntilQuiet()).status, "quiet");
  const mapped = (eid) =>
    uuidv5(fresh.libraryId, n.id + ":" + server.items.get(eid).fields.blob.$blob);
  assert.equal(fresh.items.get(n.id).fields.transcript_edition, mapped(next));
  assert.equal(fresh.items.get(mapped(next)).fields.parent_edition, mapped(p));
  assert.deepEqual(JSON.parse(row(b, n.id).transcript), [correction]);
  const manifest = out.manifest;
  manifest.items = manifest.items.filter((name) => name !== `items/${p}.json`);
  fs.writeFileSync(path.join(out.directory, "manifest.json"), JSON.stringify(manifest));
  assert.throws(() => previewRestore({ directory: out.directory }), /invalid_export_edition/);
});

for (const mode of ["trash", "purge", "team", "account"]) {
  test("transcript editions respect note membership on " + mode, async (t) => {
    const server = new FakeServer(),
      a = mac(t, server, mode);
    if (!a) return;
    const n = note(a);
    saveTranscript(a, n.id, [{ text: "original private speech" }]);
    saveTranscript(a, n.id, [{ text: "private speech" }]);
    await a.engine.syncUntilQuiet();
    if (mode === "trash") edit(a, n.id, "deleted_at", NOW);
    if (mode === "purge") a.db.db.prepare("DELETE FROM notes WHERE id=?").run(n.localId);
    if (mode === "team" || mode === "account") {
      const target = mode === "team" ? otherSpace(a, "team") : otherSpace(a, "private", "foreign");
      edit(a, n.id, "space_id", target);
      edit(a, n.id, "transcript", '[{"text":"outside"}]');
      assert.throws(
        () => a.engine.importLocal({ notes: [n.localId] }),
        /outside_bound_space|active_binding_required/
      );
    }
    const out = archive(t, a);
    assert.equal(out.counts.transcriptEditions, 0);
    if (mode !== "account") assert.equal(out.counts.notes, 0);
    assert.equal(out.counts.blobs, 0);
    assert.deepEqual(out.manifest.transcripts, {});
    assert.equal(
      (await a.engine.syncUntilQuiet()).status,
      mode === "account" ? "suspended" : "quiet"
    );
    if (mode !== "account") {
      assert.equal(server.items.get(n.id).deleted, true);
      assert.ok(storedEditions(server).every((e) => e.deleted));
      assert.equal(archive(t, a).counts.blobs, 0);
    }
  });
}

test("v6 upgrades recover unknown edition pointers and preserve unsent note edits", async (t) => {
  const { a, b, server, item: n } = await shared(t);
  if (!a) return;
  const key = saveTranscript(a, n.id, [{ text: "older reader" }]);
  await a.engine.syncUntilQuiet();
  await b.engine.syncUntilQuiet();
  const db = b.db.db;
  // Recreate the v6 reader's view. It retained the wire snapshots, applied
  // only known note fields and put the new entity in the unknown inbox.
  journal.withOrigin(db, "maintenance", () => {
    db.exec(`DROP TRIGGER sync_transcript_enroll;
      DROP TRIGGER sync_transcript_edit;
      DROP TRIGGER sync_transcript_detach;
      DROP INDEX sync_transcript_pending;
      DROP TABLE sync_transcript_editions;
      ALTER TABLE sync_membership DROP COLUMN transcript_dirty;
      ALTER TABLE sync_membership DROP COLUMN transcript_edition;
      DELETE FROM sync_membership WHERE entity='transcript_edition';
      DELETE FROM sync_blobs;
      UPDATE notes SET transcript=NULL;
      UPDATE sync_meta SET version=6`);
    db.prepare(
      "INSERT INTO sync_inbox(item_id,entity,raw,reason) VALUES (?,'transcript_edition',?,'unknown_entity')"
    ).run(key, JSON.stringify(server.items.get(key)));
  });
  edit(b, n.id, "title", "Edited offline");
  const engine = createSyncEngine({ db: b.db, transport: b.transport });
  assert.equal((await engine.syncUntilQuiet()).status, "quiet");
  assert.deepEqual(
    JSON.parse(row(b, n.id).transcript),
    withTranscriptSegmentIds([{ text: "older reader" }])
  );
  assert.equal(server.items.get(n.id).fields.title, "Edited offline");
  assert.equal(server.items.get(n.id).fields.transcript_edition, key);
});

test("an edition racing a note delete is recovered under the new note's identity", async (t) => {
  const { a, b, server, item: n } = await shared(t);
  if (!a) return;
  saveTranscript(a, n.id, [{ text: "seed" }]);
  await a.engine.syncUntilQuiet();
  await b.engine.syncUntilQuiet();
  const changed = saveTranscript(a, n.id, [{ text: "preserved" }]);
  await a.engine.syncUntilQuiet();
  edit(b, n.id, "deleted_at", NOW);
  assert.equal((await b.engine.syncUntilQuiet()).status, "quiet");
  const recovered = [...server.items.values()].find(
    (item) => item.entity === "note" && !item.deleted
  );
  assert.ok(recovered.fields.title.startsWith("Recovered: "));
  const child = server.items.get(recovered.fields.transcript_edition);
  assert.equal(child.fields.note_id, recovered.id);
  assert.equal(child.fields.parent_edition, null);
  assert.equal(server.items.get(changed).deleted, true);
  assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
  assert.deepEqual(
    JSON.parse(row(a, recovered.id).transcript),
    withTranscriptSegmentIds([{ text: "preserved" }])
  );
});

test("a remote edition cannot overwrite live segments and is merged after stop", async (t) => {
  const { a, b, server, item: n } = await shared(t);
  if (!a) return;
  const noteId = row(b, n.id).id;
  editions.recordingStarted(b.db, "live", noteId);
  saveTranscript(b, n.id, [{ text: "live" }]);
  const primary = saveTranscript(a, n.id, [{ text: "committed" }]);
  edit(a, n.id, "title", "Remote title");
  await a.engine.syncUntilQuiet();
  assert.equal((await b.engine.syncUntilQuiet()).status, "inbox_pending");
  assert.equal(row(b, n.id).transcript, '[{"text":"live"}]');
  assert.equal(row(b, n.id).title, "Remote title");
  edit(b, n.id, "content", "Notes taken while recording");
  assert.equal((await b.engine.syncUntilQuiet()).status, "inbox_pending");
  assert.equal(server.items.get(n.id).fields.body, "Notes taken while recording");
  assert.equal(server.items.get(n.id).fields.transcript_edition, primary);
  assert.equal(storedEditions(server).length, 1);
  editions.recordingEnded(b.db, "live");
  assert.equal((await b.engine.syncUntilQuiet()).status, "quiet");
  assert.equal(server.items.get(n.id).fields.transcript_edition, primary);
  assert.deepEqual(
    JSON.parse(row(b, n.id).transcript),
    withTranscriptSegmentIds([{ text: "committed" }])
  );
  assert.equal(storedEditions(server).length, 2);
});

test("a held transcript upload never publishes a dangling pointer", async (t) => {
  const server = new FakeServer();
  const transport = server.transport();
  const upload = transport.putBlobChunks;
  let interrupted = true;
  transport.putBlobChunks = async (args) =>
    interrupted ? { status: "ok", complete: false } : upload(args);
  const a = mac(t, server, "held", { transport });
  if (!a) return;
  const n = note(a);
  const eid = saveTranscript(a, n.id, [{ text: "complete only" }]);
  assert.equal((await a.engine.syncUntilQuiet()).status, "outbound_held");
  assert.equal(server.items.get(n.id).fields.transcript_edition, undefined);
  assert.equal(storedEditions(server).length, 0);
  interrupted = false;
  assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
  assert.equal(server.items.get(n.id).fields.transcript_edition, eid);
  assert.ok(server.items.has(eid));
});

test("per-item blob rejection cannot commit a pointer even when other note fields succeed", async (t) => {
  const server = new FakeServer();
  const transport = server.transport();
  const push = transport.push;
  let reject = true;
  transport.push = async (request) => {
    if (reject) server.blobs.clear();
    return push(request);
  };
  const a = mac(t, server, "reject", { transport });
  if (!a) return;
  const n = note(a);
  const first = saveTranscript(a, n.id, [{ text: "pending" }]);
  const result = await a.engine.pushOnce();
  assert.ok(result.results.some((r) => r.id === first && r.code === "blob_missing"));
  assert.equal(server.items.get(n.id).fields.transcript_edition, undefined);
  reject = false;
  assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
  assert.equal(server.items.get(n.id).fields.transcript_edition, first);
  assert.equal(server.items.get(first).deleted, false);
});

test("a recording continues to suppress editions on its rescued copy until the last session stops", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server, "rescue");
  if (!a) return;
  const original = note(a);
  editions.recordingStarted(a.db, "original", original.localId);
  a.db.db.prepare("DELETE FROM notes WHERE id=?").run(original.localId);
  const copy = a.db.saveNote(
    "",
    "",
    "meeting",
    null,
    null,
    null,
    null,
    '[{"text":"initial rescue"}]',
    original.localId
  ).note;
  editions.recordingStarted(a.db, "overlap", copy.id);
  editions.recordingEnded(a.db, "original");
  saveTranscript(a, copy.client_note_id, [{ text: "more speech" }]);
  assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
  assert.ok(server.items.has(copy.client_note_id));
  assert.equal(storedEditions(server).length, 0);
  editions.recordingEnded(a.db, "overlap");
  assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
  assert.equal(storedEditions(server).length, 1);
  assert.equal(storedEditions(server)[0].fields.note_id, copy.client_note_id);
});

test("a patched edition is quarantined even on first download and cannot supply another note", async (t) => {
  const { a, b, server, item: n } = await shared(t);
  if (!a) return;
  const other = note(a, "another");
  const eid = saveTranscript(a, n.id, [{ id: "known", text: "private to one meeting" }]);
  await a.engine.syncUntilQuiet();
  await b.engine.syncUntilQuiet();
  const revised = structuredClone(server.items.get(eid));
  revised.fields.created_by_device = id("replacement");
  revised.field_revs.created_by_device = server.lastSeq + 1;
  server.commit(revised);
  const wrong = structuredClone(server.items.get(other.id));
  wrong.fields.transcript_edition = eid;
  wrong.field_revs.transcript_edition = server.lastSeq + 1;
  server.commit(wrong);
  const c = mac(t, server, "first-read");
  for (const peer of [b, c]) {
    const result = await peer.engine.syncUntilQuiet();
    assert.equal(result.status, "inbox_pending");
    assert.equal(result.inboxReasons.immutable_transcript_edition, 1);
    assert.ok(!row(peer, other.id)?.transcript);
  }
  assert.equal(
    editions.toFields(b.db.db, editions.readRow(b.db, eid)).created_by_device,
    a.binding.device_id
  );
  assert.ok(!row(c, n.id)?.transcript);
});

test("resuming in another account detaches frozen editions without deleting the old library copies", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server, "account-switch");
  if (!a) return;
  const n = note(a);
  const published = saveTranscript(a, n.id, [{ text: "already shared" }]);
  await a.engine.syncUntilQuiet();
  const abandoned = saveTranscript(a, n.id, [{ text: "frozen correction" }]);
  server.injectFault("drop_request");
  assert.equal((await a.engine.pushOnce()).status, "network");
  a.db.setActiveAccountId("different-owner");
  const space = a.db.getPrivateSpaceId();
  const other = a.db.saveNote(
    "",
    "",
    "meeting",
    null,
    null,
    null,
    space,
    '[{"text":"other account"}]'
  ).note;
  assert.equal((await a.engine.syncUntilQuiet()).status, "suspended");
  assert.equal(editions.current(a.db.db, other.client_note_id), null);
  await a.engine.resume(space);
  assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
  assert.equal(server.items.get(n.id).fields.transcript_edition, published);
  assert.equal(server.items.get(published).deleted, false);
  assert.ok(!server.items.has(abandoned));
  assert.ok(!editions.readRow(a.db, abandoned));
  const fresh = server.items.get(other.client_note_id).fields.transcript_edition;
  assert.equal(server.items.get(fresh).fields.note_id, other.client_note_id);
  const out = archive(t, a);
  assert.deepEqual(Object.keys(out.manifest.transcripts), [other.client_note_id]);
  assert.equal(out.counts.blobs, 1);
});

test("an acknowledged note delete retires every edition and restores content-free tombstones", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server, "delete-archive");
  if (!a) return;
  const n = note(a);
  const first = saveTranscript(a, n.id, [{ text: "a" }]);
  const second = saveTranscript(a, n.id, [{ text: "b" }]);
  await a.engine.syncUntilQuiet();
  edit(a, n.id, "deleted_at", NOW);
  edit(a, n.id, "deleted_at", null);
  await a.engine.syncUntilQuiet();
  assert.ok(storedEditions(server).every((e) => !e.deleted));
  edit(a, n.id, "deleted_at", NOW);
  await a.engine.syncUntilQuiet();
  const out = archive(t, a);
  assert.equal(out.counts.tombstones, 3);
  assert.equal(out.counts.blobs, 0);
  const target = new FakeServer({ libraryId: id("archive-delete-target") });
  const b = mac(t, target, "restore-deletes");
  await restoreExport({ db: b.db, transport: b.transport, directory: out.directory });
  assert.equal((await b.engine.syncUntilQuiet()).status, "quiet");
  for (const key of [n.id, first, second]) {
    assert.equal(target.items.get(key).deleted, true);
    assert.deepEqual(target.items.get(key).fields, {});
  }
  assert.equal(target.blobs.size, 0);
});

test("a revert fetches a missing cached blob even when the edition metadata is already known", async (t) => {
  const { a, b, server, item: n } = await shared(t);
  if (!a) return;
  const first = [{ id: "stable", text: "first" }];
  const previous = saveTranscript(a, n.id, first);
  saveTranscript(a, n.id, [{ id: "stable", text: "second" }]);
  await a.engine.syncUntilQuiet();
  await b.engine.syncUntilQuiet();
  const hash = server.items.get(previous).fields.blob.$blob;
  b.db.db.prepare("DELETE FROM sync_blobs WHERE hash=?").run(hash);
  assert.equal(saveTranscript(a, n.id, first), previous);
  await a.engine.syncUntilQuiet();
  assert.equal((await b.engine.syncUntilQuiet()).status, "quiet");
  assert.deepEqual(JSON.parse(row(b, n.id).transcript), first);
  assert.equal(storedEditions(server).length, 2);
});

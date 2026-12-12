const baseTest = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const originalLoad = Module._load;
let userData;
Module._load = function (name, ...args) {
  if (name === "electron")
    return {
      app: { getPath: () => userData, getAppPath: () => process.cwd(), isReady: () => false },
    };
  return originalLoad.call(this, name, ...args);
};
process.env.NODE_ENV = "test";
// Like engine.test.js: skip under a Node runtime whose ABI the Electron-built addon doesn't match.
const nativeUnavailable = (() => {
  try {
    new (require("better-sqlite3"))(":memory:").close();
    return false;
  } catch (error) {
    if (/NODE_MODULE_VERSION|Could not locate the bindings file/.test(error.message)) return true;
    throw error;
  }
})();
const test = (name, fn) =>
  nativeUnavailable
    ? baseTest(name, {
        skip: "better-sqlite3 native binding is not available for this Node runtime",
      })
    : baseTest(name, fn);
const DatabaseManager = require("../../../src/helpers/database");
const { createSyncEngine } = require("../../../src/helpers/sync/engine");
const { uuidv4, uuidv5 } = require("../../../src/helpers/sync/ids");
const { sha256 } = require("../../../src/helpers/sync/canonicalJson");
const { FakeServer } = require("../fakeServer");
const {
  ATTACHMENTS_SCHEMA_VERSION,
  recordNoteAttachments,
  readAttachment,
  attachmentStatus,
  downloadPending,
  collectGarbage,
  purgeMovedAttachments,
  TUS_CHUNK,
} = require("../../../src/helpers/sync/attachments");

function mac(t, server, options = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "samma-images-"));
  const binding = {
    library_id: server.libraryId,
    instance_id: server.instanceId,
    device_id: uuidv4(),
  };
  const transport = server.transport({ deviceId: binding.device_id });
  const directory = path.join(home, "files");
  const client = { transport, epoch: 1, binding, directory, home };
  client.open = () => {
    userData = home;
    client.db?.db.close();
    client.db = new DatabaseManager();
    client.sql = client.db.db;
    client.engine = createSyncEngine({
      db: client.db,
      transport,
      binding,
      attachmentDirectory: directory,
      ...options,
    });
  };
  client.open();
  t.after(() => {
    client.sql.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  return client;
}
const images = [1, 2, 3].map((i) => ({
  ref: "tutorial-assets/shot-" + i + ".png",
  bytes: Buffer.from("image-" + i),
  mime: "image/png",
}));
function publish(a, attachments = images) {
  const id = uuidv4();
  const noteId = Number(
    a.sql
      .prepare("INSERT INTO notes(title,content,client_note_id,space_id) VALUES (?,?,?,?)")
      .run(
        "Tutorial",
        attachments.map((image) => "![](" + image.ref + ")").join("\n"),
        id,
        a.db.getPrivateSpaceId()
      ).lastInsertRowid
  );
  recordNoteAttachments(a.db, { noteId, attachments });
  return { id, noteId };
}
const quiet = async (a) => assert.equal((await a.engine.syncUntilQuiet()).status, "quiet");
const read = (a, noteId, image = images[0]) => readAttachment({ ...a, noteId, ref: image.ref });

test("opening a bound sync v10 installs both ledgers without changing user_version or losing chat edits", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server);
  const chat = a.db.createAgentConversation("Before upgrade");
  const message = a.db.addAgentMessage(chat.id, "user", "Pending");
  a.sql.exec(`
    DROP TRIGGER sync_note_files_INSERT;
    DROP TRIGGER sync_note_files_UPDATE;
    DROP TRIGGER sync_detach_note_files;
    DROP TRIGGER sync_attachment_move;
    DROP TRIGGER sync_attachment_unbind;
    DROP TRIGGER sync_attachment_rebind;
    DROP TABLE sync_note_attachments;
    DROP TABLE sync_attachments;
  `);
  a.sql
    .prepare("UPDATE sync_meta SET version=10,schema_cookie=?")
    .run(a.sql.pragma("schema_version", { simple: true }));
  const userVersion = a.sql.pragma("user_version", { simple: true });
  a.open();
  assert.equal(a.sql.prepare("SELECT version FROM sync_meta").get().version, 11);
  assert.equal(a.sql.pragma("user_version", { simple: true }), userVersion);
  const { noteId } = publish(a, [images[0]]);
  await quiet(a);
  assert.equal(server.items.get(message.client_message_id).fields.content, "Pending");
  assert.equal(server.objects.size, 1);
  a.db.deleteNote(noteId);
  await quiet(a);
  assert.equal(
    [...server.items.values()].find((item) => item.entity === "attachment").deleted,
    true
  );
});

test("attachment transfer waits for the advertised schema and resumes the frozen request", async (t) => {
  const server = new FakeServer({ schemaVersion: ATTACHMENTS_SCHEMA_VERSION - 1 });
  const a = mac(t, server);
  publish(a, [images[0]]);
  assert.equal((await a.engine.pushOnce()).status, "upgrade_needed");
  assert.deepEqual(
    server.calls.map((c) => c.method),
    ["hello"]
  );
  server.schemaVersion = ATTACHMENTS_SCHEMA_VERSION;
  await quiet(a);
  assert.equal(server.objects.size, 1);
  assert.equal(server.items.size, 2);
});

test("A stores all three images before push, B pulls with paging and reads by ref on demand", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server),
    b = mac(t, server, { maxPullItems: 1, maxAttachmentBytes: 8 * 1048576 });
  const { id } = publish(a);
  assert.deepEqual(attachmentStatus(a.db).pendingUpload, [
    { noteId: id, count: 3, originDevice: a.binding.device_id },
  ]);
  await quiet(a);
  const calls = server.calls.map((c) => c.method);
  assert.equal(calls.filter((c) => c === "attachmentStored").length, 3);
  assert.ok(calls.lastIndexOf("attachmentStored") < calls.indexOf("push"));
  assert.equal(server.items.size, 4);
  assert.equal(
    server.items.get(uuidv5(server.libraryId, id + ":" + images[0].ref)).fields.note,
    id
  );
  assert.deepEqual(attachmentStatus(a.db).pendingUpload, []);
  while ((await b.engine.pullOnce()).more) {
    /* paged */
  }
  assert.equal(
    server.calls.some((c) => c.method === "getAttachment"),
    false
  );
  assert.deepEqual(attachmentStatus(b.db).missing, []);
  const local = b.sql.prepare("SELECT id FROM notes WHERE client_note_id=?").get(id);
  assert.deepEqual(await read(b, local.id), images[0].bytes);
  assert.deepEqual(await read(b, id), images[0].bytes);
  const target = path.join(b.directory, server.libraryId, sha256(images[0].bytes));
  assert.equal(fs.statSync(target).mode & 0o777, 0o600);
  assert.equal(server.calls.filter((c) => c.method === "getAttachment").length, 1);
  assert.deepEqual(await downloadPending({ ...b, maxBytes: images[1].bytes.length }), {
    status: "ok",
    downloaded: images[1].bytes.length,
    more: true,
  });
  await quiet(b);
  assert.equal(server.calls.filter((c) => c.method === "getAttachment").length, 3);
  assert.equal(server.calls.filter((c) => c.method === "push").length, 1);
});
test("a killed PATCH resumes the same URL at the server offset after SQLite reopen", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server);
  const bytes = Buffer.alloc(TUS_CHUNK + 100, 42);
  publish(a, [{ ...images[0], bytes }]);
  const patch = a.transport.patchAttachmentUpload;
  a.transport.patchAttachmentUpload = async (args) => {
    if (args.offset) server.injectFault("drop_request", "patchAttachmentUpload");
    return patch(args);
  };
  assert.equal((await a.engine.pushOnce()).status, "network");
  const row = a.sql.prepare("SELECT * FROM sync_attachments").get();
  assert.ok(row.upload_url);
  assert.equal(row.upload_offset, TUS_CHUNK);
  a.transport.patchAttachmentUpload = patch;
  a.open();
  await quiet(a);
  assert.equal(server.calls.filter((c) => c.method === "createAttachmentUpload").length, 1);
  assert.equal(
    server.calls.find((c) => c.method === "headAttachmentUpload").args[0].url,
    row.upload_url
  );
  assert.equal(
    server.calls.findLast((c) => c.method === "patchAttachmentUpload").args[0].offset,
    TUS_CHUNK
  );
  assert.deepEqual(server.objects.get(sha256(bytes)), bytes);
});
test("same-size tampering and truncation fail closed, with no published temp file", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server),
    b = mac(t, server);
  const { id } = publish(a, [images[0]]);
  await quiet(a);
  await b.engine.pullOnce();
  const hash = sha256(images[0].bytes);
  for (const [bytes, error] of [
    [Buffer.from("image-X"), "attachment_hash_mismatch"],
    [Buffer.alloc(1), "attachment_size_mismatch"],
  ]) {
    server.objects.set(hash, bytes);
    assert.equal(await read(b, id), null);
    assert.equal(attachmentStatus(b.db).missing[0].error, error);
    assert.equal(fs.existsSync(path.join(b.directory, server.libraryId, hash)), false);
  }
  server.objects.set(hash, images[0].bytes);
  assert.deepEqual(await read(b, id), images[0].bytes);
  assert.deepEqual(attachmentStatus(b.db).missing, []);
});
for (const code of ["library_full", "413", "429"])
  test("hold " + code + " through restart, still push text", async (t) => {
    const server = new FakeServer({ attachmentByteLimit: code === "library_full" ? 1 : Infinity });
    const a = mac(t, server);
    if (code !== "library_full")
      a.transport.createAttachmentUpload = async () => ({ status: code });
    const { id } = publish(a, [images[0]]);
    for (let i = 0; i < 2; i++) {
      const result = await a.engine.syncUntilQuiet();
      assert.equal(result.status, code === "library_full" ? "library_full" : "outbound_held");
      assert.equal(attachmentStatus(a.db).quota.code, code);
      assert.equal(attachmentStatus(a.db).pendingUpload.length, 1);
      assert.equal(server.items.get(id).fields.title, "Tutorial");
      assert.equal(server.calls.filter((c) => c.method === "attachmentReserve").length, 1);
      a.open();
    }
  });
for (const code of ["library_full", "429"])
  test("hold " + code + " expires and the image uploads once there is room", async (t) => {
    const server = new FakeServer({ attachmentByteLimit: code === "library_full" ? 1 : Infinity });
    const a = mac(t, server);
    const create = a.transport.createAttachmentUpload;
    if (code === "429") a.transport.createAttachmentUpload = async () => ({ status: code });
    publish(a, [images[0]]);
    await a.engine.syncUntilQuiet();
    assert.equal(attachmentStatus(a.db).quota.code, code);
    // Still inside the window: no new reservation.
    await a.engine.syncUntilQuiet();
    assert.equal(server.calls.filter((c) => c.method === "attachmentReserve").length, 1);
    if (code === "library_full") server.attachmentByteLimit = Infinity;
    else a.transport.createAttachmentUpload = create;
    a.db.db.prepare("UPDATE sync_attachments SET updated_at=datetime('now','-2 hours')").run();
    const result = await a.engine.syncUntilQuiet();
    assert.equal(result.status, "quiet");
    assert.equal(attachmentStatus(a.db).quota, null);
    assert.equal(attachmentStatus(a.db).pendingUpload.length, 0);
  });

test("409 confirms an existing object and a missing-object rejection forces a fresh upload", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server);
  const hash = sha256(images[0].bytes);
  server.objects.set(hash, images[0].bytes);
  const { noteId } = publish(a, [images[0]]);
  await quiet(a);
  assert.equal(server.calls.filter((c) => c.method === "patchAttachmentUpload").length, 0);
  assert.equal(server.attachments.get(hash).state, "stored");
  server.objects.delete(hash);
  recordNoteAttachments(a.db, {
    noteId,
    attachments: [images[0], { ...images[0], ref: "second" }],
  });
  await quiet(a);
  assert.deepEqual(server.objects.get(hash), images[0].bytes);
  assert.equal(server.calls.filter((c) => c.method === "attachmentStored").length, 2);
  assert.equal(server.items.size, 3);
});
test("deleting refs and notes journals tombstones; GC rechecks live, reintroduced and unpushed refs", async (t) => {
  let time = Date.now();
  const server = new FakeServer({ now: () => new Date(time).toISOString() });
  const a = mac(t, server);
  const { noteId } = publish(a, [images[0]]);
  const hash = sha256(images[0].bytes);
  await quiet(a);
  assert.equal((await collectGarbage(a)).deleted, 0);
  const change = (attachments) => recordNoteAttachments(a.db, { noteId, attachments });
  change([]);
  await quiet(a);
  assert.ok([...server.items.values()].find((item) => item.entity === "attachment").deleted);
  await collectGarbage(a);
  time += 6 * 86400000;
  assert.equal((await collectGarbage({ ...a, graceSeconds: 0 })).deleted, 0);
  change([images[0]]);
  await quiet(a);
  time += 2 * 86400000;
  assert.equal((await collectGarbage(a)).deleted, 0);
  assert.equal(server.attachments.get(hash).unreferencedSince, null);
  change([]);
  await quiet(a);
  await collectGarbage(a);
  time += 8 * 86400000;
  change([images[0]]);
  assert.deepEqual(server.attachmentGc({ epoch: 1 }).deletable, [hash]);
  assert.equal((await collectGarbage(a)).deleted, 0);
  assert.equal(server.calls.filter((c) => c.method === "deleteAttachment").length, 0);
  await quiet(a);
  a.sql.prepare("DELETE FROM notes WHERE id=?").run(noteId);
  await quiet(a);
  assert.ok([...server.items.values()].every((item) => item.deleted));
  await collectGarbage(a);
  time += 8 * 86400000;
  assert.equal((await collectGarbage(a)).deleted, 1);
  assert.equal(server.objects.size, 0);
  assert.equal(server.attachments.size, 0);
});
test("removed sessions and cross-library paths cannot read or mutate Storage", async () => {
  const server = new FakeServer();
  const deviceId = uuidv4(),
    sessionId = uuidv4();
  const transport = server.transport({ deviceId, sessionId });
  const bytes = images[0].bytes;
  const args = {
    epoch: 1,
    hash: sha256(bytes),
    size: bytes.length,
    mime: "image/png",
    libraryId: server.libraryId,
  };
  assert.equal((await transport.createAttachmentUpload(args)).status, "storage_refused");
  assert.equal((await transport.attachmentReserve(args)).state, "reserved");
  for (const override of [
    { bucket: "other" },
    { libraryId: uuidv4() },
    { hash: "../" + args.hash },
    { upsert: true },
  ])
    assert.equal(
      (await transport.createAttachmentUpload({ ...args, ...override })).status,
      "storage_refused"
    );
  const { url } = await transport.createAttachmentUpload(args);
  assert.equal((await transport.patchAttachmentUpload({ url, offset: 0, bytes })).status, "ok");
  await transport.attachmentStored(args);
  assert.equal(server.attachmentAccess(args, "update"), false);
  assert.equal((await transport.createAttachmentUpload(args)).status, "storage_refused");
  assert.equal(
    (await transport.getAttachment({ ...args, libraryId: uuidv4() })).status,
    "storage_refused"
  );
  assert.equal((await transport.deleteAttachment(args)).status, "storage_refused");
  await assert.rejects(server.transport({ deviceId, sessionId: uuidv4() }).getAttachment(args), {
    code: "42501",
  });
  server.revokedSessions.add(sessionId);
  await assert.rejects(transport.getAttachment(args), { code: "42501" });
  server.removedDevices.add(deviceId);
  await assert.rejects(server.transport({ deviceId }).attachmentInventory(args), { code: "42501" });
  assert.equal((await server.transport().getAttachment(args)).status, "ok");
});
test("binding generation fences a late download, rebind cannot reuse old cache", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server),
    b = mac(t, server);
  const { id } = publish(a, [images[0]]);
  await quiet(a);
  await b.engine.pullOnce();
  const get = b.transport.getAttachment;
  b.transport.getAttachment = async (args) => {
    const result = await get(args);
    b.sql.exec("UPDATE sync_binding SET state='suspended'; UPDATE sync_binding SET state='active'");
    return result;
  };
  await assert.rejects(read(b, id), { code: "binding_changed" });
  assert.equal(fs.existsSync(b.directory), false);
  a.sql.exec("DELETE FROM sync_binding");
  assert.equal(a.sql.prepare("SELECT * FROM sync_attachments").get(), undefined);
  assert.equal(await read(a, id), null);
});
const { payloads, attachment, blob, payloadDigest } = require("../../../src/helpers/sync/payloads");
const {
  exportLibrary,
  previewRestore,
  restoreExport,
} = require("../../../src/helpers/sync/export");
test("export contains only cached files, full inventory, and restore queues verified bytes before push", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server),
    b = mac(t, server);
  const { id } = publish(a);
  a.sql.prepare("UPDATE notes SET content=? WHERE client_note_id=?").run("a".repeat(70000), id);
  await quiet(a);
  await b.engine.pullOnce();
  await read(b, id);
  const partial = path.join(b.home, "partial");
  exportLibrary({ db: b.db, directory: partial });
  assert.equal(previewRestore({ directory: partial }).counts.missingAttachments, 2);
  assert.deepEqual(fs.readdirSync(path.join(partial, "attachments")), [sha256(images[0].bytes)]);
  const directory = path.join(a.home, "complete");
  exportLibrary({ db: a.db, directory });
  const dest = new FakeServer({ libraryId: uuidv4() });
  const c = mac(t, dest);
  const restored = await restoreExport({ db: c.db, transport: c.transport, directory });
  assert.equal(restored.attachments, 3);
  await quiet(c);
  assert.equal(dest.items.size, 4);
  assert.equal(dest.objects.size, 3);
  assert.equal(dest.blobs.size, 1);
  for (const image of images) assert.deepEqual(await read(c, id, image), image.bytes);
  assert.deepEqual(await attachment.digest(a), await attachment.digest(c));
  const [entry] = await Array.fromAsync(blob.list(a));
  assert.deepEqual(
    await blob.read({ ...a, key: entry.key }),
    blob.local({ db: a.db, key: entry.key })
  );
  fs.writeFileSync(path.join(directory, "attachments", sha256(images[0].bytes)), "tampered");
  assert.throws(() => previewRestore({ directory }), /export_hash_mismatch/);
});
test("move payloads copy to frozen importing targets and purge resumes after delete without push", async () => {
  assert.deepEqual(
    payloads.filter((k) => k.movable),
    [attachment]
  );
  const server = new FakeServer(),
    target = new FakeServer({ libraryId: uuidv4() });
  const source = { transport: server.transport(), epoch: 1, limit: 1 };
  const dest = { transport: target.transport(), epoch: 1 };
  for (const { bytes, mime } of images) {
    const key = sha256(bytes);
    await attachment.write({
      ...source,
      entry: { key, hash: key, size: bytes.length, mime },
      bytes,
    });
  }
  server.state = "frozen";
  target.state = "frozen";
  target.moveTargetImporting = true;
  const entries = await Array.fromAsync(attachment.list(source));
  assert.equal(entries.length, 3);
  for (const entry of entries) {
    const bytes = await attachment.read({ ...source, key: entry.key });
    await attachment.write({ ...dest, entry, bytes });
  }
  assert.equal(
    target.calls.some((c) => c.method === "push"),
    false
  );
  const digest = await attachment.digest(source);
  assert.equal(digest.allStored, true);
  assert.deepEqual(await attachment.digest(dest), digest);
  assert.deepEqual(payloadDigest(entries.reverse()), digest);
  target.attachments.get(entries[0].key).state = "reserved";
  assert.deepEqual(await attachment.digest(dest), { ...digest, allStored: false });
  assert.equal((await purgeMovedAttachments(source)).status, "not_moved");
  server.state = "moved";
  server.injectFault("lose_reply", "deleteAttachment");
  await assert.rejects(purgeMovedAttachments(source), { code: "network" });
  assert.equal((await purgeMovedAttachments(source)).deleted, 3);
  assert.equal((await purgeMovedAttachments(source)).deleted, 0);
  assert.equal(server.attachments.size, 0);
  assert.equal(server.objects.size, 0);
});

test("file paths are local inputs only, and user deletion during an unacknowledged upload survives restart", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server);
  const source = path.join(a.home, "input.png");
  fs.writeFileSync(source, images[0].bytes);
  const image = { ref: images[0].ref, path: source, mime: "image/png" };
  const { id } = publish(a, [image]);
  const cacheDir = a.directory;
  recordNoteAttachments(a.sql, { noteId: id, cacheDir, attachments: [image] });
  fs.unlinkSync(source);
  assert.deepEqual(await read(a, id), images[0].bytes);
  server.injectFault("lose_reply", "push");
  assert.equal((await a.engine.pushOnce()).status, "network");
  assert.ok(!JSON.stringify([...server.items]).includes(source));
  a.sql.prepare("UPDATE notes SET deleted_at=CURRENT_TIMESTAMP WHERE client_note_id=?").run(id);
  a.open();
  await quiet(a);
  assert.ok([...server.items.values()].every((item) => item.deleted));
});

test("an account switch after TUS creation prevents checkpointing and sending file bytes", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server);
  publish(a, [images[0]]);
  const create = a.transport.createAttachmentUpload;
  a.transport.createAttachmentUpload = async (args) => {
    const created = await create(args);
    a.sql.exec("UPDATE sync_binding SET state='suspended'");
    return created;
  };
  assert.equal((await a.engine.pushOnce()).status, "suspended");
  assert.equal(a.sql.prepare("SELECT upload_url FROM sync_attachments").get().upload_url, null);
  assert.equal(
    server.calls.some((c) => c.method === "patchAttachmentUpload"),
    false
  );
  assert.equal(server.items.size, 0);
});

test("a missing export file holds just its manifest until the original bytes are supplied", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server),
    b = mac(t, server);
  const { id } = publish(a, [images[0]]);
  await quiet(a);
  await quiet(b);
  const directory = path.join(b.home, "partial");
  exportLibrary({ db: b.db, directory });
  const target = new FakeServer({ libraryId: uuidv4() });
  const c = mac(t, target);
  await restoreExport({ db: c.db, transport: c.transport, directory });
  assert.equal((await c.engine.syncUntilQuiet()).status, "outbound_held");
  assert.equal(target.items.size, 1);
  assert.equal(target.objects.size, 0);
  recordNoteAttachments(c.sql, { noteId: id, cacheDir: c.directory, attachments: [images[0]] });
  await quiet(c);
  assert.equal(target.items.size, 2);
  assert.equal(target.objects.size, 1);
});

test("a move keeps pending bytes but never resumes the source project's TUS URL", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server);
  const { id } = publish(a, [images[0]]);
  server.injectFault("drop_request", "patchAttachmentUpload");
  assert.equal((await a.engine.pushOnce()).status, "network");
  assert.ok(a.sql.prepare("SELECT upload_url FROM sync_attachments").get().upload_url);
  server.instanceId = uuidv4();
  a.sql.prepare("UPDATE sync_binding SET instance_id=?").run(server.instanceId);
  assert.equal(a.sql.prepare("SELECT upload_url FROM sync_attachments").get().upload_url, null);
  assert.deepEqual(await read(a, id), images[0].bytes);
  await quiet(a);
  assert.equal(server.calls.filter((call) => call.method === "headAttachmentUpload").length, 0);
  assert.deepEqual(server.objects.get(sha256(images[0].bytes)), images[0].bytes);
});

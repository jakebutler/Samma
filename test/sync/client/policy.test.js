const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { createDb } = require("../../helpers/harness/db");
const { FakeServer } = require("../fakeServer");
const { createSyncEngine } = require("../../../src/helpers/sync/engine");
const { createSyncService } = require("../../../src/helpers/sync/service");
const { uuidv5 } = require("../../../src/helpers/sync/ids");
const { detachLocal } = require("../../../src/helpers/sync/journal");

const off = { dictation_history: false };
const on = { dictation_history: true };

function mac(t, server, options = {}) {
  const db = createDb(t);
  if (!db) return;
  const binding = {
    library_id: server.libraryId,
    instance_id: server.instanceId,
    device_id: randomUUID(),
    backend: { mode: "cloud", migrationVersion: 10 },
  };
  const transport = server.transport({ deviceId: binding.device_id });
  const open = () => createSyncEngine({ db, transport, ...options, binding });
  const engine = open();
  const purge = () =>
    engine.purgeHistory({
      deviceId: binding.device_id,
      policyRev: engine.status().binding.policy_rev,
    });
  return { db, binding, engine, transport, open, purge };
}
function serviceFor(t, mac) {
  const service = createSyncService({
    database: mac.db,
    notify() {},
    makeTransport: () => mac.transport,
    secretCrypto: { encrypt: Buffer.from, decrypt: (b) => ({ value: b.toString() }) },
    writerIdStore: new Map(),
  });
  t.after(() => service.close());
  return service;
}
const liveHistory = (server) =>
  [...server.items.values()].filter((r) => r.entity === "dictation" && !r.deleted);
const pushes = (server) => server.calls.filter((c) => c.method === "push").map((c) => c.args[0]);
async function quiet(engine) {
  assert.equal((await engine.syncUntilQuiet()).status, "quiet");
}

test("history defaults on, pauses new edits even across restart, still pulls and releases only history", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server);
  if (!a) return;
  const b = mac(t, server);
  a.db.saveTranscription("existing");
  await quiet(a.engine);
  assert.equal(liveHistory(server).length, 1);
  await a.engine.setPolicy(off);
  await quiet(b.engine);
  assert.equal(b.db.getTranscriptions()[0].text, "existing");
  const item = b.db.saveTranscription("waiting").transcription;
  b.db.db.prepare("UPDATE transcriptions SET text='edited' WHERE id=?").run(item.id);
  b.db.saveNote("send me", "");
  b.db.setDictionary(["word"]);
  const reopened = b.open();
  await quiet(reopened);
  assert.equal(reopened.status().policyPaused, 1);
  assert.deepEqual(reopened.status().heldReasons, { policy_paused: 1 });
  assert.deepEqual(
    pushes(server)
      .at(-1)
      .items.map((i) => i.entity)
      .sort(),
    ["dictionary_word", "folder", "note"]
  );
  assert.equal(liveHistory(server).length, 1);
  await a.engine.setPolicy(on);
  await quiet(reopened);
  assert.deepEqual(
    pushes(server)
      .at(-1)
      .items.map((i) => i.entity),
    ["dictation"]
  );
  assert.equal(server.items.get(item.client_transcription_id).fields.text, "edited");
  assert.equal(reopened.status().policyPaused, 0);
});

test("an off hello retires an ambiguous mixed batch before retrying unrelated changes", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server);
  if (!a) return;
  const b = mac(t, server);
  a.db.saveTranscription("waiting");
  a.db.saveNote("send me", "");
  server.injectFault("drop_request");
  assert.equal((await a.engine.pushOnce()).status, "network");
  await b.engine.setPolicy(off);
  await quiet(a.open());
  assert.equal(liveHistory(server).length, 0);
  assert.equal(pushes(server).length, 2);
  assert.deepEqual(
    pushes(server)[1].items.map((i) => i.entity),
    ["folder", "note"]
  );
  assert.notEqual(pushes(server)[0].writerId, pushes(server)[1].writerId);
});

test("purge pulls all pages, resumes after a lost receipt, keeps both Macs and re-enrols before peer copies", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server, { maxPullItems: 1 });
  if (!a) return;
  const b = mac(t, server);
  const c = mac(t, server);
  const original = a.db.saveTranscription("first").transcription;
  a.db.saveNote("unrelated", "");
  await quiet(a.engine);
  await quiet(b.engine);
  await quiet(c.engine);
  b.db.saveTranscription("second");
  b.db.saveTranscription("third");
  await quiet(b.engine);
  await a.engine.setPolicy(off);
  await quiet(b.engine);
  const waiting = b.db.saveTranscription("waiting").transcription;
  assert.equal((await a.purge()).status, "ok");
  server.injectFault("drop_request", "pull");
  assert.equal((await a.engine.syncUntilQuiet()).status, "network");
  assert.equal(liveHistory(server).length, 3);
  server.injectFault("lose_reply");
  assert.equal((await a.open().syncUntilQuiet()).status, "network");
  assert.equal(liveHistory(server).length, 0);
  await quiet(a.open());
  const requests = pushes(server);
  assert.deepEqual(requests.at(-1), requests.at(-2));
  assert.equal(requests.at(-1).items.length, 3);
  for (const item of requests.at(-1).items) {
    assert.equal(item.op, "delete");
    assert.equal(item.entity, "dictation");
    assert.equal(item.origin.reason, "library_purge");
    assert.equal(item.origin.device_id, a.binding.device_id);
    assert.ok(item.origin.client_time);
  }
  await quiet(b.engine);
  assert.equal(a.db.getTranscriptions().length, 3);
  assert.equal(b.db.getTranscriptions().length, 4);
  assert.equal(b.engine.status().policyPaused, 1);
  for (const m of [a, b]) {
    assert.equal(
      m.db.db
        .prepare("SELECT count(*) n FROM sync_evicted WHERE entity='dictation' AND action='detach'")
        .get().n,
      3
    );
  }
  await a.engine.setPolicy(on);
  await quiet(a.engine);
  const next = uuidv5(server.libraryId, "reentry:" + original.client_transcription_id);
  assert.equal(server.items.get(next).fields.text, "first");
  // Pull the peer's create before B makes any push. C missed the whole pause.
  for (const m of [b, c]) {
    assert.equal((await m.engine.pullOnce()).status, "ok");
    assert.equal(m.db.getTranscriptions().filter((r) => r.text === "first").length, 1);
    assert.equal(
      m.db.db
        .prepare(
          "SELECT item_id FROM sync_membership m JOIN transcriptions r ON m.local_id=r.id WHERE m.entity='dictation' AND r.text='first'"
        )
        .get().item_id,
      next
    );
    await quiet(m.engine);
  }
  await quiet(a.engine);
  assert.equal(server.items.get(waiting.client_transcription_id).fields.text, "waiting");
  assert.equal(liveHistory(server).length, 4);
  assert.equal(a.db.getTranscriptions().length, 4);
  assert.equal(b.db.getTranscriptions().length, 4);
  assert.equal(
    [...server.items.values()].filter((i) => !i.deleted && i.entity === "note").length,
    1
  );
});

test("purge includes detached shadows and never uploads a local-only dictation", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server);
  if (!a) return;
  const item = a.db.saveTranscription("detached").transcription;
  await quiet(a.engine);
  await a.engine.setPolicy(off);
  detachLocal(a.db.db, "dictation", item.client_transcription_id);
  a.db.saveTranscription("local only");
  await a.purge();
  await quiet(a.engine);
  assert.equal(server.items.size, 1);
  assert.ok(server.items.get(item.client_transcription_id).deleted);
  await a.engine.setPolicy(on);
  await quiet(a.engine);
  assert.equal(liveHistory(server).length, 2);
  assert.equal(a.db.getTranscriptions().length, 2);
});

test("service retries a CAS conflict once, preserves other keys and reports pauses outside errors", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server);
  if (!a) return;
  const service = serviceFor(t, a);
  const sync = await service.syncNow();
  assert.equal(sync.library.dictationHistory, true);
  const peer = randomUUID();
  const requests = () => server.calls.filter((c) => c.method === "setPolicy").map((c) => c.args[0]);
  server.setPolicy({ epoch: 1, expectedRev: 0, policy: { another: false } }, peer);
  const status = await service.setPolicy(off);
  assert.equal(status.library.dictationHistory, false);
  assert.equal(status.library.policyRev, 2);
  assert.deepEqual(
    requests().map((r) => r.expectedRev),
    [0, 1]
  );
  assert.deepEqual(requests()[1].policy, { ...off, another: false });
  a.db.saveTranscription("waiting");
  const paused = await service.syncNow();
  assert.equal(paused.policyPaused, 1);
  assert.equal(paused.pending, 0);
  assert.equal(paused.held, 0);
  assert.deepEqual(paused.heldReasons, {});
  assert.equal(paused.state, "idle");
  await assert.rejects(
    service.purgeHistory({ deviceId: a.binding.device_id, policyRev: 1 }),
    /conflict/
  );
  await service.purgeHistory({ deviceId: a.binding.device_id, policyRev: 2 });
  await service.syncNow();
  server.setPolicy({ epoch: 1, expectedRev: 2, policy: on }, peer);
  const already = await service.setPolicy(on);
  assert.equal(already.library.dictationHistory, true);
  assert.equal(requests().length, 3);
  // Two competing writes, including one between the first CAS and the retry.
  server.setPolicy({ epoch: 1, expectedRev: 3, policy: { another: false } }, peer);
  const cas = server.setPolicy.bind(server);
  t.mock.method(server, "setPolicy", (...args) => {
    const result = cas(...args);
    if (server.policyRev === 4) cas({ epoch: 1, expectedRev: 4, policy: on }, peer);
    return result;
  });
  await assert.rejects(service.setPolicy(off), /conflict/);
  assert.equal(requests().length, 5);
  assert.equal(service.status().library.policyRev, 5);
});

test("a schema 9 hello blocks only a policy action", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server);
  if (!a) return;
  const hello = a.transport.hello;
  a.transport.hello = async (...args) => {
    const response = await hello(...args);
    delete response.policy;
    delete response.policy_rev;
    return { ...response, schema_version: 9 };
  };
  const service = serviceFor(t, a);
  await assert.rejects(service.setPolicy(off), /upgrade_needed/);
  a.db.saveTranscription("still syncing");
  const status = await service.syncNow();
  assert.equal(status.state, "idle");
  assert.equal(status.reason, null);
  assert.equal(liveHistory(server).length, 1);
});

test("a large purge resumes between ordinary batches without publishing gap edits", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server);
  if (!a) return;
  a.db.db.transaction(() => {
    for (let i = 0; i < 201; i++) a.db.saveTranscription("spoken " + i);
  })();
  await quiet(a.engine);
  await a.engine.setPolicy(off);
  await a.purge();
  await a.engine.pullOnce();
  assert.equal((await a.engine.pushOnce()).results.length, 200);
  a.db.saveTranscription("during purge");
  assert.equal(liveHistory(server).length, 1);
  const restarted = a.open();
  await quiet(restarted);
  assert.equal(liveHistory(server).length, 0);
  assert.equal(restarted.status().policyPaused, 1);
  assert.equal(restarted.status().purgingHistory, false);
  assert.equal(
    a.db.db.prepare("SELECT COUNT(*) n FROM transcriptions WHERE deleted_at IS NULL").get().n,
    202
  );
  assert.deepEqual(
    pushes(server)
      .slice(-2)
      .map((p) => p.items.length),
    [200, 1]
  );
});

test("v6 upgrade keeps an existing dirty dictation and applies the first policy before freezing", async (t) => {
  const server = new FakeServer();
  server.policy = off;
  const a = mac(t, server);
  if (!a) return;
  a.db.saveTranscription("pending at upgrade");
  a.db.db.exec(`DROP TRIGGER sync_pause_history;
    DROP TRIGGER sync_detach_local;
    ALTER TABLE sync_dirty DROP COLUMN purge;
    ALTER TABLE sync_binding DROP COLUMN policy_rev;
    ALTER TABLE sync_binding DROP COLUMN policy;
    ALTER TABLE sync_binding DROP COLUMN purge_history;
    UPDATE sync_meta SET version=6;`);
  const upgraded = a.open();
  await quiet(upgraded);
  assert.equal(upgraded.status().policyPaused, 1);
  assert.equal(pushes(server).length, 0);
  assert.equal(upgraded.status().binding.policy_rev, 0);
  await upgraded.setPolicy(on);
  await quiet(upgraded);
  assert.equal(liveHistory(server).length, 1);
});

test("a held edit that hits a purge on push re-enters before its peer's new copy arrives", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server);
  if (!a) return;
  const b = mac(t, server);
  const original = a.db.saveTranscription("shared").transcription.client_transcription_id;
  await quiet(a.engine);
  await quiet(b.engine);
  await a.engine.setPolicy(off);
  await quiet(b.engine);
  b.db.db.exec("UPDATE transcriptions SET text='offline edit'");
  await a.purge();
  await quiet(a.engine);
  await a.engine.setPolicy(on);
  await quiet(a.engine);
  // syncUntilQuiet pushes B's held edit before its first pull.
  await quiet(b.engine);
  assert.equal(b.db.getTranscriptions().length, 1);
  const successor = uuidv5(server.libraryId, "reentry:" + original);
  assert.equal(
    b.db.db.prepare("SELECT item_id FROM sync_membership WHERE entity='dictation'").get().item_id,
    successor
  );
  assert.equal(liveHistory(server).length, 1);
});

test("a purge waits for the last dictation blob before queuing the delete", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server);
  if (!a) return;
  const b = mac(t, server, { maxBlobBytes: 1048576 });
  const text = "spoken ".repeat(175000);
  a.db.saveTranscription(text);
  await quiet(a.engine);
  await b.engine.setPolicy(off);
  await b.purge();
  assert.equal((await b.engine.pullOnce()).blobs.more, true);
  assert.equal((await b.engine.pushOnce()).status, "quiet");
  await quiet(b.open());
  assert.equal(liveHistory(server).length, 0);
  assert.equal(b.db.getTranscriptions()[0].text.length, text.length);
});

test("local retention during a queued purge cannot cancel the library delete", async (t) => {
  const server = new FakeServer();
  const a = mac(t, server);
  if (!a) return;
  const id = a.db.saveTranscription("local retention").transcription.client_transcription_id;
  await quiet(a.engine);
  await a.engine.setPolicy(off);
  await a.purge();
  await a.engine.pullOnce();
  detachLocal(a.db.db, "dictation", id);
  await quiet(a.open());
  assert.equal(liveHistory(server).length, 0);
});

test("Postgres delivers purge origins and both Macs converge on the next identity", async (t) => {
  const pg = await require("../harness/pgCluster").startPgCluster(t);
  if (!pg) return;
  const libraryId = await pg.createLibrary();
  async function connect() {
    const db = createDb(t);
    if (!db) return;
    const { transport } = await pg.enrol(libraryId);
    const binding = await transport.hello(1, {});
    const engine = createSyncEngine({ db, binding, transport });
    return { db, engine, binding };
  }
  const a = await connect();
  if (!a) return;
  const b = await connect();
  const id = a.db.saveTranscription("from A").transcription.client_transcription_id;
  await quiet(a.engine);
  await quiet(b.engine);
  const paused = await a.engine.setPolicy(off);
  assert.equal(paused.status, "ok");
  await a.engine.purgeHistory({ deviceId: a.binding.device_id, policyRev: paused.policy_rev });
  await quiet(a.engine);
  await quiet(b.engine);
  for (const m of [a, b]) {
    assert.equal(m.db.getTranscriptions().length, 1);
    assert.equal(
      m.db.db.prepare("SELECT COUNT(*) AS n FROM sync_membership WHERE entity='dictation'").get().n,
      0
    );
  }
  await b.engine.setPolicy(on);
  await quiet(b.engine);
  await quiet(a.engine);
  const next = uuidv5(libraryId, "reentry:" + id);
  for (const m of [a, b]) {
    assert.equal(m.db.getTranscriptions().length, 1);
    assert.equal(
      m.db.db.prepare("SELECT item_id FROM sync_membership WHERE entity='dictation'").get().item_id,
      next
    );
  }
});

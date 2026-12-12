const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID, randomBytes } = require("node:crypto");
const { createDb } = require("../../helpers/harness/db");
const { createSyncService } = require("../../../src/helpers/sync/service");
const { createSyncEngine } = require("../../../src/helpers/sync/engine");
const { createSecretStore } = require("../../../src/helpers/sync/setup/secretStore");
const { encodePairing } = require("../../../src/helpers/sync/setup/pairing");
const { sha256, hashJson } = require("../../../src/helpers/sync/canonicalJson");
const { CHUNK_SIZE } = require("../../../src/helpers/sync/blobs");
const { FakeServer } = require("../fakeServer");

const crypto = { encrypt: (s) => Buffer.from(s), decrypt: (b) => ({ value: b.toString() }) };
function endpoint(mode) {
  const ref = randomBytes(8).toString("hex");
  const backend = {
    url: "https://" + ref + ".supabase.co",
    publishableKey: "sb_publishable_" + ref,
    mode,
    libraryName: "Library",
    migrationVersion: 10,
  };
  return { backend, ref, server: new FakeServer({ mode, libraryId: randomUUID() }) };
}
function session(server, id, name, owner) {
  server.devices.set(id, name);
  return {
    device_id: id,
    library_id: server.libraryId,
    instance_id: server.instanceId,
    epoch: server.epoch,
    owner,
  };
}
function fixture(t, src = "own", dest = "cloud", options = {}) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const source = endpoint(src),
    target = endpoint(dest);
  const cloud = dest === "cloud" ? target.backend : src === "cloud" ? source.backend : null;
  const tokens = new Map();
  const notes = [];
  const events = [];
  let marker;
  const api = {
    listOrganizations: () => [{ slug: "test" }],
    getOrganization: () => ({ plan: "free" }),
    listProjects: () => [{ ref: source.ref, status: "ACTIVE_HEALTHY" }],
    getProject: () => ({ status: "ACTIVE_HEALTHY", region: "us-east-1" }),
    createProject(data) {
      marker = data.db_sql.match(/samma-install:[a-f0-9-]+/)[0];
      return { ref: target.ref };
    },
    getAuthConfig: () => ({}),
    updateAuthConfig() {},
    getApiKeys: () => [{ api_key: target.backend.publishableKey }],
    runQuery(ref, sql) {
      if (sql.startsWith("select obj_description"))
        return [{ marker: ref === target.ref ? marker : null }];
      if (sql.startsWith("insert into samma.libraries")) {
        target.server.libraryId = sql.match(/values \('([a-f0-9-]+)'/)[1];
        assert.equal(target.server.libraryId, source.server.libraryId);
      }
      return [];
    },
  };
  function makeTransport({ url, sessions }) {
    const { server } = url === source.backend.url ? source : target;
    const token = sessions.get();
    const auth = tokens.get(token);
    if (token) assert.ok(auth?.server === server, "wrong project session");
    const id = auth?.id || randomUUID();
    const conn = server.transport({ deviceId: id, owner: auth?.owner, enrolled: false });
    const login = (owner) => {
      const value = randomUUID();
      tokens.set(value, { server, id, owner });
      sessions.set(value);
    };
    return {
      ...conn,
      server,
      requestCode() {},
      verifyCode() {
        login(true);
      },
      cloudEnroll: (name) => session(server, id, name, true),
      signup() {
        login(false);
      },
      redeem: (code, name) =>
        server.state === "active" && server.moves.size === 0
          ? session(server, id, name, false)
          : conn.redeem(code, name),
      removeDevice: (deviceId) => server.devices.delete(deviceId),
    };
  }
  function mac(name, owner = true) {
    let database = createDb(t);
    if (!database) return;
    let db = database.db;
    const id = randomUUID(),
      token = randomUUID(),
      writerIdStore = new Map();
    const binding = session(source.server, id, name, owner);
    const backend = { ...source.backend, cloudOwner: src === "cloud" && owner };
    tokens.set(token, { server: source.server, id, owner });
    createSecretStore(db, crypto)("device-session").set(token);
    createSyncEngine({
      db: database,
      binding: { ...binding, backend },
      transport: source.server.transport({ deviceId: id }),
    });
    const b = () => db.prepare("SELECT * FROM sync_binding").get();
    writerIdStore.set(db.name + ":" + require("node:fs").statSync(db.name).ino, b().writer_id);
    const result = {
      get db() {
        return db;
      },
      restart() {
        this.service.close();
        const { setUserDataDir } = require("../../helpers/harness/electronStub");
        setUserDataDir(require("node:path").dirname(db.name));
        db.close();
        database = new database.constructor();
        db = database.db;
        return this.open();
      },
      b,
      id,
      open() {
        this.service?.close();
        this.service = createSyncService({
          database,
          cloud,
          protocol: "samma",
          makeTransport,
          writerIdStore,
          secretCrypto: crypto,
          payloadKinds: [],
          purgeAttachments: null,
          createOAuth: () => ({ available: false }),
          verify: async () => {},
          management: () => api,
          promptToken: async () => "sbp_" + randomUUID(),
          notify: (ch, data) => {
            if (ch === "sync-status-changed") {
              events.push(data);
              result.checkpoint?.(data);
            }
          },
          ...options,
        });
        return this.service;
      },
      note(title, body = "Body") {
        const noteId = randomUUID();
        db.prepare("insert into notes(title,content,space_id,client_note_id) values (?,?,?,?)").run(
          title,
          body,
          b().space_id,
          noteId
        );
        notes.push(noteId);
        return noteId;
      },
      edit(noteId, body) {
        db.prepare("update notes set content=? where client_note_id=?").run(body, noteId);
      },
      frozen: () =>
        db
          .prepare(
            "SELECT writer_id,batch_no,request_hash,request_bytes FROM sync_ops WHERE state<>'done'"
          )
          .get(),
    };
    result.open();
    t.after(() => {
      result.service.close();
      if (db.open) db.close();
    });
    return result;
  }
  async function prepare(mac) {
    const svc = mac.service;
    const started = await svc.moveStart(
      dest === "own" ? { mode: dest, region: "americas" } : { mode: dest }
    );
    assert.equal(started.move.state, "preparing");
    assert.equal(started.move.canCancel, true);
    if (dest === "cloud") {
      assert.equal(started.setup, null);
      await svc.requestCloudCode("test@example.invalid");
      assert.equal((await svc.verifyCloudCode("123456")).question, "cloud_consent");
      assert.equal((await svc.moveAnswer("cloud_consent", true)).setup.question, "cloud_confirm");
    } else {
      assert.equal(started.setup.question, "organization");
      await svc.moveAnswer("organization", "test");
      await svc.moveAnswer("dictation_history", false);
      assert.equal((await svc.moveAnswer("confirm_create", true)).setup.question, "backend_care");
    }
    assert.equal(mac.b().instance_id, source.server.instanceId);
    return async () => {
      await svc.moveAnswer(dest === "cloud" ? "cloud_confirm" : "backend_care", dest === "cloud");
      return svc.syncNow();
    };
  }
  return { mac, prepare, src: source.server, dest: target.server, target, events, tokens };
}

function seed(server) {
  const bytes = randomBytes(2 * CHUNK_SIZE + 5);
  const hash = sha256(bytes);
  const chunks = [0, 1, 2].map((n) => ({
    n,
    data: bytes.subarray(n * CHUNK_SIZE, (n + 1) * CHUNK_SIZE).toString("base64"),
  }));
  assert.equal(
    server.putBlobChunks({ epoch: 1, hash, size: bytes.length, chunkCount: 3, chunks }).complete,
    true
  );
  const orphan = randomBytes(19);
  assert.equal(
    server.putBlobChunks({
      epoch: 1,
      hash: sha256(orphan),
      size: orphan.length,
      chunkCount: 1,
      chunks: [{ n: 0, data: orphan.toString("base64") }],
    }).complete,
    true
  );
  const writerId = randomUUID(),
    id = randomUUID();
  const item = {
    id,
    entity: "future",
    op: "create",
    expected: { lifecycle_rev: 0 },
    set: {
      nested: [{ label: "📝", v: null }],
      contents: { $blob: hash, size: bytes.length },
      absent: "erase",
    },
    origin: { device_id: randomUUID() },
  };
  const push = (op, batchNo) =>
    server.push({ writerId, epoch: 1, batchNo, items: [op], requestHash: hashJson([op]) });
  const rev = push(item, 1).results[0].seq;
  assert.equal(
    push(
      {
        ...item,
        op: "patch",
        expected: { lifecycle_rev: rev, fields: { absent: rev } },
        set: {},
        clear: ["absent"],
      },
      2
    ).results[0].outcome,
    "applied"
  );
  return { hash, id, bytes };
}
function content(server) {
  const snapshot = server.snapshot();
  for (const key of ["items", "changes", "blobs", "timestamps", "receipts"])
    snapshot[key].sort(([a], [b]) => String(a).localeCompare(String(b)));
  return snapshot;
}

for (const [src, dest] of [
  ["own", "cloud"],
  ["cloud", "own"],
  ["own", "own"],
])
  test(
    src +
      " to " +
      dest +
      " preserves the entire cutoff, ambiguous receipts and later offline edits",
    async (t) => {
      const f = fixture(t, src, dest);
      const a = f.mac("Mover"),
        b = f.mac("Offline", false),
        c = f.mac("Peer", false);
      if (!a) return;
      const id = a.note("Base"),
        dead = a.note("Delete");
      await a.service.syncNow();
      await b.service.syncNow();
      await c.service.syncNow();
      b.edit(id, "Committed, lost reply");
      f.src.injectFault("lose_reply");
      assert.equal((await b.service.syncNow()).state, "offline");
      const frozen = b.frozen();
      b.edit(id, "More offline typing");
      c.note("Waiting for move");
      f.src.injectFault("drop_request");
      await c.service.syncNow();
      const unsent = c.frozen();
      a.db.prepare("DELETE FROM notes WHERE client_note_id=?").run(dead);
      const future = seed(f.src);
      const page = f.src.moveExport.bind(f.src);
      f.src.moveExport = (args) => page({ ...args, limit: 1 });
      const finish = await f.prepare(a);
      const result = await finish();
      assert.equal(result.move.state, "switched", JSON.stringify(result.move));
      assert.equal(result.move.verified, true);
      assert.equal(result.move.canDeleteSource, true);
      assert.equal(result.move.canCancel, false);
      assert.deepEqual(result.move.pendingDevices, [
        { id: b.id, name: "Offline" },
        { id: c.id, name: "Peer" },
      ]);
      assert.deepEqual(result.move.progress, { copied: f.src.items.size, total: f.src.items.size });
      assert.equal(result.library.cloud, dest === "cloud");
      assert.equal(result.library.cloudOwner, dest === "cloud");
      assert.equal(f.src.state, "moved");
      assert.equal(f.dest.state, "active");
      assert.deepEqual(content(f.dest), content(f.src));
      assert.ok(
        f.dest.calls.some(
          (c) => c.method === "moveImport" && !c.args[0].items.length && c.args[0].changes.length
        )
      );
      assert.equal(f.dest.items.get(dead).deleted, true);
      assert.deepEqual(
        Buffer.concat([...f.dest.blobs.get(future.hash).chunks.values()]),
        future.bytes
      );
      assert.deepEqual(f.dest.items.get(future.id), f.src.items.get(future.id));
      assert.deepEqual(b.frozen(), frozen);
      const states = f.events.flatMap((e) => e.move?.state || []);
      for (const state of [
        "preparing",
        "frozen",
        "copying",
        "verifying",
        "activated",
        "finished",
        "switched",
      ])
        assert.ok(states.includes(state), state);
      const progress = JSON.stringify(f.events.map((e) => e.move));
      for (const value of [...f.tokens.keys(), ...Object.values(f.src.movedTo.invites)]) {
        assert.equal(progress.includes(value), false);
        assert.equal(
          JSON.stringify(a.db.prepare("select * from sync_moves").all()).includes(value),
          false
        );
      }
      await assert.rejects(a.service.moveDeleteSource(false), /confirmation_required/);
      const old = b.b();
      await b.open().syncNow();
      assert.equal(b.b().instance_id, f.dest.instanceId);
      assert.equal(b.b().writer_id, old.writer_id);
      assert.equal(b.b().epoch, f.dest.epoch);
      assert.equal(b.b().library_id, old.library_id);
      assert.notEqual(b.b().device_id, old.device_id);
      assert.equal(f.dest.items.get(id).fields.body, "More offline typing");
      const retried = f.dest.calls.find((c) => c.method === "push").args[0];
      assert.equal(retried.writerId, frozen.writer_id);
      assert.equal(retried.requestHash, frozen.request_hash);
      assert.equal(retried.batchNo, frozen.batch_no);
      assert.deepEqual(retried.items, JSON.parse(frozen.request_bytes));
      assert.deepEqual((await a.service.syncNow()).move.pendingDevices, [
        { id: c.id, name: "Peer" },
      ]);
      f.src.injectFault("lose_reply", "movePurge");
      assert.equal((await a.service.moveDeleteSource(true)).move.error, "move_unreachable");
      assert.equal((await a.open().moveDeleteSource("DELETE")).move.canDeleteSource, false);
      assert.equal(f.src.items.size, 0);
      assert.equal(f.src.receipts.size, 0);
      assert.equal(f.src.blobs.size, 0);
      assert.equal(f.src.state, "moved");
      assert.deepEqual(c.frozen(), unsent);
      await c.open().syncNow();
      assert.equal(c.b().writer_id, unsent.writer_id);
      assert.ok([...f.dest.items.values()].some((i) => i.fields.title === "Waiting for move"));
      assert.equal(c.frozen(), undefined);
      assert.equal((await a.service.moveDismiss()).move, null);
    }
  );

test("restart from every durable mover checkpoint, including a partially uploaded blob", async (t) => {
  const f = fixture(t),
    a = f.mac("Mover");
  if (!a) return;
  f.mac("Peer");
  a.note("Pending at freeze");
  seed(f.src);
  const finish = await f.prepare(a);
  const seen = new Set();
  a.checkpoint = () => {
    const row = a.db.prepare("SELECT step FROM sync_moves").get();
    if (!row) return;
    const step = JSON.parse(row.step);
    const key = step.name + ":" + (step.afterHash || "") + ":" + (step.chunk || 0);
    if (["setup", "done"].includes(step.name) || seen.has(key)) return;
    seen.add(key);
    throw new Error("quit after commit");
  };
  let go = finish;
  for (let i = 0; i < 40; i++) {
    try {
      const result = await go();
      if (result.move.state === "switched") break;
      assert.fail(JSON.stringify(result.move));
    } catch (e) {
      assert.equal(e.message, "quit after commit");
      go = a.restart().moveResume;
    }
  }
  const steps = [...seen].map((key) => key.split(":")[0]);
  assert.deepEqual(
    [...new Set(steps)],
    [
      "adopt",
      "drain",
      "freeze",
      "cutoff",
      "items",
      "receipts",
      "blobs",
      "payloads",
      "verify",
      "devices",
      "invites",
      "activate",
      "finish",
      "switch",
    ]
  );
  assert.ok(steps.filter((s) => s === "blobs").length >= 3);
  assert.equal(a.service.status().move.state, "switched");
  assert.deepEqual(content(f.dest), content(f.src));
  assert.equal(f.dest.calls.filter((c) => c.method === "moveCreateInvites").length, 1);
});

test("lost replies at every copy RPC and invite redemption replay from SQLite", async (t) => {
  const f = fixture(t),
    a = f.mac("Mover"),
    b = f.mac("Peer");
  if (!a) return;
  const finish = await f.prepare(a);
  seed(f.src);
  for (const [server, methods] of [
    [
      f.src,
      [
        "moveFreeze",
        "moveDigest",
        "moveExport",
        "moveReceipts",
        "moveBlobs",
        "getBlob",
        "listDevices",
        "moveFinish",
      ],
    ],
    [
      f.dest,
      [
        "moveAdopt",
        "moveImport",
        "moveImportReceipts",
        "movePutBlobChunks",
        "moveDigestTarget",
        "moveCreateInvites",
        "moveActivate",
      ],
    ],
  ])
    for (const method of methods) server.injectFault("lose_reply", method);
  let result = await finish();
  let retries = 0;
  while (result.move.state !== "switched" && ++retries <= 20) {
    assert.equal(result.move.error, "move_unreachable", JSON.stringify(result.move));
    result = await a.open().moveResume();
  }
  assert.equal(retries, 15);
  assert.equal(f.src.epoch, 2);
  assert.deepEqual(content(f.dest), content(f.src));
  assert.ok(f.dest.invites.has(sha256(f.src.movedTo.invites[b.id])));
  assert.equal(f.dest.invites.size, 1);
  f.dest.injectFault("lose_reply", "redeem");
  assert.equal((await b.service.syncNow()).move.error, "move_unreachable");
  assert.equal((await b.open().syncNow()).move.state, "switched");
  assert.equal(f.dest.devices.size, 2);
});

test("digest mismatch stops before activation and undo requires target cancellation proof", async (t) => {
  const f = fixture(t),
    a = f.mac("Mover");
  if (!a) return;
  a.note("Keep me");
  const finish = await f.prepare(a);
  const original = f.dest.moveDigestTarget.bind(f.dest);
  f.dest.moveDigestTarget = (args) => ({ ...original(args), digest: "0".repeat(64) });
  const result = await finish();
  assert.equal(result.move.error, "move_digest_mismatch");
  assert.equal(result.move.verified, false);
  assert.equal(result.move.canCancel, true);
  assert.equal(result.move.canDeleteSource, false);
  assert.equal(f.src.state, "frozen");
  assert.equal(f.dest.state, "frozen");
  assert.ok(!f.dest.calls.some((c) => c.method === "moveActivate"));
  await assert.rejects(a.service.moveDeleteSource(true), /move_conflict/);
  await assert.rejects(a.service.turnOff(), /move_in_progress/);
  f.dest.injectFault("drop_request", "moveStatus");
  f.dest.injectFault("lose_reply", "moveCancel");
  f.src.injectFault("lose_reply", "moveAbort");
  assert.equal((await a.service.moveCancel()).move.error, "move_unreachable");
  assert.equal(f.src.state, "frozen");
  assert.equal((await a.open().moveResume()).move.error, "move_unreachable");
  assert.equal(f.src.state, "frozen");
  assert.ok(!f.src.calls.some((c) => c.method === "moveAbort"));
  assert.equal(f.dest.items.size, 0);
  assert.equal((await a.open().moveResume()).move.error, "move_unreachable");
  assert.equal(f.src.state, "active");
  assert.equal((await a.open().moveResume()).move.state, "aborted");
  assert.equal(f.src.epoch, 3);
  assert.equal(f.dest.state, "frozen");
  assert.equal(a.b().instance_id, f.src.instanceId);
});

for (const lost of ["moveFreeze", "moveActivate", "moveFinish"])
  test(
    "cancel following a lost " + lost + " reply never unfreezes an activated copy",
    async (t) => {
      const f = fixture(t),
        a = f.mac("Mover");
      if (!a) return;
      const finish = await f.prepare(a);
      (lost === "moveActivate" ? f.dest : f.src).injectFault("lose_reply", lost);
      const result = await finish();
      assert.equal(result.move.error, "move_unreachable");
      a.open();
      if (lost === "moveFinish") {
        assert.equal(result.move.canCancel, false);
        await assert.rejects(a.service.moveCancel(), /move_conflict/);
        await a.service.moveResume();
      } else await a.service.moveCancel();
      if (lost === "moveFreeze") {
        assert.equal(f.src.state, "active");
        assert.equal(f.dest.state, "frozen");
      } else {
        assert.equal(f.src.state, "moved");
        assert.equal(f.dest.state, "active");
        assert.equal(a.service.status().move.state, "switched");
        assert.ok(!f.src.calls.some((c) => c.method === "moveAbort"));
        assert.ok(!f.dest.calls.some((c) => c.method === "moveCancel"));
      }
    }
  );

for (const unavailable of ["missing", "expired", "spent"])
  test(
    unavailable + " invite retains all local work until re-pair with this destination",
    async (t) => {
      const f = fixture(t),
        a = f.mac("Mover"),
        b = f.mac("Peer");
      if (!a) return;
      const id = a.note("Update");
      await a.service.syncNow();
      await b.service.syncNow();
      b.edit(id, "Offline");
      f.src.injectFault("drop_request");
      await b.service.syncNow();
      const journal = () =>
        [
          "sync_binding",
          "sync_ops",
          "sync_dirty",
          "sync_shadow",
          "sync_history",
          "sync_membership",
          "notes",
        ].map((table) => b.db.prepare("SELECT * FROM " + table).all());
      const before = journal();
      await (
        await f.prepare(a)
      )();
      const p = f.src.movedTo;
      if (unavailable === "missing") delete p.invites[b.id];
      if (unavailable === "expired") p.invites_expire_at = new Date(0).toISOString();
      if (unavailable === "spent")
        f.dest.invites.get(sha256(p.invites[b.id])).redeemedBy = randomUUID();
      const result = await b.open().syncNow();
      assert.equal(result.reason, "move_repair_needed");
      assert.equal(result.move.error, "move_repair_needed");
      assert.equal(result.move.role, "follower");
      assert.deepEqual(journal(), before);
      const code = randomBytes(16).toString("hex");
      f.dest.invites.set(sha256(code), { expires: Date.now() + 60000 });
      const link = encodePairing("samma", { ...p, code });
      assert.equal((await b.service.join(link)).move.state, "switched");
      assert.equal(f.dest.items.get(id).fields.body, "Offline");
      assert.equal(b.frozen(), undefined);
    }
  );

test("movable payloads resume by stored key, require matching inventory and stored bytes before activation", async (t) => {
  const bytes = randomBytes(16);
  const objects = new Map();
  const manifest = { key: "payload", size: bytes.length, hash: sha256(bytes), state: "stored" };
  let writes = 0,
    purges = 0;
  const kind = {
    kind: "fixture",
    movable: true,
    async *list({ transport }) {
      const entry = objects.get(transport.server);
      if (entry) yield entry;
    },
    read: () => bytes,
    write({ transport, entry, bytes: copy }) {
      assert.deepEqual(copy, bytes);
      writes++;
      objects.set(transport.server, { ...entry, hash: "incorrect" });
      throw Object.assign(new Error(), { code: "network" });
    },
  };
  const f = fixture(t, "own", "cloud", {
    payloadKinds: [kind, { kind: "blob", movable: false, list: () => assert.fail() }],
    purgeAttachments({ transport, epoch }) {
      purges++;
      assert.equal(transport.server, f.src);
      assert.equal(epoch, f.src.epoch);
      assert.equal(f.src.items.size, 0);
    },
  });
  const a = f.mac("Mover");
  if (!a) return;
  a.note("Has payload");
  objects.set(f.src, manifest);
  assert.equal((await (await f.prepare(a))()).move.error, "move_unreachable");
  assert.equal((await a.open().moveResume()).move.error, "move_digest_mismatch");
  objects.set(f.dest, { ...manifest, state: "reserved" });
  assert.equal((await a.open().moveResume()).move.error, "move_digest_mismatch");
  assert.ok(!f.dest.calls.some((c) => c.method === "moveActivate"));
  objects.set(f.dest, manifest);
  assert.equal((await a.open().moveResume()).move.state, "switched");
  assert.equal(writes, 1);
  await a.service.moveDeleteSource(true);
  assert.equal(purges, 1);
});

test("a cancel requested during import waits for the write then undoes the target before thawing", async (t) => {
  const f = fixture(t),
    a = f.mac("Mover");
  if (!a) return;
  a.note("Here to stay");
  const finish = await f.prepare(a);
  const started = Promise.withResolvers(),
    release = Promise.withResolvers();
  f.dest.injectFault("delay", "moveImport", {
    then(resolve) {
      started.resolve();
      release.promise.then(resolve);
    },
  });
  const pending = finish();
  await started.promise;
  assert.equal((await a.service.moveCancel()).move.canCancel, false);
  assert.equal(f.src.state, "frozen");
  assert.equal(f.dest.state, "frozen");
  release.resolve();
  assert.equal((await pending).move.state, "aborted");
  assert.equal(f.src.state, "active");
  assert.equal(f.src.items.size, 1);
  assert.equal(f.dest.items.size, 0);
  assert.ok(!f.dest.calls.some((c) => c.method === "moveActivate"));
});

test("a destination with only receipts is not empty and source never freezes", async (t) => {
  const f = fixture(t),
    a = f.mac("Mover");
  if (!a) return;
  const finish = await f.prepare(a);
  const batch = {
    writerId: randomUUID(),
    epoch: 1,
    batchNo: 1,
    items: [],
    requestHash: hashJson([]),
  };
  assert.equal(f.dest.push(batch).status, "ok");
  assert.equal((await finish()).move.error, "move_target_not_empty");
  assert.equal((await a.service.moveCancel()).move.state, "aborted");
  assert.equal(f.dest.receipts.size, 1);
  assert.equal(f.src.epoch, 1);
  assert.equal(f.src.state, "active");
  assert.equal(f.dest.state, "active");
});

test("only the Cloud owner can move a library, including when local owner metadata is stale", async (t) => {
  const f = fixture(t, "cloud", "own"),
    a = f.mac("Peer", false);
  if (!a) return;
  await assert.rejects(a.service.moveStart({ mode: "own", region: "americas" }), /move_not_owner/);
  assert.equal(a.service.status().move, null);
  a.db.prepare("update sync_binding set backend=json_set(backend,'$.cloudOwner',1)").run();
  await assert.rejects(a.service.moveStart({ mode: "own", region: "americas" }), /move_not_owner/);
  assert.equal(a.service.status().move, null);
  assert.equal(f.dest.calls.length, 0);
  assert.equal(f.src.state, "active");
  assert.equal(f.src.epoch, 1);
});

test("cancelling before enrollment leaves only the original binding and session", async (t) => {
  const f = fixture(t),
    a = f.mac("Mover");
  if (!a) return;
  const original = a.b();
  await a.service.moveStart({ mode: "cloud" });
  await a.service.requestCloudCode("test@example.invalid");
  await a.service.verifyCloudCode("123456");
  assert.equal((await a.restart().moveCancel()).move.state, "aborted");
  // The move's hello adopts the server policy revision; nothing else changes.
  assert.deepEqual(a.b(), { ...original, policy_rev: 0 });
  assert.equal(f.dest.moves.size, 0);
  assert.equal(f.src.moves.size, 0);
  assert.deepEqual(a.db.prepare("SELECT name FROM sync_secrets").all(), [
    { name: "device-session" },
  ]);
});

test("a peer that saw the frozen epoch still replays its refused batch after the switch", async (t) => {
  const f = fixture(t),
    a = f.mac("Mover"),
    b = f.mac("Peer", false);
  if (!a) return;
  const finish = await f.prepare(a);
  f.dest.injectFault("drop_request", "moveActivate");
  assert.equal((await finish()).move.error, "move_unreachable");
  const id = b.note("Edited during copy");
  await b.service.syncNow();
  const held = b.frozen();
  assert.ok(held);
  assert.equal(b.b().epoch, f.src.epoch);
  assert.equal(f.src.items.has(id), false);
  assert.equal((await a.restart().moveResume()).move.state, "switched");
  assert.equal((await b.restart().syncNow()).move.state, "switched");
  assert.equal(f.dest.items.get(id).fields.title, "Edited during copy");
  assert.equal(f.dest.receipts.get(held.writer_id).requestHash, held.request_hash);
  assert.equal(b.frozen(), undefined);
});

test("an existing v5 binding gains a move checkpoint without changing its queued work", async (t) => {
  const f = fixture(t),
    a = f.mac("Mover");
  if (!a) return;
  a.note("Offline before upgrade");
  f.src.injectFault("drop_request");
  await a.service.syncNow();
  const request = a.frozen(),
    binding = a.b();
  assert.ok(request);
  a.db.exec("DROP TABLE sync_moves; UPDATE sync_meta SET version=5");
  assert.equal(a.restart().status().move, null);
  assert.deepEqual(a.frozen(), request);
  assert.deepEqual(a.b(), binding);
});

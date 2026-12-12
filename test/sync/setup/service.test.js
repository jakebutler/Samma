const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { createDb } = require("../../helpers/harness/db");
const { createSyncService } = require("../../../src/helpers/sync/service");
const { createSyncEngine } = require("../../../src/helpers/sync/engine");
const { registerSyncIpc } = require("../../../src/helpers/sync/ipc");
const { encodePairing } = require("../../../src/helpers/sync/setup/pairing");

test("pair, debounce a local change, send tagged remote row, back off offline and resume a suspended binding", async (t) => {
  const database = createDb(t);
  if (!database) return;
  const events = [],
    binding = {
      library_id: randomUUID(),
      instance_id: randomUUID(),
      device_id: randomUUID(),
      epoch: 1,
    };
  const link = encodePairing("samma", {
    url: "https://fixture.supabase.co",
    publishable_key: "sb_publishable_fixture",
    code: "a".repeat(32),
    library_name: "Shared notes",
  });
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.now() });
  const revoked = [];
  let calls = 0,
    offline = false,
    note;
  async function advance(ms) {
    t.mock.timers.tick(ms);
    await new Promise((r) => setImmediate(r));
  }
  const service = createSyncService({
    database,
    protocol: "samma",
    notify: (ch, row) => events.push([ch, row]),
    makeTransport: ({ sessions }) => ({
      signup: async () => sessions.set("fake"),
      redeem: async () => binding,
      removeDevice: async (id) => revoked.push(id),
      inventory: async () => ({ status: "ok", items: [], last_seq: 0 }),
    }),
    secretCrypto: { encrypt: (s) => Buffer.from(s), decrypt: (b) => ({ value: b.toString() }) },
    makeEngine: (opts) => {
      const engine = createSyncEngine(opts);
      return {
        ...engine,
        async syncUntilQuiet() {
          calls++;
          if (note) opts.onRemoteApply("note", note.client_note_id);
          return { status: offline ? "network" : "quiet" };
        },
      };
    },
  });
  t.after(() => service.close());
  assert.deepEqual(service.preview(link), {
    libraryName: "Shared notes",
    url: "https://fixture.supabase.co",
  });
  assert.equal((await service.join(link)).setup.question, "import");
  await service.answer("import", "skip");
  await service.syncNow();
  note = database.saveNote("write", "").note;
  const record = database.db.prepare("SELECT * FROM notes WHERE id=?").get(note.id);
  note = record;
  const before = calls;
  await advance(349);
  assert.equal(calls, before);
  await advance(1);
  assert.equal(calls, before + 1);
  assert.ok(
    events.some(
      ([ch, row]) => ch === "note-synced" && row.origin === "remote" && row.id === note.id
    )
  );
  assert.ok(events.every(([ch]) => ["sync-status-changed", "note-synced"].includes(ch)));
  offline = true;
  assert.equal((await service.syncNow()).state, "offline");
  const failed = calls;
  await advance(999);
  assert.equal(calls, failed);
  await advance(1);
  assert.equal(calls, failed + 1);
  await advance(1999);
  assert.equal(calls, failed + 1);
  await advance(1);
  assert.equal(calls, failed + 2);
  database.db.prepare("UPDATE sync_binding SET state='suspended',reason='account_change'").run();
  assert.equal(service.status().reason, "suspended");
  await service.resume();
  assert.notEqual(service.status().reason, "suspended");
  assert.equal((await service.turnOff()).library, null);
  assert.deepEqual(revoked, [binding.device_id]);
  const nextLink = encodePairing("samma", {
    url: new URL(service.preview(link).url).origin,
    publishable_key: "sb_publishable_fixture",
    code: randomUUID().replaceAll("-", ""),
    library_name: "Samma",
    notes: 3,
    region: "us-east-1",
  });
  service.receiveLink(link);
  const preview = service.preview();
  service.receiveLink(nextLink);
  assert.equal(service.preview().notes, 3);
  assert.equal(service.preview().region, "us-east-1");
  await assert.rejects(service.join(undefined, preview.previewId), /invalid_pairing_link/);
  await service.cancel();
  assert.equal(service.status().pairingAvailable, false);
  assert.equal(
    database.db.prepare("SELECT title FROM notes WHERE id=?").get(note.id).title,
    "write"
  );
  assert.equal(database.db.prepare("SELECT COUNT(*) AS n FROM sync_secrets").get().n, 0);
});

test("management setup IPC accepts a region, filters diagnostics and rejects another window", async () => {
  const handlers = new Map(),
    webContents = { mainFrame: {} },
    win = { webContents, isDestroyed: () => false };
  const event = { sender: webContents, senderFrame: webContents.mainFrame };
  const credential = "forbidden_error_detail";
  registerSyncIpc({
    ipcMain: { handle: (ch, fn) => handlers.set(ch, fn) },
    owners: () => [win],
    service: () => ({
      startSetup: () => {
        throw new Error(credential);
      },
      status: () => ({ state: "idle" }),
      turnOff: () => ({ library: null }),
      transcriptVariant: (id) => (id === 12 ? { name: "Other Mac" } : null),
    }),
  });
  assert.equal(handlers.size, 25);
  assert.ok(handlers.has("sync-set-policy"));
  assert.ok(handlers.has("sync-purge-history"));
  assert.deepEqual(await handlers.get("sync-transcript-variant")(event, 12), { name: "Other Mac" });
  for (const action of ["start", "answer", "resume", "cancel", "delete-source", "dismiss"])
    assert.ok(handlers.has("sync-move-" + action));
  assert.ok(handlers.has("sync-start-browser-setup"));
  assert.deepEqual(await handlers.get("sync-turn-off")(event), { library: null });
  await assert.rejects(handlers.get("sync-start-setup")(event, "americas"), {
    message: "sync_request_failed",
  });
  for (const fn of handlers.values())
    await assert.rejects(fn({}), { message: "sync_window_required" });
  assert.deepEqual(await handlers.get("sync-get-status")(event), { state: "idle" });
});

test("browser setup uses the encrypted grant for discovery, reports a missing scope and revokes on cancellation", async (t) => {
  const database = createDb(t);
  if (!database) return;
  let revoked = false;
  const service = createSyncService({
    database,
    protocol: "samma",
    notify() {},
    secretCrypto: { encrypt: (s) => Buffer.from(s), decrypt: (b) => ({ value: b.toString() }) },
    createOAuth: ({ refreshStore }) => ({
      available: true,
      authorize: async () => refreshStore.set("test-session"),
      getAccessToken: () => "test-access",
      revoke: () => {
        revoked = true;
        refreshStore.forget();
      },
    }),
    management(token) {
      assert.equal(token, "test-access");
      return {
        listOrganizations: async () => [{ slug: "test" }],
        listProjects: async () => {
          throw Object.assign(new Error(), { status: 403 });
        },
      };
    },
  });
  t.after(() => service.close());
  assert.equal(service.status().oauthAvailable, true);
  const progress = await service.startBrowserSetup();
  assert.equal(progress.errorCode, "permission:projects:read");
  assert.equal((await service.cancel()).status, "cancelled");
  assert.equal(revoked, true);
});

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { randomUUID } = require("node:crypto");
const { createDb } = require("../../helpers/harness/db");
const { createSyncEngine } = require("../../../src/helpers/sync/engine");
const { createSyncService } = require("../../../src/helpers/sync/service");
const { FakeServer } = require("../fakeServer");

for (const mode of ["own", "cloud"]) {
  test(mode + " HTTP nudges, focus, power, online and device lifetime", async (t) => {
    const database = createDb(t);
    if (!database) return;
    const server = new FakeServer();
    const backend = {
      mode,
      migrationVersion: 10,
      url: "https://fixture.supabase.co",
      publishableKey: "fixture",
    };
    const binding = {
      library_id: server.libraryId,
      instance_id: server.instanceId,
      device_id: randomUUID(),
      backend,
    };
    const transport = server.transport({ deviceId: binding.device_id });
    createSyncEngine({ db: database, binding, transport });
    let online = true,
      battery = false,
      visible = true;
    let starts = 0,
      stops = 0,
      refreshes = 0;
    let rotate,
      channel,
      refused = false;
    const powerMonitor = new EventEmitter();
    powerMonitor.isOnBatteryPower = () => battery;
    const focusSource = new EventEmitter();
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.now() });
    const service = createSyncService({
      database,
      notify() {},
      writerIdStore: null,
      powerMonitor,
      focusSource,
      online: () => online,
      hasWindow: () => visible,
      secretCrypto: { encrypt: Buffer.from, decrypt: (b) => ({ value: b.toString() }) },
      makeTransport(opts) {
        let token = "fixture";
        rotate = () => {
          token = "rotated";
          opts.onAccessToken(token);
        };
        return {
          ...transport,
          async hello(...args) {
            opts.onAccessToken(token);
            if (refused) throw Object.assign(new Error(), { code: "refused_device" });
            return transport.hello(...args);
          },
        };
      },
      makeRealtime(options) {
        channel = options;
        return {
          start() {
            starts++;
            options.onState("joined");
          },
          stop() {
            stops++;
            options.onState("stopped");
          },
          refreshToken() {
            refreshes++;
          },
          state() {
            return "joined";
          },
        };
      },
    });
    t.after(() => service.close());
    const wait = () => new Promise((resolve) => setImmediate(resolve));
    async function advance(ms = 0) {
      t.mock.timers.tick(ms);
      await wait();
    }
    const pulls = () => server.calls.filter((c) => c.method === "pull").length;
    await advance();
    assert.equal(starts, 1);
    assert.equal(channel.libraryId, binding.library_id);
    assert.equal(channel.deviceId, binding.device_id);
    assert.equal(channel.url, backend.url);
    assert.equal(await channel.getAccessToken(), "fixture");
    assert.equal(pulls(), 1);
    rotate();
    await wait();
    assert.equal(refreshes, 1);
    assert.equal(await channel.getAccessToken(), "rotated");
    const peer = server.transport({ deviceId: randomUUID() });
    for (const nudge of [{ seq: 1 }, { policyRev: 1 }, { rejoined: true }]) {
      if (nudge.policyRev || nudge.rejoined) {
        await peer.setPolicy({
          epoch: 1,
          expectedRev: server.policyRev,
          policy: { dictation_history: !!nudge.rejoined },
        });
        assert.equal(server.broadcasts.at(-1).payload.policy_rev, server.policyRev);
      }
      const before = server.calls.length;
      channel.onNudge(nudge);
      await advance();
      const calls = server.calls.slice(before).map((c) => c.method);
      assert.equal(calls[0], "hello");
      assert.equal(calls.at(-1), "pull");
      assert.equal(service.status().library.policyRev, server.policyRev);
      assert.equal(service.status().library.dictationHistory, !nudge.policyRev);
    }
    // A policy-only broadcast that arrives after hello during another pull
    // must get its own follow-up round, even when the cursor is already current.
    const gate = Promise.withResolvers();
    server.injectFault("delay", "pull", gate.promise);
    const running = service.syncNow();
    await wait();
    await peer.setPolicy({ epoch: 1, expectedRev: 2, policy: { dictation_history: false } });
    channel.onNudge({ policyRev: server.broadcasts.at(-1).payload.policy_rev });
    await advance();
    gate.resolve();
    await running;
    await advance();
    assert.equal(service.status().library.dictationHistory, false);
    channel.onState("down");
    const before = pulls();
    focusSource.emit("browser-window-focus");
    await advance();
    await advance(29999);
    focusSource.emit("browser-window-focus");
    await advance();
    assert.equal(pulls(), before + 1);
    await advance(1);
    focusSource.emit("browser-window-focus");
    await advance();
    assert.equal(pulls(), before + 2);
    powerMonitor.emit("resume");
    await advance();
    assert.equal(pulls(), before + 3);
    online = false;
    await advance(5000);
    online = true;
    await advance(5000);
    await advance();
    assert.equal(pulls(), before + 4);
    await advance(299999);
    assert.equal(pulls(), before + 4);
    await advance(1);
    await advance();
    assert.equal(pulls(), before + 5);
    visible = false;
    battery = true;
    await advance(899999);
    assert.equal(pulls(), before + 5);
    await advance(1);
    await advance();
    assert.equal(pulls(), before + 6);
    database.saveNote("new", "");
    const offset = server.calls.length;
    await advance(350);
    const calls = server.calls.slice(offset).map((call) => call.method);
    assert.ok(calls.includes("push") && calls.indexOf("pull") > calls.indexOf("push"));
    database.db.exec("UPDATE sync_binding SET state='suspended',reason='account_change'");
    await advance();
    assert.equal(stops, 1);
    const prior = channel;
    await service.resume();
    await advance();
    assert.equal(starts, 2);
    const resumed = pulls();
    prior.onNudge({ seq: 2 });
    await advance();
    assert.equal(pulls(), resumed);
    if (mode === "own") {
      refused = true;
      channel.onState("down", { code: "unauthorized" });
      await advance();
      assert.equal(service.status().reason, "refused_device");
      assert.equal(stops, 2);
    }
    await service.turnOff();
    assert.equal(stops, 2);
    service.close();
    assert.equal(focusSource.listenerCount("browser-window-focus"), 0);
    assert.equal(powerMonitor.listenerCount("resume"), 0);
  });
}

test("the production HTTP client shares its authenticated session with Realtime and rotates on 401", async (t) => {
  const database = createDb(t);
  if (!database) return;
  const server = new FakeServer();
  const binding = {
    library_id: server.libraryId,
    instance_id: server.instanceId,
    device_id: randomUUID(),
    backend: {
      url: "https://fixture.supabase.co",
      publishableKey: "fixture",
      migrationVersion: 10,
    },
  };
  createSyncEngine({ db: database, binding, transport: server.transport() });
  const secretCrypto = { encrypt: Buffer.from, decrypt: (b) => ({ value: b.toString() }) };
  const { createSecretStore } = require("../../../src/helpers/sync/setup/secretStore");
  const session = createSecretStore(database.db, secretCrypto)("device-session");
  session.set("initial");
  let refreshes = 0;
  let expired = false;
  const tokens = [];
  const sockets = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const body = JSON.parse(init.body);
    if (url.endsWith("/auth/v1/token?grant_type=refresh_token")) {
      assert.equal(body.refresh_token, session.get());
      refreshes++;
      expired = false;
      return Response.json({
        access_token: "access" + refreshes,
        refresh_token: "refresh" + refreshes,
      });
    }
    if (expired) return new Response(null, { status: 401 });
    assert.equal(init.headers.Authorization, "Bearer access" + refreshes);
    if (url.endsWith("/samma_hello"))
      return Response.json(server.hello(1, {}, body.p_cursor, body.p_chain, binding.device_id));
    if (url.endsWith("/samma_pull"))
      return Response.json(server.pull({ epoch: 1, cursor: body.p_cursor }));
    assert.fail("unexpected request");
  });
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const service = createSyncService({
    database,
    notify() {},
    secretCrypto,
    writerIdStore: null,
    makeRealtime(options) {
      sockets.push(options);
      return {
        start() {
          tokens.push(options.getAccessToken());
        },
        refreshToken() {
          tokens.push(options.getAccessToken());
        },
        stop() {},
      };
    },
  });
  t.after(() => service.close());
  assert.equal((await service.syncNow()).state, "idle");
  assert.deepEqual(tokens, ["access1"]);
  expired = true;
  assert.equal((await service.syncNow()).state, "idle");
  assert.deepEqual(tokens, ["access1", "access2"]);
  assert.equal(session.get(), "refresh2");
  assert.equal(sockets.length, 1);
  assert.doesNotMatch(JSON.stringify(service.status()), /access[12]|refresh[12]/);
  sockets[0].onState("down", { code: "unauthorized" });
  assert.equal(await sockets[0].getAccessToken(), null);
  assert.equal((await service.syncNow()).state, "idle");
  assert.equal(sockets.length, 1);
});

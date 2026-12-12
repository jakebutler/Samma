const test = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const { WebSocket, WebSocketServer } = require("ws");
const { createRealtimeNudges } = require("../../../src/helpers/sync/transport/realtime");

const topic = "realtime:samma:lib:library";
const url = "https://fixture.supabase.co";
const jwt = (exp) =>
  "header." + Buffer.from(JSON.stringify({ exp })).toString("base64url") + ".sig";

function clock() {
  let time = 0;
  const timers = new Map();
  return {
    now: () => time,
    setTimeout(fn, delay) {
      const timer = { fn, at: time + delay };
      timers.set(timer, timer);
      return timer;
    },
    clearTimeout: (timer) => timers.delete(timer),
    count: () => timers.size,
    tick(ms) {
      const end = time + ms;
      while (timers.size) {
        const next = [...timers.values()].sort((a, b) => a.at - b.at)[0];
        if (next.at > end) break;
        time = next.at;
        timers.delete(next);
        next.fn();
      }
      time = end;
    },
  };
}

async function message(peer) {
  const [raw] = await once(peer, "message");
  return JSON.parse(raw);
}

// A pong after the frames proves ws has delivered them, without sleeping on wall time.
async function deliver(peer, ...frames) {
  const pong = once(peer, "pong");
  for (const frame of frames) peer.send(JSON.stringify(frame));
  peer.ping();
  await pong;
}

function reply({ topic, ref }, status = "ok", response = {}) {
  return { topic, ref, event: "phx_reply", payload: { status, response } };
}

function broadcast(payload, event = "changed") {
  return {
    topic,
    event: "broadcast",
    payload: { event, payload: { device_id: "other", ...payload } },
  };
}

async function fixture(t, options = {}) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const time = clock();
  const states = [];
  const nudges = [];
  const endpoints = [];
  const client = createRealtimeNudges({
    url,
    publishableKey: "key+&",
    libraryId: "library",
    deviceId: "me",
    getAccessToken: async () => "token",
    onState: (state, detail) => states.push({ state, detail }),
    onNudge: (nudge) => nudges.push(nudge),
    WebSocket: class extends WebSocket {
      constructor(endpoint, opts) {
        super("ws://127.0.0.1:" + server.address().port, opts);
        endpoints.push(endpoint);
      }
    },
    ...time,
    random: () => 0,
    ...options,
  });
  t.after(async () => {
    client.stop();
    for (const peer of server.clients) peer.terminate();
    await new Promise((resolve) => server.close(resolve));
    assert.equal(time.count(), 0);
  });

  async function connect(start = client.start) {
    const connected = once(server, "connection");
    start();
    const [peer] = await connected;
    const join = await message(peer);
    return { peer, join };
  }

  async function joined(start) {
    const { peer, join } = await connect(start);
    await deliver(peer, reply(join));
    assert.equal(client.state(), "joined");
    return peer;
  }
  return { time, client, states, nudges, endpoints, server, connect, joined };
}

test("only accepts an HTTPS Supabase project origin", () => {
  for (const invalid of [
    "http://fixture.supabase.co",
    url + "/",
    url + "@evil.com",
    url + "?key",
    url + ".evil.com",
  ])
    assert.throws(() => createRealtimeNudges({ url: invalid }), { code: "invalid_project_url" });
});

test("joins privately with the session, matches the reply and nudges once", async (t) => {
  const { connect, endpoints, client, states, nudges } = await fixture(t);
  assert.equal(client.state(), "stopped");
  const { peer, join } = await connect();
  client.start();
  assert.deepEqual(endpoints, [
    "wss://fixture.supabase.co/realtime/v1/websocket?apikey=key%2B%26&vsn=1.0.0",
  ]);
  assert.equal(join.topic, topic);
  assert.equal(join.event, "phx_join");
  assert.ok(join.ref);
  assert.deepEqual(join.payload, {
    config: { broadcast: { self: false, ack: false }, presence: { key: "" }, private: true },
    access_token: "token",
  });
  await deliver(peer, reply({ ...join, ref: "wrong" }), broadcast({ seq: 1 }));
  assert.equal(client.state(), "connecting");
  await deliver(peer, reply(join), reply(join));
  assert.deepEqual(
    states.map((s) => s.state),
    ["connecting", "joined"]
  );
  assert.deepEqual(nudges, [{ rejoined: true }]);
});

test("keeps the highest peer revisions in each burst and never forwards content", async (t) => {
  const { joined, time, nudges } = await fixture(t);
  const peer = await joined();
  await deliver(
    peer,
    broadcast({ seq: 100, device_id: "me" }),
    broadcast({ policy_rev: 99, device_id: "me" }),
    broadcast({ seq: 30 }, "other"),
    { ...broadcast({ seq: 33 }), topic: "realtime:samma:lib:elsewhere" },
    broadcast({ seq: "bogus" })
  );
  time.tick(500);
  assert.deepEqual(nudges, [{ rejoined: true }]);
  await deliver(
    peer,
    broadcast({ seq: 7, secret: "drop" }),
    broadcast({ seq: 9 }),
    broadcast({ seq: 8 }),
    broadcast({ policy_rev: 5 }),
    broadcast({ policy_rev: 2 })
  );
  time.tick(249);
  assert.equal(nudges.length, 1);
  time.tick(1);
  await deliver(peer, broadcast({ policy_rev: 6 }));
  time.tick(250);
  await deliver(peer, broadcast({ seq: 10 }));
  time.tick(250);
  assert.deepEqual(nudges, [
    { rejoined: true },
    { seq: 9, policyRev: 5 },
    { policyRev: 6 },
    { seq: 10 },
  ]);
});

test("a missed heartbeat triggers backoff and a fresh join with a catch-up nudge", async (t) => {
  let reads = 0;
  const { joined, client, time, states, endpoints, nudges } = await fixture(t, {
    getAccessToken: async () => "token-" + ++reads,
    random: () => 0.5,
  });
  const peer = await joined();
  time.tick(25000);
  const beat = await message(peer);
  assert.equal(beat.topic, "phoenix");
  assert.equal(beat.event, "heartbeat");
  await deliver(peer, reply(beat));
  time.tick(25000);
  const missed = await message(peer);
  assert.notEqual(missed.ref, beat.ref);
  await deliver(peer, reply(beat));
  time.tick(25000);
  assert.equal(client.state(), "down");
  time.tick(1124);
  assert.equal(endpoints.length, 1);
  assert.equal(client.state(), "down");
  await joined(() => time.tick(1));
  assert.equal(reads, 2);
  assert.deepEqual(
    states.map((s) => s.state),
    ["connecting", "joined", "down", "connecting", "joined"]
  );
  assert.deepEqual(nudges, [{ rejoined: true }, { rejoined: true }]);
});

test("refreshes the joined channel explicitly and before the replacement JWT expires", async (t) => {
  let token = jwt(120);
  const { joined, time, client } = await fixture(t, { getAccessToken: async () => token });
  const peer = await joined();
  token = jwt(40);
  await client.refreshToken();
  const explicit = await message(peer);
  assert.equal(explicit.topic, topic);
  assert.equal(explicit.event, "access_token");
  assert.deepEqual(explicit.payload, { access_token: token });
  token = jwt(3600);
  time.tick(20000);
  const automatic = await message(peer);
  assert.equal(automatic.event, "access_token");
  assert.deepEqual(automatic.payload, { access_token: token });
});

test("authorization refusals stay down without leaking the reason until explicitly restarted", async (t) => {
  const { connect, joined, states, time, endpoints } = await fixture(t);
  for (const reason of [
    "samma:not_a_device",
    "You do not have permissions to read from this Channel topic: private",
    "Unauthorized: token",
  ]) {
    const { peer, join } = await connect();
    const closed = once(peer, "close");
    peer.send(JSON.stringify(reply(join, "error", { reason })));
    await closed;
    assert.deepEqual(states.at(-1), { state: "down", detail: { code: "unauthorized" } });
    assert.equal(time.count(), 0);
    time.tick(300000);
  }
  await joined();
  assert.equal(endpoints.length, 4);
});

test("join timeout, transient refusal and channel errors retry, stop cancels backoff", async (t) => {
  const { connect, joined, client, time } = await fixture(t);
  await connect();
  time.tick(30000);
  assert.equal(client.state(), "down");
  const { peer, join } = await connect(() => time.tick(1000));
  const closed = once(peer, "close");
  peer.send(JSON.stringify(reply(join, "error", { reason: "too_many_connections" })));
  await closed;
  time.tick(1999);
  assert.equal(client.state(), "down");
  let next = await joined(() => time.tick(1));
  for (const event of ["phx_error", "phx_close"]) {
    const closed = once(next, "close");
    next.send(JSON.stringify({ event, topic, payload: {} }));
    await closed;
    assert.equal(client.state(), "down");
    if (event === "phx_error") next = await joined(() => time.tick(1000));
  }
  client.stop();
  assert.equal(time.count(), 0);
  time.tick(60000);
  assert.equal(client.state(), "stopped");
});

test("stop closes the socket and cancels pending callbacks, including a late token read", async (t) => {
  const late = Promise.withResolvers();
  let reads = 0;
  const { joined, client, server, time, nudges, states } = await fixture(t, {
    getAccessToken: () => (++reads === 2 ? late.promise : jwt(3600)),
  });
  const peer = await joined();
  await deliver(peer, broadcast({ seq: 2 }));
  const pending = client.refreshToken();
  const closed = once(peer, "close");
  client.stop();
  client.stop();
  assert.equal(time.count(), 0);
  assert.equal((await closed)[0], 1000);
  assert.equal(server.clients.size, 0);
  await joined();
  late.reject(new Error("old session"));
  await pending;
  time.tick(250);
  assert.equal(client.state(), "joined");
  assert.deepEqual(nudges, [{ rejoined: true }, { rejoined: true }]);
  assert.deepEqual(
    states.map((s) => s.state),
    ["connecting", "joined", "stopped", "connecting", "joined"]
  );
});

test("a denied token update takes the channel down and stops automatic retries", async (t) => {
  const { joined, time, client, states } = await fixture(t);
  const peer = await joined();
  await client.refreshToken();
  const update = await message(peer);
  const closed = once(peer, "close");
  peer.send(JSON.stringify(reply(update, "error", { code: "unauthorized" })));
  await closed;
  assert.deepEqual(states.at(-1), { state: "down", detail: { code: "unauthorized" } });
  assert.equal(time.count(), 0);
});

test("repeated session failures back off exponentially with a 60 second ceiling", async (t) => {
  let reads = 0;
  const { client, time, endpoints } = await fixture(t, {
    random: () => 0.999999,
    getAccessToken() {
      reads++;
      throw new Error("network");
    },
  });
  await client.start();
  for (const delay of [1249, 2499, 4999, 9999, 19999, 39999, 59999, 59999]) {
    const before = reads;
    time.tick(delay - 1);
    assert.equal(reads, before);
    time.tick(1);
    assert.equal(reads, before + 1);
    assert.equal(client.state(), "down");
  }
  assert.deepEqual(endpoints, []);
});

const test = require("node:test");
const assert = require("node:assert/strict");
const { randomBytes, randomUUID } = require("node:crypto");
const { createSupabaseOAuth } = require("../../../src/helpers/sync/setup/supabaseOAuth");

test("broker checks expiry, consumes once before exchange and sanitizes provider errors", async (t) => {
  const { createHandler } =
    await import("../../../resources/sync/corvo/functions/supabase-oauth/handler.mjs");
  let time = 0,
    allowed = true,
    exchanges = 0;
  const states = new Map();
  const logs = ["log", "error", "warn"].map((name) => t.mock.method(console, name, () => {}));
  const handle = createHandler({
    clientId: randomUUID(),
    secret: randomUUID(),
    now: () => time,
    store(action, state, timestamp) {
      if (action === "limit") return allowed;
      if (action === "start") return states.set(state, timestamp + 600000);
      const expires = states.get(state);
      return timestamp < expires && states.delete(state);
    },
    fetchImpl(url, opts) {
      exchanges++;
      assert.equal(url, "https://api.supabase.com/v1/oauth/token");
      assert.match(opts.headers.Authorization, /^Basic /);
      return new Response(opts.body.toString(), { status: 401 });
    },
  });
  const call = (action, body) =>
    handle(
      new Request("https://example.test/" + action, {
        method: "POST",
        body: JSON.stringify(body),
      })
    );
  const exchange = (state) =>
    call("exchange", {
      state,
      code: randomUUID(),
      code_verifier: randomBytes(32).toString("base64url"),
    });
  const start = async () => (await (await call("start", {})).json()).state;
  const state = await start();
  const responses = await Promise.all([exchange(state), exchange(state)]);
  assert.deepEqual(await Promise.all(responses.map((r) => r.json())), [
    { error: "request_failed" },
    { error: "invalid_state" },
  ]);
  const expired = await start();
  time += 600000;
  for (const value of [expired, randomUUID()])
    assert.deepEqual(await (await exchange(value)).json(), { error: "invalid_state" });
  assert.equal(exchanges, 1);
  assert.equal((await call("start", { padding: "x".repeat(8200) })).status, 400);
  allowed = false;
  for (const action of ["start", "exchange", "refresh", "revoke"])
    assert.equal((await call(action, {})).status, 429);
  for (const log of logs) assert.equal(log.mock.callCount(), 0);
});

test("desktop uses broker state and persists rotated permission before returning access", async () => {
  const state = randomBytes(32).toString("hex"),
    clientId = randomUUID();
  let time = 0,
    saved,
    calls = [],
    generation = 0;
  const oauth = createSupabaseOAuth({
    clientId,
    functionUrl: "https://example.test/broker",
    now: () => time,
    refreshStore: {
      get: () => saved,
      set: (v) => {
        saved = v;
      },
      forget: () => {
        saved = null;
      },
    },
    async loopback(options) {
      assert.deepEqual(options.ports, [47719]);
      assert.equal(options.timeoutMs, 600000);
      assert.equal(options.issuedState, state);
      const uri = "http://localhost:47719/supabase/callback";
      const url = new URL(options.buildAuthUrl(uri, state, "challenge"));
      assert.equal(url.searchParams.get("redirect_uri"), uri);
      assert.equal(url.searchParams.get("code_challenge_method"), "S256");
      assert.equal(url.searchParams.has("scope"), false);
      return options.handleCallback("code", uri, "verifier");
    },
    fetchImpl(url, opts) {
      const action = url.split("/").pop();
      calls.push(action);
      if (action === "start") return Response.json({ state });
      if (action === "exchange")
        assert.deepEqual(JSON.parse(opts.body), { state, code: "code", code_verifier: "verifier" });
      if (action === "refresh" || action === "revoke")
        assert.equal(JSON.parse(opts.body).refresh_token, saved);
      if (action === "revoke") return new Response(null, { status: 503 });
      generation++;
      return Response.json({
        access_token: "access-" + generation,
        refresh_token: "refresh-" + generation,
        expires_in: 100,
      });
    },
  });
  await oauth.authorize();
  assert.equal(await oauth.getAccessToken(), "access-1");
  time += 100000;
  assert.deepEqual(await Promise.all([oauth.getAccessToken(), oauth.getAccessToken()]), [
    "access-2",
    "access-2",
  ]);
  assert.equal(saved, "refresh-2");
  await oauth.revoke();
  assert.equal(saved, null);
  assert.deepEqual(calls, ["start", "exchange", "refresh", "revoke"]);
});

test("broker refresh and revoke use Supabase's distinct authentication contracts", async () => {
  const { createHandler } =
    await import("../../../resources/sync/corvo/functions/supabase-oauth/handler.mjs");
  const clientId = randomUUID(),
    secret = randomUUID(),
    refresh = randomUUID();
  const rotated = { access_token: randomUUID(), refresh_token: randomUUID(), expires_in: 3600 };
  const handle = createHandler({
    clientId,
    secret,
    store: async () => true,
    fetchImpl(url, opts) {
      if (url.endsWith("/token")) {
        assert.equal(opts.headers.Authorization, "Basic " + btoa(clientId + ":" + secret));
        assert.deepEqual(Object.fromEntries(opts.body), {
          grant_type: "refresh_token",
          refresh_token: refresh,
        });
        return Response.json({ ...rotated, extra: "filtered" });
      }
      assert.equal(url, "https://api.supabase.com/v1/oauth/revoke");
      assert.deepEqual(JSON.parse(opts.body), {
        client_id: clientId,
        client_secret: secret,
        refresh_token: refresh,
      });
      return new Response(null, { status: 204 });
    },
  });
  for (const [action, result] of [
    ["refresh", rotated],
    ["revoke", { revoked: true }],
  ]) {
    const res = await handle(
      new Request("https://example.test/" + action, {
        method: "POST",
        body: JSON.stringify({ refresh_token: refresh }),
      })
    );
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), result);
  }
});

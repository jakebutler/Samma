const test = require("node:test");
const assert = require("node:assert/strict");
const { createHttpTransport } = require("../../../src/helpers/sync/transport/httpTransport");
const { encodePairing, parsePairing } = require("../../../src/helpers/sync/setup/pairing");
const data = {
  url: "https://fixture.supabase.co",
  publishable_key: "sb_publishable_fixture",
  code: "a".repeat(32),
  library_name: "Notes",
};

test("pairing round trip accepts pasted whitespace and refuses malformed or foreign origins", () => {
  const link = encodePairing("samma-dev", data);
  assert.deepEqual(parsePairing("samma-dev", " " + link + "\n"), data);
  for (const bad of [link + "=", link.replace("v1.", "v2."), "samma://pair#v1.e30"])
    assert.throws(() => parsePairing("samma-dev", bad));
  assert.throws(() => encodePairing("samma", { ...data, url: data.url + "@example.org" }));
});

test("signup, redeem, rotate and persist the rotated refresh token", async () => {
  let stored,
    calls = 0;
  const responses = [
    { access_token: "one", refresh_token: "first" },
    { device_id: "d" },
    null,
    { access_token: "two", refresh_token: "second" },
    [],
  ];
  const client = createHttpTransport({
    url: data.url,
    publishableKey: data.publishable_key,
    sessions: {
      set: (value) => {
        stored = value;
      },
      get: () => stored,
    },
    fetch: async (url, options) => {
      const i = calls++;
      if (!i) assert.deepEqual(JSON.parse(options.body), { data: { samma_invite: data.code } });
      if (i === 1) assert.ok(url.endsWith("/rpc/samma_redeem_invite"));
      if (i === 3) assert.deepEqual(JSON.parse(options.body), { refresh_token: "first" });
      if (i === 4) assert.equal(options.headers.Authorization, "Bearer two");
      return Response.json(responses[i], { status: i === 2 ? 401 : 200 });
    },
  });
  await client.signup(data.code);
  assert.deepEqual(await client.redeem(data.code, "Mac"), { device_id: "d" });
  assert.deepEqual(await client.listDevices(), []);
  assert.equal(stored, "second");
});

for (const [status, response, code] of [
  [540, {}, "paused"],
  [403, { message: "samma:not_a_device" }, "refused_device"],
  [400, {}, "refresh_failed"],
  [0, {}, "network"],
])
  test("maps " + code, async () => {
    const client = createHttpTransport({
      url: data.url,
      publishableKey: data.publishable_key,
      sessions: { get: () => "fixture" },
      fetch: async () => {
        if (!status) throw new Error("socket");
        return Response.json(response, { status });
      },
    });
    await assert.rejects(client.listDevices(), { code });
  });

test("hello reports an older server schema before the engine exchanges items", async () => {
  const client = createHttpTransport({
    url: data.url,
    publishableKey: data.publishable_key,
    minSchemaVersion: 5,
    sessions: { get: () => "fixture", set() {} },
    fetch: async (url) =>
      Response.json(
        url.includes("/token?")
          ? { access_token: "access", refresh_token: "refresh" }
          : { status: "ok", schema_version: 1 }
      ),
  });
  assert.deepEqual(await client.hello(1, {}), { status: "upgrade_needed" });
});
test("Cloud returns quota refusals and preserves the erased-library enrollment code", async () => {
  const client = createHttpTransport({
    url: data.url,
    publishableKey: data.publishable_key,
    sessions: { get: () => "fixture", set() {} },
    fetch: async (url) => {
      if (url.includes("/token?")) return Response.json({ access_token: "a", refresh_token: "r" });
      if (url.endsWith("/samma_cloud_enroll"))
        return Response.json({ message: "samma:library_erased" }, { status: 400 });
      return Response.json({ status: "library_full" });
    },
  });
  assert.deepEqual(await client.push({ items: [] }), { status: "library_full" });
  await assert.rejects(client.cloudEnroll("Mac"), { code: "library_erased" });
});

const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { createDb } = require("../../helpers/harness/db");
const { createSyncService } = require("../../../src/helpers/sync/service");
const { createHttpTransport } = require("../../../src/helpers/sync/transport/httpTransport");
const { cloudConfig } = require("../../../src/helpers/sync/setup/cloudConfig");
const cloud = {
  mode: "cloud",
  url: "https://fixture.supabase.co",
  publishableKey: "sb_publishable_fixture",
};

test("Cloud configuration requires a public key and secure project origin, with development-only aliases", () => {
  const local = {
    NEXT_PUBLIC_SAMMA_CLOUD_SUPABASE_URL: cloud.url,
    NEXT_PUBLIC_SAMMA_CLOUD_SUPABASE_PUBLISHABLE_KEY: cloud.publishableKey,
  };
  assert.equal(cloudConfig({}, false, local), null);
  assert.deepEqual(cloudConfig({}, true, local), cloud);
  assert.equal(cloudConfig({ SAMMA_CLOUD_SUPABASE_URL: cloud.url }), null);
});

test("email code and refresh persist rotation before authenticated requests", async () => {
  let stored,
    reply,
    calls = [];
  const client = createHttpTransport({
    ...cloud,
    sessions: {
      get: () => stored,
      async set(v) {
        await Promise.resolve();
        stored = v;
      },
    },
    fetch: async (url, options) => {
      calls.push([
        new URL(url).pathname,
        JSON.parse(options.body),
        options.headers.Authorization,
        stored,
      ]);
      assert.equal(options.redirect, "error");
      return reply.shift();
    },
  });
  reply = [
    Response.json({}),
    Response.json({ access_token: "first", refresh_token: "one" }),
    new Response(null, { status: 401 }),
    Response.json({ access_token: "second", refresh_token: "two" }),
    Response.json({ status: "erased" }),
  ];
  await client.requestCode("fixture@example.invalid");
  await client.verifyCode("fixture@example.invalid", "111111");
  await client.deleteCloud(true);
  assert.deepEqual(
    calls.map((c) => c[0]),
    [
      "/auth/v1/otp",
      "/auth/v1/verify",
      "/functions/v1/samma-cloud-delete",
      "/auth/v1/token",
      "/functions/v1/samma-cloud-delete",
    ]
  );
  assert.equal(calls[0][1].create_user, true);
  assert.equal(calls[1][1].type, "email");
  assert.deepEqual(calls.at(-1).slice(1), [
    { confirm: true, delete_account: true },
    "Bearer second",
    "two",
  ]);
  const conflict = { status: "conflict", policy: { dictation: false }, policy_rev: 3 };
  reply = [Response.json(conflict)];
  assert.deepEqual(await client.setPolicy({ epoch: 2, expectedRev: 1, policy: {} }), conflict);
  assert.deepEqual(calls.at(-1), [
    "/rest/v1/rpc/samma_set_policy",
    { p_epoch: 2, p_expected_rev: 1, p_policy: {} },
    "Bearer second",
    "two",
  ]);
  for (const [status, data, code] of [
    [403, {}, "invalid_code"],
    [429, {}, "rate_limited"],
    [403, { msg: "samma:enrollment_closed" }, "enrollment_closed"],
    [540, {}, "paused"],
  ]) {
    reply = [Response.json(data, { status })];
    await assert.rejects(client.verifyCode("fixture@example.invalid", "111111"), { code });
  }
});

test("Cloud enrollment persists consent, confirms local counts, binds on import, and keeps notes on deletion", async (t) => {
  const database = createDb(t);
  if (!database) return;
  const binding = {
    library_id: randomUUID(),
    instance_id: randomUUID(),
    device_id: randomUUID(),
    epoch: 1,
  };
  let attempts = 0;
  let enrolled = 0,
    erased = 0;
  database.saveNote("local", "");
  database.saveTranscription("spoken");
  database.setDictionary(["local"]);
  database.setSnippets([{ trigger: "local", replacement: "text" }]);
  database.createAction("Local", "", "prompt");
  const service = createSyncService({
    database,
    cloud,
    notify() {},
    makeEngine(opts) {
      const engine = require("../../../src/helpers/sync/engine").createSyncEngine(opts);
      return {
        ...engine,
        syncUntilQuiet: async () => ({
          status: ++attempts === 1 ? "library_full" : "rate_limited",
        }),
      };
    },
    secretCrypto: { encrypt: Buffer.from, decrypt: (b) => ({ value: b.toString() }) },
    makeTransport: ({ sessions }) => ({
      requestCode() {},
      verifyCode() {
        sessions.set("fixture");
      },
      cloudEnroll() {
        enrolled++;
        return binding;
      },
      inventory: () => ({ status: "ok", items: [], last_seq: 0 }),
      deleteCloud(deleteAccount) {
        assert.equal(deleteAccount, true);
        if (++erased === 1)
          throw Object.assign(new Error("account_delete_pending"), {
            code: "account_delete_pending",
          });
      },
    }),
  });
  t.after(() => service.close());
  await service.requestCloudCode("fixture@example.invalid");
  await assert.rejects(service.requestCloudCode("fixture@example.invalid"), /cooldown/);
  assert.equal((await service.verifyCloudCode("111111")).question, "cloud_consent");
  await assert.rejects(service.answer("import", "include"), /unexpected_answer/);
  const consent = await service.answer("cloud_consent", true);
  for (const type of ["notes", "dictations", "dictionaryWords", "snippets", "templates"])
    assert.equal(consent.counts[type], 1, type);
  assert.equal(enrolled, 0);
  const preview = await service.answer("cloud_confirm", true);
  assert.equal(preview.question, "import");
  for (const type of ["notes", "dictations", "dictionaryWords", "snippets", "templates"])
    assert.equal(preview.counts[type], 1, type);
  assert.equal(service.status().library, null);
  await service.answer("import", "skip");
  assert.equal(service.status().library.cloudOwner, true);
  assert.throws(() => service.deleteCloud(""), /confirmation_required/);
  assert.equal((await service.syncNow()).reason, "library_full");
  assert.equal((await service.syncNow()).reason, "rate_limited");
  await service.syncNow();
  assert.equal(attempts, 2);
  await assert.rejects(service.deleteCloud("DELETE", true), { code: "account_delete_pending" });
  assert.ok(service.status().library);
  await service.deleteCloud("DELETE", true);
  assert.equal(erased, 2);
  assert.equal(service.status().library, null);
  assert.equal(database.db.prepare("select count(*) as n from notes").get().n, 1);
});

test("Cloud invitations require the configured host and request consent before paired imports", async (t) => {
  const database = createDb(t);
  if (!database) return;
  const { encodePairing } = require("../../../src/helpers/sync/setup/pairing");
  const invite = {
    url: cloud.url,
    publishable_key: cloud.publishableKey,
    mode: "cloud",
    code: "0".repeat(32),
    library_name: "Samma",
  };
  const link = encodePairing("samma", invite);
  const binding = {
    library_id: randomUUID(),
    device_id: randomUUID(),
    instance_id: randomUUID(),
    epoch: 1,
  };
  let signupCount = 0, redeemCount = 0;
  const options = {
    database,
    protocol: "samma",
    notify() {},
    secretCrypto: { encrypt: Buffer.from, decrypt: (b) => ({ value: b.toString() }) },
    makeTransport: ({ sessions }) => ({
      signup: () => { signupCount++; sessions.set("fixture"); },
      redeem: () => { redeemCount++; return binding; },
      inventory: () => ({ status: "ok", items: [], last_seq: 0 }),
    }),
  };
  const disabled = createSyncService({ ...options, cloud: null });
  assert.throws(() => disabled.preview(link), /cloud_unconfigured/);
  disabled.close();
  const service = createSyncService({ ...options, cloud });
  t.after(() => service.close());
  assert.throws(
    () =>
      service.preview(
        encodePairing("samma", { ...invite, url: "https://other-fixture.supabase.co" })
      ),
    /invalid_pairing_link/
  );
  assert.equal((await service.join(link)).setup.question, "cloud_consent");
  await service.cancel();
  assert.deepEqual([signupCount, redeemCount], [0, 0]);
  await service.join(link);
  await service.answer("cloud_consent", true);
  await service.answer("cloud_confirm", true);
  await service.answer("import", "skip");
  assert.deepEqual([signupCount, redeemCount], [1, 1]);
  assert.equal(service.status().library.cloudOwner, false);
  assert.throws(() => service.deleteCloud("DELETE"), /confirmation_required/);
});

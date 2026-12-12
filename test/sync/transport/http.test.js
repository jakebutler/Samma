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

test("move RPCs post their named parameters and preserve refusal codes", async () => {
  const calls = [];
  const t = createHttpTransport({
    url: data.url,
    publishableKey: data.publishable_key,
    sessions: { get: () => "fixture", set() {} },
    fetch: async (url, options) => {
      if (url.includes("/token?")) return Response.json({ access_token: "a", refresh_token: "r" });
      const name = new URL(url).pathname.split("/rpc/samma_")[1];
      calls.push([name, JSON.parse(options.body)]);
      if (name === "move_cancel")
        return Response.json({ message: "samma:not_owner" }, { status: 403 });
      return Response.json({ status: name === "move_import" ? "library_full" : "ok" });
    },
  });
  const moveId = "m",
    epoch = 2;
  const src = { moveId, epoch },
    tag = { moveId };
  await t.moveFreeze({ ...src, target: { mode: "cloud" } });
  await t.moveExport({ ...src, afterSeq: 3 });
  await t.moveReceipts(src);
  await t.moveBlobs(src);
  await t.moveDigest(src);
  await t.moveFinish({ ...src, movedTo: { move_id: moveId } });
  await t.moveAbort(src);
  await t.movePurge({ ...tag, confirm: false });
  await t.moveAdopt({ ...tag, libraryId: "l", source: {} });
  assert.deepEqual(await t.moveImport({ ...tag, items: [], changes: [] }), {
    status: "library_full",
  });
  await t.moveImportReceipts({ ...tag, receipts: [] });
  await t.movePutBlobChunks({ ...tag, hash: "h", size: 1, chunkCount: 1, chunks: [] });
  await t.moveDigestTarget(tag);
  await t.moveCreateInvites({ ...tag, deviceIds: ["d"] });
  await t.moveActivate({ ...src, sourceDigest: "a", cutoffSeq: 4, chainHead: "b" });
  await t.moveStatus(tag);
  await assert.rejects(t.moveCancel(tag), { code: "not_owner" });
  const id = { p_move_id: moveId },
    frozen = { ...id, p_epoch: epoch };
  assert.deepEqual(calls, [
    ["move_freeze", { ...frozen, p_target: { mode: "cloud" } }],
    ["move_export", { ...frozen, p_after_seq: 3, p_limit: 500 }],
    ["move_receipts", frozen],
    ["move_blobs", { ...frozen, p_after_hash: null, p_limit: 500 }],
    ["move_digest", frozen],
    ["move_finish", { ...frozen, p_moved_to: { move_id: moveId } }],
    ["move_abort", frozen],
    ["move_purge", { ...id, p_confirm: false }],
    ["move_adopt", { ...id, p_library_id: "l", p_source: {} }],
    ["move_import", { ...id, p_items: [], p_changes: [] }],
    ["move_import_receipts", { ...id, p_receipts: [] }],
    ["move_put_blob_chunks", { ...id, p_hash: "h", p_size: 1, p_chunk_count: 1, p_chunks: [] }],
    ["move_digest_target", id],
    ["move_create_invites", { ...id, p_device_ids: ["d"] }],
    [
      "move_activate",
      {
        ...frozen,
        p_source_digest: "a",
        p_cutoff_seq: 4,
        p_chain_head: "b",
        p_policy: null,
        p_policy_rev: null,
      },
    ],
    ["move_status", id],
    ["move_cancel", id],
  ]);
});

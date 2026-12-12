const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash, randomUUID } = require("node:crypto");
const { startPgCluster } = require("../harness/pgCluster");

const {
  loadMigrations,
  applyMigrations,
} = require("../../../src/helpers/sync/setup/migrationRunner");

const hash = (data) => createHash("sha256").update(data).digest("hex");
const batch = (items) => ({
  writerId: randomUUID(),
  writerVersion: 1,
  batchNo: 1,
  epoch: 1,
  items,
  requestHash: hash(JSON.stringify(items)),
});
const create = (id, set, entity = "note") => ({
  id,
  entity,
  op: "create",
  set,
  expected: { lifecycle_rev: 0 },
});
function blob(bytes) {
  const chunks = [];
  for (let offset = 0; offset < bytes.length; offset += 1048576) {
    chunks.push({
      n: chunks.length,
      data: bytes.subarray(offset, offset + 1048576).toString("base64"),
    });
  }
  return { hash: hash(bytes), size: bytes.length, chunkCount: chunks.length, chunks };
}
const small = blob(Buffer.from("unreferenced"));
const ok = { status: "ok" };

async function retry(operation) {
  const result = await operation();
  assert.equal(result.status, "ok");
  assert.deepEqual(await operation(), result);
  return result;
}

async function asSession(h, user, sql, args = [], role = "authenticated") {
  const client = await h.pool.connect();
  try {
    await client.query("begin");
    await client.query("set local role " + role);
    await client.query("select set_config('request.jwt.claims',$1,true)", [
      JSON.stringify({
        sub: user.authUserId,
        session_id: user.sessionId,
        amr: user.amr,
        is_anonymous: user.isAnonymous,
      }),
    ]);
    const result = (await client.query("select " + sql + " as result", args)).rows[0].result;
    await client.query("commit");
    return result;
  } finally {
    await client.query("rollback");
    client.release();
  }
}

async function session(h, email = false) {
  const user = { authUserId: randomUUID(), sessionId: randomUUID(), isAnonymous: !email };
  if (email) user.amr = [{ method: "otp" }];
  await h.asOwner(
    "insert into auth.users(id,email,email_confirmed_at,is_anonymous) values($1,$2,now(),$3)",
    [user.authUserId, email ? "owner@example.test" : null, !email]
  );
  await h.asOwner("insert into auth.sessions values($1,$2)", [user.sessionId, user.authUserId]);
  return user;
}

async function owner(h) {
  if (h.mode === "own") return h.enrol(await h.createLibrary());
  const user = await session(h, true);
  const info = await asSession(h, user, "public.samma_cloud_enroll('{}')");
  return {
    ...user,
    libraryId: info.library_id,
    deviceId: info.device_id,
    transport: h.transport(user),
  };
}

const invite = (h, user) => asSession(h, user, "public.samma_create_invite()");
const redeem = (h, user, code) => h.transport(user).redeem(code, "Mac");
const hook = (h, code) =>
  asSession(
    h,
    {},
    "samma.before_user_created($1)",
    [{ user: { is_anonymous: true, user_metadata: { samma_invite: code } } }],
    "supabase_auth_admin"
  );

async function countContent(h, libraryId) {
  const tables = ["items", "changes", "blobs", "blob_chunks", "writer_receipts"];
  return (
    await h.asOwner(
      tables.map((table) => `select from samma.${table} where library_id=$1`).join(" union all "),
      [libraryId]
    )
  ).rowCount;
}

async function fullMove(from, to) {
  const mover = await owner(from),
    dest = await owner(to);
  const other = await from.enrol(mover.libraryId);
  const a = mover.transport,
    b = dest.transport;
  const moveId = randomUUID(),
    libraryId = mover.libraryId;
  const target = { mode: to.mode, instance_id: (await b.hello(1, {})).instance_id, url: "fixture" };
  const source = {
    mode: from.mode,
    instance_id: (await a.hello(1, {})).instance_id,
    url: "fixture",
  };
  const tag = { moveId },
    frozen = { moveId, epoch: 2 };
  assert.deepEqual(await a.moveStatus(tag), { status: "not_found" });
  const big = blob(Buffer.alloc(1048576 + 4, 65));
  for (const data of [small, big])
    assert.equal((await a.putBlobChunks({ epoch: 1, ...data })).complete, true);
  const note = randomUUID(),
    tomb = randomUUID(),
    future = randomUUID();
  const first = batch([
    create(note, { name: "old", clearMe: 1, body: { $blob: big.hash, size: big.size } }),
    create(tomb, { name: "deleted" }),
    create(future, { arbitrary: [1, 2] }, "future_kind"),
  ]);
  const checkpoint = await a.push(first);
  assert.equal(checkpoint.last_seq, 3);
  const prior = await a.hello(1, {});
  const last = batch([
    {
      id: note,
      entity: "note",
      op: "patch",
      expected: { lifecycle_rev: 1, fields: { name: 1, clearMe: 1 } },
      set: { name: "new" },
      clear: ["clearMe"],
      origin: { device_id: mover.deviceId, client_time: "fixture" },
    },
    { id: tomb, entity: "note", op: "delete", expected: { seq: 2 } },
  ]);
  const receipt = await a.push(last);
  assert.equal(receipt.last_seq, 5);
  // The library policy and a chat privacy tombstone both travel with the move.
  // Hello and pull equality after activation prove they arrived.
  assert.equal(
    (await a.setPolicy({ epoch: 1, expectedRev: 0, policy: { dictation_history: false } })).status,
    "ok"
  );
  await from.asOwner("update samma.items set withdrawn=true where library_id=$1 and id=$2", [
    libraryId,
    tomb,
  ]);
  const freeze = { epoch: 1, moveId, target };
  assert.deepEqual(await a.moveFreeze({ ...freeze, epoch: 0 }), {
    status: "stale_epoch",
    epoch: 1,
  });
  a.loseNextReplyAfterCommit();
  await assert.rejects(a.moveFreeze(freeze), { code: "network" });
  const head = await retry(() => a.moveFreeze(freeze));
  assert.equal(head.cutoff_seq, 5);
  assert.equal(head.epoch, 2);
  assert.deepEqual(await a.moveStatus(tag), { ...ok, role: "source", state: "frozen" });
  assert.equal(
    (await a.moveFreeze({ ...freeze, moveId: randomUUID(), epoch: 2 })).status,
    "move_conflict"
  );
  assert.equal((await a.moveExport({ ...freeze, afterSeq: 0 })).status, "stale_epoch");
  assert.equal((await a.movePurge({ ...tag, confirm: true })).status, "not_moved");
  const adopt = { moveId, libraryId, source };
  const peer = await to.enrol(dest.libraryId);
  const pairing = await invite(to, dest);
  const adopted = await retry(() => b.moveAdopt(adopt));
  assert.deepEqual(adopted, { ...ok, library_id: libraryId, epoch: 1, device_id: dest.deviceId });
  assert.equal((await peer.transport.hello(1, {})).library_id, libraryId);
  assert.equal(
    (await to.asOwner("select from samma.libraries where library_id=$1", [dest.libraryId]))
      .rowCount,
    0
  );
  assert.equal((await redeem(to, await session(to), pairing)).library_id, libraryId);
  if (to.mode === "cloud") {
    assert.equal(
      (await asSession(to, dest, "public.samma_cloud_enroll('{}')")).library_id,
      libraryId
    );
  }
  for (const [t, epoch] of [
    [a, 2],
    [b, 1],
  ]) {
    assert.equal((await t.push({ ...first, epoch })).status, "moved_or_frozen");
    assert.equal((await t.putBlobChunks({ ...small, epoch })).status, "moved_or_frozen");
  }
  let afterSeq = 0;
  const items = [],
    changes = [];
  do {
    const page = await retry(() => a.moveExport({ ...frozen, afterSeq, limit: 2 }));
    assert.ok(page.changes.length <= 2);
    items.push(...page.items);
    changes.push(...page.changes);
    await retry(() => b.moveImport({ moveId, items: page.items, changes: page.changes }));
    afterSeq = page.next_after_seq;
  } while (afterSeq !== null);
  assert.deepEqual(
    items.map((i) => i.seq),
    [3, 4, 5]
  );
  assert.deepEqual(
    changes.map((c) => c.seq),
    [1, 2, 3, 4, 5]
  );
  assert.ok(items[2].deleted_at);
  assert.deepEqual(items[1].field_revs, { name: 4, clearMe: 4, body: 1 });
  assert.equal(items[0].entity, "future_kind");
  assert.deepEqual(await b.moveAdopt(adopt), adopted);
  assert.equal(
    (await b.moveImport({ moveId, items: [{ ...items[1], fields: {} }], changes: [] })).status,
    "mismatch"
  );
  assert.equal(
    (await b.moveImport({ moveId, items: [], changes: [{ ...changes[0], chain: hash("other") }] }))
      .status,
    "mismatch"
  );
  const { receipts } = await retry(() => a.moveReceipts(frozen));
  assert.equal(receipts.length, 2);
  await retry(() => b.moveImportReceipts({ moveId, receipts }));
  assert.equal(
    (await b.moveImportReceipts({ moveId, receipts: [{ ...receipts[0], outcome: {} }] })).status,
    "mismatch"
  );
  const digest = await retry(() => a.moveDigest(frozen));
  const activate = {
    moveId,
    sourceDigest: digest.digest,
    policy: digest.policy,
    policyRev: digest.policy_rev,
    epoch: head.epoch,
    cutoffSeq: head.cutoff_seq,
    chainHead: head.chain_head,
  };
  assert.equal((await b.moveActivate(activate)).status, "digest_mismatch");
  let afterHash = null;
  const copied = [];
  do {
    const page = await retry(() => a.moveBlobs({ ...frozen, afterHash, limit: 1 }));
    const [{ hash, size, chunk_count: chunkCount }] = page.blobs;
    copied.push(hash);
    for (let n = 0; n < chunkCount; n++) {
      const { chunks } = await a.getBlob({ epoch: 2, hash, fromChunk: n, maxChunks: 1 });
      await retry(() => b.movePutBlobChunks({ moveId, hash, size, chunkCount, chunks }));
    }
    afterHash = page.next_after_hash;
  } while (afterHash !== null);
  assert.deepEqual(copied, [big.hash, small.hash].sort());
  const { policy, policy_rev: policyRev, ...content } = digest;
  assert.deepEqual([policy, policyRev], [{ dictation_history: false }, 1]);
  assert.deepEqual(await retry(() => b.moveDigestTarget(tag)), content);
  assert.equal(digest.items, 3);
  assert.equal(digest.blobs, 2);
  for (const change of [
    { sourceDigest: hash("wrong") },
    { chainHead: hash("wrong") },
    { cutoffSeq: 4 },
  ]) {
    assert.deepEqual(await b.moveActivate({ ...activate, ...change }), {
      status: "digest_mismatch",
    });
    assert.equal((await b.hello(1, {})).state, "frozen");
  }
  const second = randomUUID();
  const ids = [other.deviceId, second];
  const generate = () => b.moveCreateInvites({ moveId, deviceIds: [...ids, second] });
  const original = await generate();
  const expiries = async () =>
    (
      await to.asOwner(
        "select source_device_id, expires_at::text from samma.invites where move_id=$1 order by source_device_id",
        [moveId]
      )
    ).rows;
  const issued = await expiries();
  b.loseNextReplyAfterCommit();
  await assert.rejects(generate(), { code: "network" });
  const { invites } = await generate();
  assert.deepEqual(await expiries(), issued);
  assert.deepEqual(Object.keys(invites).sort(), [...ids].sort());
  const code = invites[other.deviceId];
  assert.match(code, /^[a-f0-9]{32}$/);
  assert.ok((await hook(to, original.invites[other.deviceId])).error);
  assert.deepEqual(await b.moveStatus(tag), {
    ...ok,
    role: "target",
    state: "importing",
    pending_device_ids: [...ids].sort(),
  });
  const records = await to.asOwner(
    `select count(*)::int n,bool_and(expires_at between now()+interval '29 days'
    and now()+interval '30 days') expiry,
    bool_and(encode(code_hash,'hex')=m.invites->>source_device_id::text
      and code_hash=sha256(convert_to($3::jsonb->>source_device_id::text,'UTF8'))) digests
    from samma.invites join samma.moves m using(library_id,move_id)
    where library_id=$1 and move_id=$2`,
    [libraryId, moveId, invites]
  );
  assert.deepEqual(records.rows, [{ n: 2, expiry: true, digests: true }]);
  for (let i = 0; i < 5; i++) await invite(to, dest);
  await assert.rejects(invite(to, dest), /invite_limit/);
  b.loseNextReplyAfterCommit();
  await assert.rejects(b.moveActivate(activate), { code: "network" });
  assert.deepEqual(await retry(() => b.moveActivate(activate)), { ...ok, epoch: 2 });
  assert.equal((await b.moveCancel(tag)).status, "already_activated");
  assert.deepEqual(await b.moveAdopt(adopt), adopted);
  assert.equal((await b.moveImport({ moveId, items: [], changes: [] })).status, "not_importing");
  assert.equal((await generate()).status, "not_importing");
  const hello = await b.hello(1, {}, prior.last_seq, prior.chain_head);
  assert.deepEqual(hello, {
    ...(await a.hello(1, {}, prior.last_seq, prior.chain_head)),
    state: "active",
    instance_id: target.instance_id,
    device_id: dest.deviceId,
  });
  assert.equal(hello.cursor_ok, true);
  assert.equal(hello.chain_head, head.chain_head);
  for (const cursor of [0, 1, 2, 3, 4, 5]) {
    const args = { epoch: 2, cursor, maxItems: 1 };
    assert.deepEqual(await b.pull(args), await a.pull(args));
  }
  assert.deepEqual(await b.inventory({ epoch: 2 }), await a.inventory({ epoch: 2 }));
  assert.deepEqual(
    await b.getBlob({ epoch: 2, hash: big.hash }),
    await a.getBlob({ epoch: 2, hash: big.hash })
  );
  assert.deepEqual(await b.push({ ...last, epoch: 2 }), receipt);
  assert.deepEqual(await b.push({ ...first, epoch: 2 }), checkpoint);
  const movedTo = {
    ...target,
    move_id: moveId,
    publishable_key: "fixture",
    invites,
    region: null,
    library_name: null,
    invites_expire_at: new Date(Date.now() + 30 * 86400000).toISOString(),
  };
  for (const invalid of [
    { instance_id: randomUUID() },
    { invites: undefined },
    { invites: { [second]: {} } },
  ]) {
    assert.deepEqual(await a.moveFinish({ ...frozen, movedTo: { ...movedTo, ...invalid } }), {
      status: "invalid_request",
    });
    assert.equal((await a.moveStatus(tag)).state, "frozen");
  }
  await retry(() => a.moveFinish({ ...frozen, movedTo }));
  assert.equal((await a.moveAbort(frozen)).status, "not_frozen");
  const redirect = { ...movedTo, invites: { [other.deviceId]: code } };
  for (const reply of [
    await other.transport.hello(1, {}),
    await other.transport.push({ ...first, epoch: 2 }),
    await other.transport.putBlobChunks({ ...small, epoch: 2 }),
    await other.transport.setPolicy({ epoch: 2, expectedRev: 1, policy: {} }),
  ]) {
    assert.equal(reply.state, "moved");
    assert.deepEqual(reply.moved_to, redirect);
  }
  assert.deepEqual((await a.hello(1, {})).moved_to.invites, {});
  assert.deepEqual(await hook(to, code), {});
  const follower = await session(to);
  const binding = await redeem(to, follower, code);
  assert.equal(binding.library_id, libraryId);
  assert.deepEqual(await redeem(to, follower, code), binding);
  assert.ok((await hook(to, code)).error);
  await assert.rejects(redeem(to, await session(to), code), { code: "invalid_invite" });
  await to.asOwner(
    "update samma.invites set expires_at=now() where move_id=$1 and source_device_id=$2",
    [moveId, second]
  );
  assert.ok((await hook(to, invites[second])).error);
  await assert.rejects(redeem(to, await session(to), invites[second]), { code: "invalid_invite" });
  assert.deepEqual(await b.moveStatus(tag), {
    ...ok,
    role: "target",
    state: "activated",
    pending_device_ids: [second],
  });
  assert.equal((await a.movePurge({ ...tag, confirm: false })).status, "confirmation_required");
  assert.ok(await countContent(from, libraryId));
  await invite(from, mover);
  await retry(() => a.movePurge({ ...tag, confirm: true }));
  assert.equal(await countContent(from, libraryId), 0);
  assert.equal(
    (
      await from.asOwner("select from samma.invites where library_id=$1 and redeemed_by is null", [
        libraryId,
      ])
    ).rowCount,
    0
  );
  assert.deepEqual((await other.transport.hello(1, {})).moved_to, redirect);
  assert.deepEqual(await a.moveStatus(tag), { ...ok, role: "source", state: "moved" });
  assert.equal((await b.push({ ...batch([create(randomUUID(), {})]), epoch: 2 })).last_seq, 6);
}

test("verified moves between independent databases", async (t) => {
  const own = await startPgCluster(t);
  if (!own) return;
  own.mode = "own";
  await t.test("the Mac mover and an offline follower switch between own instances", async (t) => {
    const target = await own.startPeer(t);
    await macMove(t, own, target);
  });
  await t.test(
    "an existing Cloud library upgrades with its sessions and data intact",
    async (t) => {
      const cloud = await own.startPeer(t, { migrate: false });
      cloud.mode = "cloud";
      const migrations = loadMigrations(cloud.migrationsDir);
      const index = migrations.findIndex(({ name }) => name.endsWith("_moves.sql"));
      const apply = (list) =>
        applyMigrations({ query: cloud.asOwner, migrations: list, appliedBy: "upgrade test" });
      await apply(migrations.slice(0, index));
      await cloud.asOwner("update samma.instance set mode='cloud'");
      const { transport } = await owner(cloud);
      const request = batch([create(randomUUID(), { body: "before upgrade" })]);
      const receipt = await transport.push(request);
      const before = await transport.hello(1, {});
      await apply(migrations.slice(index));
      assert.deepEqual(await transport.hello(1, {}), {
        ...before,
        schema_version: migrations.at(-1).version,
      });
      assert.deepEqual(await transport.push(request), receipt);
      assert.equal((await cloud.asOwner("select samma.samma_self_test() as ok")).rows[0].ok, true);
      await t.test("own to Cloud", () => fullMove(own, cloud));
      await t.test("Cloud to own", () => fullMove(cloud, own));
      await t.test("cancel before abort preserves the source and fences stale retries", () =>
        cancellation(own, cloud)
      );
      await t.test("racing activation and cancellation leave one terminal outcome", async () => {
        const { transport, libraryId } = await owner(cloud);
        const moveId = randomUUID();
        await transport.moveAdopt({ moveId, libraryId, source: {} });
        const activation = {
          moveId,
          sourceDigest: hash("chain:\n"),
          cutoffSeq: 0,
          chainHead: "",
          epoch: 2,
        };
        const [activate, cancel] = await Promise.all([
          transport.moveActivate(activation),
          transport.moveCancel({ moveId }),
        ]);
        const { state } = await transport.moveStatus({ moveId });
        if (state === "activated") {
          assert.deepEqual(activate, { ...ok, epoch: 2 });
          assert.equal(cancel.status, "already_activated");
        } else {
          assert.equal(state, "cancelled");
          assert.deepEqual(cancel, ok);
          assert.equal(activate.status, "not_importing");
        }
        assert.deepEqual(await transport.moveActivate(activation), activate);
        assert.deepEqual(await transport.moveCancel({ moveId }), cancel);
      });
      for (const h of [cloud, own]) {
        await t.test(
          h.mode + " adoption requires an empty library and isolates other memberships",
          () => adoption(h)
        );
      }
      await t.test(
        "Cloud owner, budget, quota, digest, import limits, history gaps and erase",
        () => cloudGuards(cloud)
      );
    }
  );
});

async function cancellation(from, to) {
  const src = await owner(from),
    dst = await owner(to);
  const a = src.transport,
    b = dst.transport;
  const moveId = randomUUID(),
    libraryId = src.libraryId,
    tag = { moveId };
  const createRequest = batch([create(randomUUID(), { v: "first" })]);
  await a.push(createRequest);
  const { epoch } = await a.moveFreeze({ moveId, epoch: 1, target: {} });
  const page = await a.moveExport({ moveId, epoch, afterSeq: 0 });
  const { receipts } = await a.moveReceipts({ moveId, epoch });
  const adopt = { moveId, libraryId, source: {} };
  const adopted = await b.moveAdopt(adopt);
  await b.moveImport({ ...tag, ...page });
  await b.moveImportReceipts({ moveId, receipts });
  await b.movePutBlobChunks({ ...tag, ...small });
  const id = randomUUID();
  const { invites } = await b.moveCreateInvites({ moveId, deviceIds: [id] });
  assert.ok(await countContent(to, libraryId));
  await retry(() => b.moveCancel(tag));
  assert.equal(await countContent(to, libraryId), 0);
  assert.ok((await hook(to, invites[id])).error);
  assert.equal((await b.hello(1, {})).state, "frozen");
  assert.deepEqual(await b.moveAdopt(adopt), adopted);
  assert.equal((await b.moveStatus(tag)).state, "cancelled");
  assert.equal((await b.moveImport({ ...tag, ...page })).status, "not_importing");
  assert.deepEqual(await retry(() => a.moveAbort({ moveId, epoch })), { ...ok, epoch: 3 });
  assert.equal((await a.moveStatus(tag)).state, "aborted");
  assert.equal((await a.hello(1, {})).state, "active");
  assert.equal((await a.push({ ...batch([]), epoch: 3 })).status, "ok");
  assert.equal((await a.moveFreeze({ moveId, epoch: 3, target: {} })).status, "move_conflict");
  const next = { moveId: randomUUID(), libraryId, source: {} };
  assert.equal((await b.moveAdopt(next)).status, "ok");
  await b.movePutBlobChunks({ ...next, ...small });
  assert.deepEqual(await b.moveCancel(tag), ok);
  assert.ok(await countContent(to, libraryId));
  assert.equal((await b.moveStatus(next)).state, "importing");
  assert.equal(
    (
      await b.moveActivate({
        moveId,
        sourceDigest: hash("chain:\n"),
        cutoffSeq: 0,
        chainHead: "",
        epoch,
      })
    ).status,
    "not_importing"
  );
}

async function adoption(h) {
  const dest = await owner(h),
    stranger = await owner(h);
  const tag = { moveId: randomUUID() },
    b = dest.transport,
    c = stranger.transport;
  assert.deepEqual(await b.moveAdopt({ ...tag, libraryId: stranger.libraryId, source: {} }), {
    status: "library_exists",
  });
  assert.equal((await b.hello(1, {})).library_id, dest.libraryId);
  const adopt = { ...tag, libraryId: dest.libraryId, source: {} };
  await retry(() => b.moveAdopt(adopt));
  assert.equal((await c.moveAdopt(adopt)).status, "library_exists");
  assert.equal((await c.moveImportReceipts({ ...tag, receipts: [] })).status, "not_importing");
  assert.equal((await c.moveCreateInvites({ ...tag, deviceIds: [] })).status, "not_importing");
  assert.equal(
    (
      await c.moveActivate({
        ...tag,
        epoch: 2,
        sourceDigest: hash("chain:\n"),
        chainHead: "",
        cutoffSeq: 0,
      })
    ).status,
    "not_importing"
  );
  assert.deepEqual(await c.moveStatus(tag), { status: "not_found" });
  assert.equal((await c.moveImport({ ...tag, items: [], changes: [] })).status, "not_importing");
  assert.equal((await c.moveDigestTarget(tag)).status, "not_importing");
  assert.equal((await c.moveCancel(tag)).status, "not_importing");
  assert.equal((await c.movePutBlobChunks({ ...tag, ...small })).status, "not_importing");
  assert.equal((await b.moveStatus(tag)).state, "importing");
  const expected = hash("chain:\n");
  assert.deepEqual(await b.moveDigestTarget(tag), {
    ...ok,
    items: 0,
    blobs: 0,
    digest: expected,
    cutoff_seq: 0,
  });
  await retry(() =>
    b.moveActivate({ ...tag, sourceDigest: expected, chainHead: "", cutoffSeq: 0, epoch: 2 })
  );
  const src = { moveId: randomUUID(), epoch: 1 };
  await c.moveFreeze({ ...src, target: {} });
  for (const method of [
    "moveExport",
    "moveReceipts",
    "moveBlobs",
    "moveDigest",
    "moveFinish",
    "moveAbort",
  ])
    assert.equal(
      (await b[method]({ ...src, epoch: 2, afterSeq: 0, movedTo: {} })).status,
      "not_frozen",
      method
    );
  assert.equal((await b.movePurge({ ...src, confirm: true })).status, "not_moved");
  for (const fill of [
    (t) => t.push(batch([])),
    (t) => t.push(batch([create(randomUUID(), {})])),
    (t) => t.putBlobChunks({ ...small, epoch: 1, chunks: [] }),
  ]) {
    const { transport } = await owner(h);
    assert.equal((await fill(transport)).status, "ok");
    assert.equal(
      (await transport.moveAdopt({ ...tag, libraryId: randomUUID(), source: {} })).status,
      "not_empty"
    );
  }
}

async function cloudGuards(h) {
  const dest = await owner(h),
    t = dest.transport;
  const pair = await session(h);
  await redeem(h, pair, await invite(h, dest));
  const tag = { moveId: randomUUID() },
    adopt = { ...tag, libraryId: dest.libraryId, source: {} };
  const paired = h.transport(pair);
  const args = {
    ...adopt,
    epoch: 1,
    target: {},
    deviceIds: [],
    ...small,
    changes: [],
    items: [],
    receipts: [],
  };
  for (const method of Object.keys(paired).filter((key) => key.startsWith("move"))) {
    await assert.rejects(paired[method](args), { code: "not_owner" }, method);
  }
  await assert.rejects(h.transport({ ...dest, amr: [] }).moveAdopt(adopt), { code: "not_owner" });
  assert.equal((await t.moveAdopt(adopt)).status, "ok");
  const item = {
    id: randomUUID(),
    entity: "note",
    seq: 1,
    lifecycle_rev: 1,
    fields: { v: "body" },
    field_revs: { v: 1 },
    created_at: "2026-01-01T00:00:00Z",
  };
  const change = { seq: 1, item_id: item.id, chain: hash("fixture") };
  const data = { ...tag, items: [item], changes: [change] };
  await h.asOwner("update samma.instance set library_byte_limit=1");
  assert.deepEqual(await t.moveImport(data), { status: "library_full" });
  assert.deepEqual(await t.movePutBlobChunks({ ...tag, ...small }), { status: "library_full" });
  assert.equal(await countContent(h, dest.libraryId), 0);
  assert.equal(
    (
      await h.asOwner("select write_count from samma.libraries where library_id=$1", [
        dest.libraryId,
      ])
    ).rows[0].write_count > 0,
    true
  );
  await h.asOwner(
    "update samma.instance set library_byte_limit=16777216,library_writes_per_minute=1"
  );
  for (const call of [
    () => t.moveImport(data),
    () => t.moveImportReceipts({ ...tag, receipts: [] }),
    () => t.movePutBlobChunks({ ...tag, ...small }),
  ]) {
    // Spend the shared budget using the standard push path. Retry once if
    // the UTC minute happened to roll over between requests.
    let reply;
    for (let attempt = 0; attempt < 2; attempt++) {
      await t.push(batch([]));
      reply = await call();
      if (reply.status === "rate_limited") break;
    }
    assert.equal(reply.status, "rate_limited");
  }
  await h.asOwner("update samma.instance set library_writes_per_minute=120");
  assert.equal((await t.moveImport({ ...data, items: Array(501).fill(item) })).status, "too_large");
  assert.equal(
    (await t.moveImport({ ...data, items: [{ ...item, fields: { v: "a".repeat(4194304) } }] }))
      .status,
    "too_large"
  );
  assert.equal(
    (await t.moveImport({ ...data, changes: [change, { ...change, chain: hash("different") }] }))
      .status,
    "mismatch"
  );
  assert.equal(await countContent(h, dest.libraryId), 0);
  assert.deepEqual(await t.moveImport(data), ok);
  const bad = { ...small, chunks: [{ n: 0, data: Buffer.alloc(small.size).toString("base64") }] };
  assert.deepEqual(await t.movePutBlobChunks({ ...tag, ...bad }), {
    status: "invalid_request",
    code: "hash_mismatch",
  });
  assert.deepEqual(await t.movePutBlobChunks({ ...tag, ...small }), ok);
  const expected = hash(
    `${item.id}:note:1:1:false:{"v": 1}:${hash('{"entity": "note", "fields": {"v": "body"}, "deleted": false}')}:false\nchain:${change.chain}\nblob:${small.hash}:${small.size}\n`
  );
  assert.equal((await t.moveDigestTarget(tag)).digest, expected);
  const gaps = { ...tag, items: [{ ...item, seq: 3, id: randomUUID() }], changes: [] };
  gaps.changes = [{ ...change, seq: 3, item_id: gaps.items[0].id }];
  assert.deepEqual(await t.moveImport(gaps), ok);
  const { digest } = await t.moveDigestTarget(tag);
  assert.deepEqual(
    await t.moveActivate({
      ...tag,
      sourceDigest: digest,
      cutoffSeq: 3,
      chainHead: change.chain,
      epoch: 2,
    }),
    { status: "digest_mismatch" }
  );
  assert.equal((await asSession(h, dest, "public.samma_erase_library(true)")).status, "erased");
  assert.equal(
    (await h.asOwner("select from samma.moves where library_id=$1", [dest.libraryId])).rowCount,
    0
  );
}

// Only provisioning and the Auth signup endpoint are simulated. The two
// controllers use real SQLite journals, pg transports, the hook and redemption.
async function macMove(t, from, to) {
  const { createDb } = require("../../helpers/harness/db");
  const { createSyncEngine } = require("../../../src/helpers/sync/engine");
  const { createMoveController } = require("../../../src/helpers/sync/move");
  const { createSetup } = require("../../../src/helpers/sync/setup/setup");
  const { createSecretStore } = require("../../../src/helpers/sync/setup/secretStore");
  const backend = () => ({
    mode: "own",
    region: "americas",
    url: "https://" + randomUUID() + ".supabase.co",
    publishableKey: "fixture",
  });
  const source = backend(),
    target = backend();
  const libraryId = await from.createLibrary();
  const dest = await to.enrol(await to.createLibrary());
  const destination = await dest.transport.hello(1, {});
  const connections = new Map([[dest.sessionId, dest.transport]]);
  async function mac(name) {
    const database = createDb(t);
    if (!database) return;
    const { db } = database;
    createSetup({ db });
    const device = await from.enrol(libraryId, name);
    connections.set(device.sessionId, device.transport);
    const secret = createSecretStore(db, {
      encrypt: (value) => Buffer.from(value),
      decrypt: (bytes) => ({ value: bytes.toString() }),
    });
    secret("device-session").set(device.sessionId);
    const current = () => connections.get(secret("device-session").get());
    let engine = createSyncEngine({
      db: database,
      transport: current(),
      binding: { ...(await current().hello(1, {})), backend: source },
    });
    const sync = () => engine.syncUntilQuiet();
    const controller = createMoveController({
      db,
      secret,
      source: current,
      sync,
      deviceName: name,
      migrationVersion: destination.schema_version,
      payloadKinds: [],
      changed() {},
      switched() {
        engine = createSyncEngine({ db: database, transport: current() });
      },
      client(backend, key) {
        const stored = secret(key);
        if (stored.get()) return connections.get(stored.get());
        // The follower has no destination identity until the hook accepts
        // its own code. All requests after signup use this new session.
        assert.equal(backend.url, target.url);
        const client = {
          async signup(code) {
            assert.deepEqual(await hook(to, code), {});
            const user = await session(to);
            const transport = to.transport(user);
            connections.set(user.sessionId, transport);
            stored.set(user.sessionId);
            Object.assign(client, transport);
          },
        };
        return client;
      },
    });
    return {
      db,
      device,
      secret,
      sync,
      controller,
      binding: () => db.prepare("select * from sync_binding").get(),
      pending: () =>
        db
          .prepare("select writer_id,batch_no,request_bytes from sync_ops where state<>'done'")
          .get(),
    };
  }
  const mover = await mac("Mover");
  if (!mover) return;
  const follower = await mac("Offline");
  const id = randomUUID();
  mover.db
    .prepare("insert into notes(title,content,space_id,client_note_id) values (?,?,?,?)")
    .run("Queued", "Initial".repeat(10000), mover.binding().space_id, id);
  assert.equal((await mover.sync()).status, "quiet");
  const { hash: originalBlob } = mover.db.prepare("select hash from sync_blobs").get();
  assert.equal((await follower.sync()).status, "quiet");
  const edit = follower.db.prepare("update notes set content=? where client_note_id=?");
  edit.run("Committed before the cutoff", id);
  const transport = follower.device.transport;
  const push = transport.push;
  transport.push = (request) => {
    transport.push = push;
    transport.loseNextReplyAfterCommit();
    return push(request);
  };
  assert.equal((await follower.sync()).status, "network");
  const pending = follower.pending();
  assert.ok(pending);
  edit.run("Typed offline", id);
  const before = follower.binding();
  const moveId = randomUUID();
  mover.controller.begin(target, "mover", moveId);
  mover.secret("move-session").set(dest.sessionId);
  mover.controller.prepared({ binding: destination, backend: target });
  await mover.controller.resume();
  const moved = mover.controller.status();
  assert.equal(moved.state, "switched", moved.error);
  assert.equal(moved.verified, true);
  assert.deepEqual(moved.pendingDevices, [{ id: before.device_id, name: "Offline" }]);
  assert.equal(mover.binding().instance_id, destination.instance_id);
  assert.equal((await mover.sync()).status, "quiet");
  // The earlier body is no longer referenced, but the mover must copy it.
  assert.equal((await dest.transport.getBlob({ epoch: 2, hash: originalBlob })).status, "ok");
  const pointer = await follower.sync();
  assert.equal(pointer.status, "moved");
  assert.deepEqual(Object.keys(pointer.moved_to.invites), [before.device_id]);
  await follower.controller.follow(pointer.moved_to);
  assert.equal(follower.controller.status().state, "switched");
  const after = follower.binding();
  assert.equal(after.instance_id, destination.instance_id);
  assert.notEqual(after.device_id, before.device_id);
  for (const key of ["library_id", "writer_id", "cursor", "chain", "epoch"])
    assert.equal(after[key], before[key]);
  assert.deepEqual(follower.pending(), pending);
  assert.equal((await follower.sync()).status, "quiet");
  assert.equal(follower.pending(), undefined);
  assert.equal(follower.binding().writer_id, before.writer_id);
  assert.equal(follower.binding().epoch, 2);
  assert.equal((await mover.sync()).status, "quiet");
  assert.equal(
    mover.db.prepare("select content from notes where client_note_id=?").get(id).content,
    "Typed offline"
  );
  await mover.controller.refreshPending();
  assert.deepEqual(mover.controller.status().pendingDevices, []);
  const cutoff = (await mover.device.transport.hello(1, {})).last_seq;
  assert.equal((await dest.transport.hello(2, {})).last_seq, cutoff + 1);
}

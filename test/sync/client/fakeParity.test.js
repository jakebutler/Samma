const test = require("node:test");
const assert = require("node:assert/strict");
const { FakeServer, pgJson, jsonbSize } = require("../fakeServer");
const { startPgCluster } = require("../harness/pgCluster");
const { uuidv5 } = require("../../../src/helpers/sync/ids");
const { hashJson, sha256 } = require("../../../src/helpers/sync/canonicalJson");

test("fake server matches the real PostgreSQL contract on receipts, revisions, folders, blobs, paging and hashes", async (t) => {
  const pg = await startPgCluster(t);
  if (!pg) return;
  const libraryId = await pg.createLibrary();
  const device = await pg.enrol(libraryId);
  const hello = await device.transport.hello(1, {}, 0, "");
  const fake = new FakeServer({ libraryId, instanceId: hello.instance_id });
  const transport = fake.transport({ deviceId: device.deviceId });
  assert.deepEqual(await transport.hello(1, {}, 0, ""), hello);
  const boundary = { ["é".repeat(2043)]: true };
  assert.equal(Buffer.byteLength(pgJson(boundary)), 4096);
  for (const args of [
    { epoch: 0, expectedRev: 0, policy: {} },
    { epoch: 1, expectedRev: 0, policy: [] },
    { epoch: 1, expectedRev: 0, policy: { dictation: 1 } },
    { epoch: 1, expectedRev: 0, policy: { ...boundary, a: true } },
    { epoch: 1, expectedRev: 0, policy: boundary },
    { epoch: 1, expectedRev: 0, policy: {} },
    { epoch: 1, expectedRev: 1, policy: { dictation: false } },
  ]) {
    assert.deepEqual(await transport.setPolicy(args), await device.transport.setPolicy(args));
  }
  assert.deepEqual(await transport.hello(1, {}), await device.transport.hello(1, {}));
  const id = (key) => uuidv5(libraryId, key);
  let batchNo = 0;
  async function push(items) {
    const args = {
      epoch: 1,
      writerId: id("writer"),
      writerVersion: 1,
      batchNo: ++batchNo,
      requestHash: hashJson(items),
      items,
    };
    const real = await device.transport.push(args);
    assert.deepEqual(await transport.push(args), real);
    assert.deepEqual(await transport.push(args), await device.transport.push(args));
    return real;
  }
  const create = (key, entity, fields) => ({
    id: id(key),
    entity,
    op: "create",
    expected: { lifecycle_rev: 0, seq: 0, fields: {} },
    set: fields,
    clear: [],
  });
  const a = create("note", "note", {
    title: "Title",
    body: "Body",
    extra: { ten: 1e30, two: "ok" },
  });
  const root = create("root", "folder", { name: "Root" });
  const other = create("other", "folder", { name: "root" });
  await push([a, root, other]);
  const patch = {
    ...a,
    op: "patch",
    expected: { lifecycle_rev: 1, seq: 1, fields: { title: 1 } },
    set: { title: "Renamed" },
  };
  await push([patch]);
  await push([patch]);
  const equivalentName = {
    ...other,
    op: "patch",
    expected: { lifecycle_rev: 3, seq: 3, fields: { name: 3 } },
    set: { name: "root" },
  };
  await push([equivalentName]);
  const child = create("child", "folder", { name: "Child", parent_id: root.id });
  await push([child]);
  const removeRoot = {
    ...root,
    op: "delete",
    set: {},
    expected: { seq: 2, lifecycle_rev: 2, fields: {} },
  };
  assert.equal((await push([removeRoot])).results[0].code, "folder_graph");
  const removeChild = {
    ...child,
    op: "delete",
    set: {},
    expected: { seq: 5, lifecycle_rev: 5, fields: {} },
  };
  await push([removeChild, removeRoot]);
  const blob = Buffer.from(JSON.stringify("Blob body"));
  const hash = sha256(blob);
  const blobArgs = {
    epoch: 1,
    hash,
    size: blob.length,
    chunkCount: 1,
    chunks: [{ n: 0, data: blob.toString("base64") }],
  };
  assert.deepEqual(
    await transport.putBlobChunks(blobArgs),
    await device.transport.putBlobChunks(blobArgs)
  );
  assert.deepEqual(
    await transport.getBlob({ epoch: 1, hash }),
    await device.transport.getBlob({ epoch: 1, hash })
  );
  await push([
    {
      ...patch,
      expected: { lifecycle_rev: 1, seq: 4, fields: { body: 1 } },
      set: { body: { $blob: hash, size: blob.length } },
    },
  ]);
  // A legacy/imported duplicate name forces a server-generated rename on a
  // patch touching only sort_order. Check both the receipt and stored revision.
  const first = create("legacy-a", "folder", { name: "Legacy" });
  const second = create("legacy-b", "folder", { name: "Other" });
  const created = (await push([first, second])).results[1];
  await pg.pool.query(
    "UPDATE samma.items SET fields=jsonb_set(fields,'{name}',to_jsonb('Legacy'::text)) WHERE library_id=$1 AND id=$2",
    [libraryId, second.id]
  );
  fake.items.get(second.id).fields.name = "Legacy";
  const renamed = (
    await push([
      {
        ...second,
        op: "patch",
        expected: { lifecycle_rev: created.lifecycle_rev, fields: {} },
        set: { sort_order: 2 },
      },
    ])
  ).results[0];
  assert.equal(renamed.fields.name, "Legacy (2)");
  assert.equal(renamed.field_revs.name, renamed.seq);
  const stale = (
    await push([
      {
        ...second,
        op: "patch",
        expected: { lifecycle_rev: created.lifecycle_rev, fields: { name: created.seq } },
        set: { name: "Old revision" },
      },
    ])
  ).results[0];
  assert.equal(stale.outcome, "conflict");
  const builtin = create("folder:default:personal", "folder", {
    name: "Personal",
    default_key: "personal",
  });
  await push([builtin]);
  assert.equal((await push([builtin])).results[0].outcome, "equivalent");
  assert.equal(
    (await push([{ ...builtin, set: { ...builtin.set, name: "Renamed" } }])).results[0].outcome,
    "conflict"
  );
  assert.equal(
    (await push([{ ...builtin, id: id("noncanonical-default") }])).results[0].code,
    "default_key_mismatch"
  );
  assert.deepEqual(
    fake.broadcasts,
    (
      await pg.asOwner(
        "select topic,event,private,payload from realtime.messages order by inserted_at"
      )
    ).rows
  );
  let cursor = 0;
  do {
    const args = { epoch: 1, cursor, maxItems: 1, maxBytes: 1 };
    const real = await device.transport.pull(args);
    assert.deepEqual(await transport.pull(args), real);
    cursor = real.next_cursor;
    if (!real.more) break;
  } while (true);
  let afterId = null;
  do {
    const args = { epoch: 1, afterId, limit: 2 };
    const real = await device.transport.inventory(args);
    assert.deepEqual(await transport.inventory(args), real);
    afterId = real.next_after_id;
  } while (afterId);
  for (const value of [
    {},
    [],
    null,
    true,
    0,
    1,
    1.2,
    -12345678.625,
    1e30,
    1e-30,
    1e-100,
    -1.25e100,
    { b: "x", aa: [1, true, null] },
    { a: { b: 1 } },
  ]) {
    const result = await pg.pool.query(
      "select $1::jsonb::text as text, pg_column_size($1::jsonb) as size",
      [JSON.stringify(value)]
    );
    assert.equal(pgJson(value), result.rows[0].text);
    assert.equal(jsonbSize(value), result.rows[0].size, JSON.stringify(value));
  }
  await t.test("move pages, verification, retries, redirects and terminal states", async (t) => {
    const peer = await pg.startPeer(t);
    const destination = await peer.enrol(await peer.createLibrary());
    const destFake = new FakeServer({ libraryId: destination.libraryId });
    const compare =
      (real, simulated) =>
      async (method, args, project = (x) => x) => {
        const expected = await real[method](args);
        const actual = await simulated[method](args);
        assert.deepEqual(project(actual), project(expected), method);
        return expected;
      };
    const from = compare(device.transport, transport);
    const to = compare(
      destination.transport,
      destFake.transport({ deviceId: destination.deviceId })
    );
    const target = {
      mode: "own",
      instance_id: (await destination.transport.hello(1, {})).instance_id,
      url: "fixture",
    };
    const source = { mode: "own", instance_id: hello.instance_id, url: "fixture" };
    const cancelled = { moveId: id("cancel") };
    await to("moveAdopt", { ...cancelled, libraryId, source });
    const frozen = await from("moveFreeze", { ...cancelled, target, epoch: 1 });
    await to("moveCancel", cancelled);
    await to("moveAdopt", { ...cancelled, libraryId, source });
    assert.equal((await to("moveStatus", cancelled)).state, "cancelled");
    const aborted = await from("moveAbort", { ...cancelled, epoch: frozen.epoch });
    const tag = { moveId: id("move") };
    await to("moveAdopt", { ...tag, libraryId, source });
    const head = await from("moveFreeze", { ...tag, target, epoch: aborted.epoch });
    const src = { ...tag, epoch: head.epoch };
    await from("moveStatus", tag);
    await from("putBlobChunks", { ...blobArgs, epoch: head.epoch });
    const digest = await from("moveDigest", src);
    // Compare the presence of timestamps from independent clocks. Replay
    // the exact Postgres page on both targets, including its microseconds.
    const pageShape = (page) => ({
      ...page,
      items: page.items.map(({ created_at, deleted_at, ...item }) => ({
        ...item,
        created_at: Number.isFinite(Date.parse(created_at)),
        deleted_at: deleted_at != null,
      })),
    });
    let afterSeq = 0;
    do {
      const page = await from("moveExport", { ...src, afterSeq, limit: 2 }, pageShape);
      const args = { ...tag, items: page.items, changes: page.changes };
      await to("moveImport", args);
      await to("moveImport", args);
      const changed = { ...page.changes[0], chain: sha256("different") };
      assert.equal(
        (await to("moveImport", { ...tag, items: [], changes: [changed] })).status,
        "mismatch"
      );
      afterSeq = page.next_after_seq;
    } while (afterSeq !== null);
    const { receipts } = await from("moveReceipts", src);
    await to("moveImportReceipts", { ...tag, receipts });
    await from("moveBlobs", src);
    const activate = {
      ...src,
      sourceDigest: digest.digest,
      cutoffSeq: head.cutoff_seq,
      chainHead: head.chain_head,
      policy: digest.policy,
      policyRev: digest.policy_rev,
    };
    assert.equal((await to("moveActivate", activate)).status, "digest_mismatch");
    await to("movePutBlobChunks", { ...tag, ...blobArgs });
    const { policy, policy_rev: policyRev, ...content } = digest;
    assert.ok(policy && Number.isSafeInteger(policyRev));
    assert.deepEqual(await to("moveDigestTarget", tag), content);
    const ids = [id("follower"), id("other")];
    const issue = () =>
      to("moveCreateInvites", { ...tag, deviceIds: ids }, (reply) => ({
        status: reply.status,
        keys: Object.keys(reply.invites).sort(),
      }));
    await issue();
    const { invites } = await issue();
    assert.deepEqual((await to("moveStatus", tag)).pending_device_ids, [...ids].sort());
    await to("moveActivate", activate);
    await to("moveActivate", activate);
    await to("moveCancel", tag);
    await to("moveStatus", tag);
    await to("pull", { epoch: head.epoch, cursor: 0 });
    await to("inventory", { epoch: head.epoch });
    const movedTo = {
      ...target,
      move_id: tag.moveId,
      publishable_key: "fixture",
      invites,
      invites_expire_at: new Date(Date.now() + 30 * 86400000).toISOString(),
    };
    assert.equal(
      (await from("moveFinish", { ...src, movedTo: { ...movedTo, invites: null } })).status,
      "invalid_request"
    );
    await from("moveFinish", { ...src, movedTo });
    const refusal = await from("putBlobChunks", { ...blobArgs, epoch: head.epoch });
    assert.deepEqual(refusal.moved_to.invites, {});
    await from("movePurge", { ...tag, confirm: true });
    await from("moveStatus", tag);
  });
});

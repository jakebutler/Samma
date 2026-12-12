const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { startPgCluster } = require("../harness/pgCluster");
const { hashJson, sha256 } = require("../../../src/helpers/sync/canonicalJson");
const { contentHash } = require("../../../src/helpers/sync/inventory");
const {
  loadMigrations,
  applyMigrations,
} = require("../../../src/helpers/sync/setup/migrationRunner");

const batch = (items) => ({
  epoch: 1,
  writerId: randomUUID(),
  writerVersion: 1,
  batchNo: 1,
  requestHash: hashJson(items),
  items,
});
const create = (id, entity, set) => ({
  id,
  entity,
  op: "create",
  expected: { lifecycle_rev: 0 },
  set,
});
const conversation = (id, parent) =>
  create(id, "conversation", { title: "Chat", ...(parent && { fork_parent_id: parent }) });
const message = (id, parent) =>
  create(id, "message", { conversation_id: parent, content: "Hello" });
const patch = ({ id, entity }, rev, set, clear = []) => ({
  id,
  entity,
  op: "patch",
  expected: {
    lifecycle_rev: rev,
    fields: Object.fromEntries([...Object.keys(set), ...clear].map((k) => [k, rev])),
  },
  set,
  clear,
});
const del = ({ id, entity }, seq) => ({ id, entity, op: "delete", expected: { seq } });
const withdraw = (id) => ({ id, entity: "conversation", op: "withdraw" });
const outcomes = (reply) => {
  assert.equal(reply.status, "ok");
  return reply.results.map((r) => (r.outcome === "rejected" ? r.code : r.outcome));
};

test("chat privacy on PostgreSQL", async (t) => {
  const h = await startPgCluster(t);
  if (!h) return;
  const device = async () => (await h.enrol(await h.createLibrary())).transport;

  await t.test("links require live conversations and cannot be changed or cleared", async () => {
    const a = await device();
    const root = conversation(randomUUID());
    const fork = conversation(randomUUID(), root.id);
    const msg = message(randomUUID(), root.id);
    const reply = await a.push(
      batch([
        msg,
        fork,
        root,
        msg,
        fork,
        message(randomUUID(), msg.id),
        message(randomUUID(), undefined),
        conversation(randomUUID(), "bad-id"),
        patch(msg, 2, { conversation_id: fork.id }),
        patch(msg, 2, {}, ["conversation_id"]),
        patch(fork, 3, { fork_parent_id: fork.id }),
        patch(fork, 3, {}, ["fork_parent_id"]),
        patch(root, 1, { fork_parent_id: fork.id }),
        patch(msg, 2, { conversation_id: root.id }),
        patch(msg, 2, { content: "Edited" }),
        patch(root, 1, { title: "Renamed" }),
      ])
    );
    assert.deepEqual(outcomes(reply), [
      "conversation_missing",
      "conversation_missing",
      "applied",
      "applied",
      "applied",
      ...Array(3).fill("conversation_missing"),
      ...Array(5).fill("conversation_immutable"),
      "equivalent",
      "applied",
      "applied",
    ]);
    assert.equal(reply.last_seq, 5);
    const deletion = await a.push(
      batch([
        del(root, 1),
        del(root, 5),
        del(root, 5),
        patch(msg, 2, { content: "Stale" }),
        message(randomUUID(), root.id),
        conversation(randomUUID(), root.id),
        del(msg, 4),
      ])
    );
    assert.deepEqual(outcomes(deletion), [
      "conflict",
      "applied",
      "equivalent",
      ...Array(3).fill("conversation_missing"),
      "applied",
    ]);
    const page = await a.pull({ epoch: 1, cursor: 0 });
    assert.deepEqual(
      page.items.filter((i) => !i.deleted).map((i) => i.id),
      [fork.id]
    );
    for (const item of [...page.items, ...(await a.inventory({ epoch: 1 })).items])
      assert.equal(Object.hasOwn(item, "withdrawn"), false);
    const privacy = await a.push(batch([withdraw(root.id)]));
    assert.deepEqual(outcomes(privacy), ["applied"]);
    assert.deepEqual(privacy.results[0].withdrawn.sort(), [root.id, fork.id].sort());
  });

  await t.test("withdrawal retires an unknown id before a frozen create arrives", async () => {
    const a = await device();
    const root = conversation(randomUUID());
    const frozen = batch([root]);
    const first = await a.push(
      batch([
        { ...withdraw(root.id), entity: "message" },
        { ...withdraw(root.id), entity: "note" },
        withdraw(root.id),
        withdraw(root.id),
        message(randomUUID(), root.id),
        conversation(randomUUID(), root.id),
      ])
    );
    assert.deepEqual(outcomes(first), [
      "invalid_op",
      "invalid_op",
      "applied",
      "equivalent",
      "conversation_withdrawn",
      "conversation_withdrawn",
    ]);
    assert.equal(first.last_seq, 1);
    assert.deepEqual(first.results[2].withdrawn, [root.id]);
    assert.deepEqual(outcomes(await a.push(frozen)), ["conversation_withdrawn"]);
    const [item] = (await a.pull({ epoch: 1, cursor: 0 })).items;
    assert.equal(item.id, root.id);
    assert.equal(item.deleted, true);
    assert.equal(item.withdrawn, true);
  });

  await t.test("transitive withdrawal is library-scoped, chained and replayable", async () => {
    const library = await h.createLibrary();
    const a = (await h.enrol(library)).transport;
    const b = (await h.enrol(library)).transport;
    const other = await device();
    const root = conversation(randomUUID());
    const fork = conversation(randomUUID(), root.id);
    const nested = conversation(randomUUID(), fork.id);
    const msg = message(randomUUID(), nested.id);
    const tree = [
      root,
      message(randomUUID(), root.id),
      fork,
      message(randomUUID(), fork.id),
      nested,
      msg,
      conversation(randomUUID(), root.id),
    ];
    const sibling = conversation(randomUUID());
    const seed = batch([...tree, sibling, message(randomUUID(), sibling.id)]);
    assert.deepEqual(outcomes(await a.push(seed)), Array(seed.items.length).fill("applied"));
    assert.deepEqual(outcomes(await other.push(seed)), Array(seed.items.length).fill("applied"));
    const before = await b.pull({ epoch: 1, cursor: 0 });
    const origin = { device_id: randomUUID() };
    const request = batch([{ ...withdraw(root.id), origin }]);
    a.loseNextReplyAfterCommit();
    await assert.rejects(a.push(request), { code: "network" });
    const receipt = await a.push(request);
    assert.deepEqual(outcomes(receipt), ["applied"]);
    const ids = tree.map((i) => i.id).sort();
    assert.deepEqual([...receipt.results[0].withdrawn].sort(), ids);
    assert.equal(receipt.last_seq, before.last_seq + ids.length);
    const page = await b.pull({ epoch: 1, cursor: before.last_seq });
    assert.deepEqual(page.items.map((i) => i.id).sort(), ids);
    const inventory = (await b.inventory({ epoch: 1 })).items;
    assert.deepEqual(
      inventory.filter((i) => i.withdrawn).map((i) => i.id),
      ids
    );
    let chain = before.next_chain;
    for (const [index, item] of page.items.entries()) {
      const seq = before.last_seq + index + 1;
      assert.deepEqual(item, {
        id: item.id,
        entity: tree.find((i) => i.id === item.id).entity,
        seq,
        lifecycle_rev: seq,
        origin,
        deleted: true,
        withdrawn: true,
        fields: {},
        field_revs: {},
      });
      const digest = contentHash(item);
      assert.deepEqual(
        inventory.find((i) => i.id === item.id),
        {
          id: item.id,
          entity: item.entity,
          seq,
          lifecycle_rev: seq,
          deleted: true,
          withdrawn: true,
          content_hash: digest,
        }
      );
      chain = sha256(`${chain}:${seq}:${item.id}:${digest}`);
      assert.equal((await b.hello(1, {}, seq, chain)).cursor_ok, true);
    }
    assert.equal(page.next_chain, chain);
    assert.equal(
      (await other.pull({ epoch: 1, cursor: 0 })).items.some((i) => i.deleted),
      false
    );
    const stale = await b.push(
      batch([
        root,
        patch(root, 1, { title: "Late" }),
        del(root, 1),
        msg,
        patch(msg, 6, { content: "Late" }),
        del(msg, 6),
        message(randomUUID(), fork.id),
        conversation(randomUUID(), nested.id),
        withdraw(root.id),
        conversation(randomUUID()),
      ])
    );
    assert.deepEqual(outcomes(stale), [
      ...Array(8).fill("conversation_withdrawn"),
      "equivalent",
      "applied",
    ]);
    assert.equal(stale.last_seq, receipt.last_seq + 1);
    assert.deepEqual(await a.push(request), receipt);
    assert.equal(
      (await a.push({ ...request, requestHash: hashJson([]) })).status,
      "batch_hash_mismatch"
    );
  });
});

test("upgrading active Cloud preserves push permissions, quota and rate guard", async (t) => {
  const h = await startPgCluster(t, { migrate: false });
  if (!h) return;
  const migrations = loadMigrations(h.migrationsDir);
  const apply = (list) =>
    applyMigrations({ query: h.asOwner, migrations: list, appliedBy: "test" });
  await apply(migrations.filter((m) => m.version < 10));
  await h.asOwner("update samma.instance set mode='cloud'");
  const library = await h.createLibrary();
  const { transport: a } = await h.enrol(library);
  const root = conversation(randomUUID());
  await a.push(batch([root, message(randomUUID(), root.id)]));
  const grants = async () =>
    (
      await h.asOwner(`
    select oid,proowner,proacl,prosecdef,proconfig from pg_proc
    where proname in ('samma_push','samma_inventory','item_snapshot') order by oid
  `)
    ).rows;
  const before = await grants();
  await apply(migrations.filter((m) => m.version === 10));
  assert.deepEqual(await grants(), before);
  assert.equal((await a.hello(1, {})).schema_version, 11);
  assert.equal((await h.asOwner("select samma.samma_self_test() as ok")).rows[0].ok, true);
  await h.asOwner("update samma.instance set library_byte_limit=1,library_writes_per_minute=1");
  await h.asOwner("update samma.libraries set write_minute=null");
  const result = await a.push(batch([withdraw(root.id)]));
  assert.deepEqual(outcomes(result), ["applied"]);
  assert.equal(result.results[0].withdrawn.length, 2);
  assert.equal(
    (await h.asOwner("select used_bytes::int from samma.libraries")).rows[0].used_bytes,
    0
  );
  assert.equal((await a.push(batch([withdraw(root.id)]))).status, "rate_limited");
});

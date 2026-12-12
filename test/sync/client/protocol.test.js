const test = require("node:test");
const assert = require("node:assert/strict");
const { FakeServer, contentHash, pgJson } = require("../fakeServer");
const { uuidv5 } = require("../../../src/helpers/sync/ids");
const { canonicalJson, sha256, hashJson } = require("../../../src/helpers/sync/canonicalJson");
const LIBRARY = "10000000-0000-4000-8000-000000000001";
const id = (key) => uuidv5(LIBRARY, key);
function push(server, items, n = 1) {
  return server.push({
    epoch: 1,
    writerId: id("writer"),
    writerVersion: 1,
    batchNo: n,
    requestHash: hashJson(items),
    items,
  });
}
function create(key, entity = "note", fields = { title: "A", body: "B" }) {
  return {
    id: id(key),
    entity,
    op: "create",
    expected: { lifecycle_rev: 0, seq: 0, fields: {} },
    set: fields,
    clear: [],
  };
}

test("canonical JSON sorts UTF-16 keys including numeric keys, and UUIDv5 matches RFC vector", () => {
  assert.equal(
    canonicalJson({ 2: 2, 10: 10, a: { z: 0, a: [null, 1e30] } }),
    '{"10":10,"2":2,"a":{"a":[null,1e+30],"z":0}}'
  );
  assert.equal(
    uuidv5("6ba7b810-9dad-11d1-80b4-00c04fd430c8", "www.widgets.com"),
    "21f7f8de-8051-5b89-8680-0195ef798b6a"
  );
});

test("fake server receipts, per-field CAS, clears, chain hashing and ordering", () => {
  const server = new FakeServer();
  const op = create("item");
  const first = push(server, [op]);
  assert.equal(first.results[0].prior_seq, 0);
  assert.deepEqual(push(server, [op]), first);
  assert.equal(push(server, [{ ...op, set: { title: "Other" } }]).status, "batch_hash_mismatch");
  assert.equal(push(server, [op], 3).status, "batch_out_of_order");
  const patch = {
    ...op,
    op: "patch",
    expected: { lifecycle_rev: 1, fields: { body: 1 } },
    set: { body: "Updated" },
  };
  assert.equal(push(server, [patch], 2).results[0].outcome, "applied");
  const clear = {
    ...patch,
    expected: { lifecycle_rev: 1, fields: { title: 1 } },
    set: {},
    clear: ["title"],
  };
  assert.equal(push(server, [clear], 3).results[0].outcome, "applied");
  assert.equal(server.items.get(op.id).field_revs.title, 3);
  assert.equal(Object.hasOwn(server.items.get(op.id).fields, "title"), false);
  assert.equal(push(server, [patch], 4).results[0].outcome, "conflict");
  const item = server.items.get(op.id);
  const prev = server.changes.get(2).chain;
  assert.equal(server.chainHead, sha256(`${prev}:3:${op.id}:${contentHash(item)}`));
  assert.equal(server.hello(1, {}, 3, server.chainHead).cursor_ok, true);
  assert.equal(server.hello(1, {}, 3, "bad").cursor_ok, false);
  assert.equal(push(server, [op], 1).status, "batch_too_old");
});

test("fake server folder suffixes and graph rejection, delete CAS and equivalent", () => {
  const server = new FakeServer();
  const one = create("one", "folder", { name: "Work" });
  const two = create("two", "folder", { name: "work" });
  const response = push(server, [one, two]);
  assert.equal(response.results[1].fields.name, "work (2)");
  const child = create("child", "folder", { name: "Child", parent_id: one.id });
  const grandchild = create("grandchild", "folder", { name: "Grandchild", parent_id: child.id });
  const bad = push(server, [child, grandchild], 2);
  assert.equal(bad.results[1].code, "folder_graph");
  const deletion = { ...one, op: "delete", set: {}, expected: { seq: 0 } };
  assert.equal(push(server, [deletion], 3).results[0].outcome, "conflict");
  deletion.expected.seq = 1;
  assert.equal(push(server, [deletion], 4).results[0].code, "folder_graph");
  const childDelete = { ...child, op: "delete", set: {}, expected: { seq: 3 } };
  assert.equal(push(server, [childDelete, deletion], 5).results[1].outcome, "applied");
  assert.equal(push(server, [deletion], 6).results[0].outcome, "equivalent");
  assert.deepEqual(server.items.get(one.id).fields, {});
});

test("fake server fault injection, blob hash verification and epoch/state guards", async () => {
  const server = new FakeServer();
  const transport = server.transport();
  const op = create("item");
  server.injectFault("drop_request");
  await assert.rejects(
    transport.push({
      epoch: 1,
      writerId: id("writer"),
      writerVersion: 1,
      batchNo: 1,
      requestHash: hashJson([op]),
      items: [op],
    }),
    { code: "network" }
  );
  assert.equal(server.items.size, 0);
  const bytes = Buffer.from('"body"');
  const hash = sha256(bytes);
  const args = {
    epoch: 1,
    hash,
    size: bytes.length,
    chunkCount: 1,
    chunks: [{ n: 0, data: bytes.toString("base64") }],
  };
  assert.equal(server.putBlobChunks(args).complete, true);
  assert.equal(server.getBlob({ epoch: 1, hash }).chunks[0].data, bytes.toString("base64"));
  assert.equal(server.putBlobChunks({ ...args, hash: "0".repeat(64) }).code, "hash_mismatch");
  server.state = "frozen";
  assert.equal(push(server, [op]).status, "moved_or_frozen");
  assert.equal(server.pull({ epoch: 2, cursor: 0 }).status, "stale_epoch");
  assert.equal(
    pgJson({ fields: {}, entity: "note", deleted: false }),
    '{"entity": "note", "fields": {}, "deleted": false}'
  );
});

test("chat parent validation, immutable links and permanent withdrawal including unseen ids", () => {
  const server = new FakeServer();
  const parent = create("parent", "conversation", { title: "Root" });
  const child = create("branch", "conversation", { fork_parent_id: parent.id });
  const message = create("message", "message", { conversation_id: child.id });
  const withdraw = { id: parent.id, entity: "conversation", op: "withdraw" };
  assert.equal(server.apply({ ...withdraw, entity: "note" }).code, "invalid_op");
  for (const op of [message, child]) assert.equal(server.apply(op).code, "conversation_missing");
  const batch = push(server, [parent, child, message]);
  assert.ok(batch.results.every((r) => r.outcome === "applied"));
  for (const [item, field] of [
    [child, "fork_parent_id"],
    [message, "conversation_id"],
  ])
    assert.equal(
      server.apply({ ...item, op: "patch", set: {}, clear: [field] }).code,
      "conversation_immutable"
    );
  const result = push(server, [withdraw], 2);
  assert.deepEqual(result.results[0].withdrawn_ids, [parent.id, child.id, message.id]);
  assert.deepEqual(push(server, [withdraw], 2), result);
  assert.equal(server.apply(withdraw).outcome, "equivalent");
  assert.equal(server.lastSeq, 6);
  assert.ok(
    server.pull({ epoch: 1, cursor: 3 }).items.every((item) => item.withdrawn && item.deleted)
  );
  for (const op of ["create", "patch", "delete"])
    for (const item of [parent, child, message])
      assert.equal(server.apply({ ...item, op }).code, "conversation_withdrawn");
  for (const item of [child, message])
    assert.equal(server.apply({ ...item, id: id("new") }).code, "conversation_withdrawn");
  assert.equal(server.apply({ ...withdraw, id: id("unseen") }).outcome, "applied");
  assert.equal(server.apply(create("unseen", "conversation")).code, "conversation_withdrawn");
});

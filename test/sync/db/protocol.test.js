const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID, createHash } = require("node:crypto");
const { startPgCluster } = require("../harness/pgCluster");

const hash = (value) => createHash("sha256").update(value).digest("hex");
const create = (id, set, entity = "note") => ({
  id,
  entity,
  op: "create",
  expected: { lifecycle_rev: 0 },
  set,
});
const patch = (id, lifecycle, fields, set, clear = [], entity = "note") => ({
  id,
  entity,
  op: "patch",
  expected: { lifecycle_rev: lifecycle, fields },
  set,
  clear,
});
const del = (id, seq, entity = "note") => ({ id, entity, op: "delete", expected: { seq } });
const batch = (items, overrides = {}) => ({
  epoch: 1,
  writerId: randomUUID(),
  writerVersion: 1,
  batchNo: 1,
  requestHash: hash(JSON.stringify(items)),
  items,
  ...overrides,
});
const pull = (transport, args = {}) => transport.pull({ epoch: 1, cursor: 0, ...args });
const outcomes = (reply) => {
  assert.equal(reply.status, "ok");
  return reply.results.map((r) => r.outcome);
};

test("phase 0 sync protocol on PostgreSQL", async (t) => {
  const h = await startPgCluster(t);
  if (!h) return;
  async function setup() {
    const library = await h.createLibrary();
    const a = await h.enrol(library);
    const b = await h.enrol(library);
    return { library, a: a.transport, b: b.transport, device: a };
  }

  await t.test("read RPCs resolve identity even on an empty database", async () => {
    const unknown = h.transport({ authUserId: randomUUID(), sessionId: randomUUID() });
    for (const rpc of [
      () => pull(unknown),
      () => unknown.inventory({ epoch: 1 }),
      () => unknown.getBlob({ epoch: 1, hash: "x" }),
    ]) {
      await assert.rejects(rpc, { code: "42501", message: "samma:not_a_device" });
    }
  });

  await t.test("field-level writes, equivalents, conflicts, clears and tombstones", async () => {
    const { a, b } = await setup();
    const id = randomUUID();
    const initial = create(id, { title: "T", body: "B" });
    const first = await a.push(batch([initial, initial, create(id, { title: "other" })]));
    assert.deepEqual(outcomes(first), ["applied", "equivalent", "conflict"]);
    assert.deepEqual(first.results[0], {
      id,
      outcome: "applied",
      seq: 1,
      prior_seq: 0,
      lifecycle_rev: 1,
      field_revs: { title: 1, body: 1 },
    });
    assert.deepEqual(first.results[1].field_revs, { title: 1, body: 1 });
    assert.deepEqual(first.results[2].server, {
      entity: "note",
      seq: 1,
      lifecycle_rev: 1,
      deleted: false,
      fields: initial.set,
      field_revs: { title: 1, body: 1 },
      origin: null,
    });
    const edited = patch(id, 1, { title: 1 }, { title: "New" });
    edited.origin = { device_id: randomUUID(), client_time: "2026-01-01" };
    assert.deepEqual(outcomes(await a.push(batch([edited]))), ["applied"]);
    const other = await b.push(
      batch([
        patch(id, 1, { body: 1 }, { body: "New body" }),
        patch(id, 1, { title: 1 }, { title: "Lost" }),
        patch(id, 2, { title: 2 }, { title: "Wrong life" }),
        patch(id, 1, { title: 2 }, { title: "New" }),
        patch(id, 1, { body: 3 }, {}, ["body"]),
        patch(id, 1, {}, { body: "Stale" }),
        del(id, 3),
        del(id, 4),
        del(id, 4),
        patch(id, 5, {}, { body: "After delete" }),
        initial,
      ])
    );
    assert.deepEqual(outcomes(other), [
      "applied",
      "conflict",
      "conflict",
      "equivalent",
      "applied",
      "conflict",
      "conflict",
      "applied",
      "equivalent",
      "conflict",
      "conflict",
    ]);
    assert.equal(other.results[0].prior_seq, 2);
    assert.deepEqual(other.results[1].server.fields, { title: "New", body: "New body" });
    assert.deepEqual(other.results[3].field_revs, { title: 2 });
    assert.deepEqual(other.results[4].field_revs, { body: 4 });
    assert.deepEqual(other.results[5].server.fields, { title: "New" });
    assert.deepEqual(other.results[5].server.field_revs, { title: 2, body: 4 });
    assert.equal(other.last_seq, 5);
    const [tomb] = (await pull(a)).items;
    assert.deepEqual(tomb, {
      id,
      entity: "note",
      seq: 5,
      lifecycle_rev: 5,
      deleted: true,
      fields: {},
      field_revs: {},
      origin: null,
    });
  });

  await t.test("invalid sibling operations do not consume seqs or abort the batch", async () => {
    const { a } = await setup();
    const id = randomUUID();
    const absent = randomUUID();
    const result = await a.push(
      batch([
        { op: "create", entity: "note" },
        { id, op: "create" },
        { id, entity: "note", op: "move" },
        { ...create(id, { title: "x" }), clear: ["title"] },
        create(id, { body: { $blob: hash("absent"), size: 6 } }),
        create(id, {}),
        del(id, 1, "folder"),
        patch(absent, 1, {}, {}),
        del(absent, 1),
        { ...create(absent, {}), expected: { lifecycle_rev: 1 } },
        create("bad", {}),
        create(absent, {}),
      ])
    );
    assert.deepEqual(
      result.results.map((r) => r.code || r.outcome),
      [
        "invalid_request",
        "invalid_request",
        "invalid_request",
        "invalid_request",
        "blob_missing",
        "applied",
        "entity_mismatch",
        "not_found",
        "not_found",
        "invalid_request",
        "invalid_request",
        "applied",
      ]
    );
    assert.equal(result.last_seq, 2);
  });

  await t.test(
    "receipts survive lost replies and preserve the original response after other writers",
    async () => {
      const { a, b } = await setup();
      const id = randomUUID();
      const request = batch([create(id, { title: "One" })]);
      assert.deepEqual(await a.push({ ...request, batchNo: 3 }), {
        status: "batch_out_of_order",
        expected_batch_no: 1,
      });
      a.loseNextReplyAfterCommit();
      await assert.rejects(a.push(request), { code: "network" });
      assert.equal((await pull(b)).last_seq, 1);
      const first = await a.push(request);
      await b.push(batch([patch(id, 1, { title: 1 }, { title: "Two" })]));
      assert.equal(JSON.stringify(await a.push(request)), JSON.stringify(first));
      assert.deepEqual(await a.push({ ...request, requestHash: hash("other") }), {
        status: "batch_hash_mismatch",
      });
      assert.deepEqual(await a.push({ ...request, batchNo: 4 }), {
        status: "batch_out_of_order",
        expected_batch_no: 2,
      });
      const next = batch([], { writerId: request.writerId, batchNo: 2 });
      await a.push(next);
      assert.deepEqual(await a.push(request), { status: "batch_too_old", last_batch_no: 2 });
    }
  );

  await t.test(
    "concurrent writers allocate contiguous ordered batches and retries allocate once",
    async () => {
      const { a, b, library } = await setup();
      const request = () => batch(Array.from({ length: 8 }, () => create(randomUUID(), {})));
      const [first, second] = await Promise.all([a.push(request()), b.push(request())]);
      for (const r of [first, second])
        assert.deepEqual(
          r.results.map((x) => x.seq),
          Array.from({ length: 8 }, (_, i) => r.last_seq - 7 + i)
        );
      assert.deepEqual(
        [first.last_seq, second.last_seq].sort((x, y) => x - y),
        [8, 16]
      );
      const same = request();
      const [r, s] = await Promise.all([a.push(same), b.push(same)]);
      assert.deepEqual(r, s);
      const seqs = (
        await h.asOwner("select seq::int from samma.changes where library_id=$1 order by seq", [
          library,
        ])
      ).rows;
      assert.deepEqual(
        seqs.map((x) => x.seq),
        Array.from({ length: 24 }, (_, i) => i + 1)
      );
    }
  );

  await t.test("pull pages, byte budget, hash chain, cursor checks and server rewind", async () => {
    const { a, library, device } = await setup();
    const ids = Array.from({ length: 3 }, () => randomUUID());
    await a.push(batch(ids.map((id) => create(id, { title: "abcdefghij" }))));
    const { rows } = await h.asOwner(
      "select pg_column_size(fields) as bytes from samma.items where library_id=$1 limit 1",
      [library]
    );
    const page = await pull(a, { maxBytes: rows[0].bytes * 2 });
    assert.deepEqual(
      page.items.map((x) => x.id),
      ids.slice(0, 2)
    );
    assert.equal(page.next_cursor, 2);
    assert.equal(page.more, true);
    assert.equal((await pull(a, { maxItems: 1 })).items.length, 1);
    assert.equal((await pull(a, { maxItems: 0, maxBytes: 0 })).items.length, 1);
    const tail = await pull(a, { cursor: 2 });
    const end = await pull(a, { cursor: 3 });
    assert.deepEqual(end.items, []);
    assert.equal(end.next_chain, tail.next_chain);
    assert.equal(end.more, false);
    let chain = "";
    for (const [i, id] of ids.entries()) {
      const digest = hash(
        '{"entity": "note", "fields": {"title": "abcdefghij"}, "deleted": false}'
      );
      chain = hash(`${chain}:${i + 1}:${id}:${digest}`);
      if (i === 1) assert.equal(page.next_chain, chain);
    }
    assert.equal(chain, end.next_chain);
    const hello = (cursor, c) =>
      a.hello(
        99,
        { name: "Updated", app_version: "7", model: "Mac", writer_version: 2 },
        cursor,
        c
      );
    assert.equal((await hello(null, null)).cursor_ok, null);
    assert.equal((await hello(0, "")).cursor_ok, true);
    assert.equal((await hello(0, null)).cursor_ok, false);
    assert.equal((await hello(2, page.next_chain)).cursor_ok, true);
    assert.equal((await hello(2, "wrong")).cursor_ok, false);
    const before = await hello(3, chain);
    assert.equal(before.cursor_ok, true);
    assert.equal(before.chain_head, chain);
    const info = (
      await h.asOwner(
        "select name,writer_version,last_seen_at from samma.devices where device_id=$1",
        [device.deviceId]
      )
    ).rows[0];
    assert.equal(info.name, "Updated");
    assert.equal(info.writer_version, 2);
    assert.ok(info.last_seen_at);
    await h.asOwner("delete from samma.changes where library_id=$1 and seq>2", [library]);
    await h.asOwner("delete from samma.items where library_id=$1 and seq>2", [library]);
    await h.asOwner("update samma.libraries set last_seq=2,chain_head=$2 where library_id=$1", [
      library,
      page.next_chain,
    ]);
    assert.equal((await hello(3, chain)).cursor_ok, false);
  });

  await t.test(
    "each pull sees exactly one committed head while a second connection writes",
    async () => {
      const { a, b } = await setup();
      const write = async () => {
        for (let i = 0; i < 20; i++) await b.push(batch([create(randomUUID(), {})]));
      };
      const read = async () => {
        for (let i = 0; i < 30; i++) {
          const p = await pull(a);
          assert.equal(p.next_cursor, p.last_seq);
          assert.equal(p.items.length, p.last_seq);
          assert.equal(p.more, false);
          if (p.last_seq === 0) assert.equal(p.next_chain, "");
          else assert.equal((await a.hello(1, {}, p.next_cursor, p.next_chain)).cursor_ok, true);
        }
      };
      await Promise.all([read(), write()]);
      assert.equal((await pull(a)).last_seq, 20);
    }
  );

  await t.test(
    "folder parent, depth, child, cycle, delete and deterministic naming rules",
    async () => {
      const { a } = await setup();
      const root = randomUUID(),
        child = randomUUID(),
        peer = randomUUID(),
        third = randomUUID();
      const folder = (id, name, parent) =>
        create(id, { name, ...(parent ? { parent_id: parent } : {}) }, "folder");
      const move = (id, rev, parent) => patch(id, rev, {}, { parent_id: parent }, [], "folder");
      const r = await a.push(
        batch([
          folder(root, "Work"),
          folder(child, "Child", root),
          folder(peer, "wOrK"),
          folder(third, "Work"),
          folder(randomUUID(), "Grandchild", child),
          move(root, 1, child),
          move(root, 1, peer),
          move(peer, 3, peer),
          del(root, 1, "folder"),
          folder(randomUUID(), "Orphan", randomUUID()),
          create(randomUUID(), {}, "folder"),
          patch(peer, 3, { name: 3 }, { name: "CHILD" }, [], "folder"),
          patch(peer, 3, { name: 5 }, { name: "CHILD" }, [], "folder"),
          del(child, 2, "folder"),
          del(root, 1, "folder"),
        ])
      );
      assert.deepEqual(
        r.results.map((x) => x.code || x.outcome),
        [
          "applied",
          "applied",
          "applied",
          "applied",
          ...Array(7).fill("folder_graph"),
          "applied",
          "equivalent",
          "applied",
          "applied",
        ]
      );
      assert.deepEqual(r.results[2].fields, { name: "wOrK (2)" });
      assert.deepEqual(r.results[3].fields, { name: "Work (3)" });
      assert.deepEqual(r.results[11].fields, { name: "CHILD (2)" });
      assert.deepEqual(r.results[12].fields, r.results[11].fields);
      assert.equal(r.results[12].seq, r.results[11].seq);
    }
  );

  await t.test("blob chunks verify, resume, retry, page and scope references", async () => {
    const { a } = await setup();
    const first = Buffer.alloc(1048576, 65),
      last = Buffer.from("tail");
    const digest = hash(Buffer.concat([first, last]));
    const put = (chunks) =>
      a.putBlobChunks({ epoch: 1, hash: digest, size: first.length + 4, chunkCount: 2, chunks });
    const chunk = (n, bytes) => ({ n, data: bytes.toString("base64") });
    const c0 = chunk(0, first),
      c1 = chunk(1, last);
    const get = (args) => a.getBlob({ epoch: 1, hash: digest, ...args });
    assert.deepEqual(await put([c1]), { status: "ok", complete: false, missing: [0] });
    assert.deepEqual(await get(), { status: "not_found" });
    assert.deepEqual(await put([c1, c1]), { status: "ok", complete: false, missing: [0] });
    assert.deepEqual(await put([chunk(1, Buffer.from("bad"))]), { status: "invalid_request" });
    assert.deepEqual(await put([chunk(0, Buffer.alloc(first.length))]), {
      status: "invalid_request",
      code: "hash_mismatch",
    });
    assert.deepEqual(await put([]), { status: "ok", complete: false, missing: [0, 1] });
    assert.deepEqual(await put([c0, c1]), { status: "ok", complete: true, missing: [] });
    assert.deepEqual(await put([c0]), { status: "ok", complete: true, missing: [] });
    assert.deepEqual((await get({ maxChunks: 1 })).chunks, [c0]);
    assert.deepEqual(await get({ fromChunk: 1 }), {
      status: "ok",
      size: first.length + 4,
      chunk_count: 2,
      chunks: [c1],
    });
    assert.deepEqual(
      outcomes(
        await a.push(
          batch([create(randomUUID(), { body: { $blob: digest, size: first.length + 4 } })])
        )
      ),
      ["applied"]
    );
  });

  await t.test(
    "inventory keyset includes tombstones and hashes their current contents",
    async () => {
      const { a } = await setup();
      const ids = Array.from({ length: 4 }, () => randomUUID()).sort();
      await a.push(batch([...ids.map((id) => create(id, { title: "hello" })), del(ids[0], 1)]));
      const page = (afterId) => a.inventory({ epoch: 1, afterId, limit: 2 });
      const p = await page(null),
        q = await page(p.next_after_id);
      assert.equal(p.last_seq, 5);
      assert.equal(p.next_after_id, ids[1]);
      assert.equal(q.next_after_id, null);
      assert.deepEqual(
        [...p.items, ...q.items].map((i) => i.id),
        ids
      );
      assert.deepEqual(p.items[0], {
        id: ids[0],
        entity: "note",
        seq: 5,
        lifecycle_rev: 5,
        deleted: true,
        content_hash: hash('{"entity": "note", "fields": {}, "deleted": true}'),
      });
      assert.deepEqual((await page(ids[3])).items, []);
    }
  );

  await t.test(
    "epoch, frozen/moved state, writer floor and size gates precede receipts",
    async () => {
      const { a, library } = await setup();
      const request = batch([]);
      const empty = { hash: hash(""), size: 0, chunkCount: 0, chunks: [] };
      for (const response of await Promise.all([
        a.push({ ...request, epoch: 0 }),
        pull(a, { epoch: 0 }),
        a.inventory({ epoch: 0 }),
        a.getBlob({ epoch: 0, hash: empty.hash }),
        a.putBlobChunks({ epoch: 0, ...empty }),
      ])) {
        assert.deepEqual(response, { status: "stale_epoch", epoch: 1 });
      }
      for (const state of ["frozen", "moved"]) {
        await h.asOwner("update samma.libraries set state=$1,moved_to=$2 where library_id=$3", [
          state,
          { url: "target" },
          library,
        ]);
        const expected = { status: "moved_or_frozen", state, moved_to: { url: "target" } };
        assert.deepEqual(await a.push({ ...request, writerVersion: 0 }), expected);
        assert.deepEqual(await a.putBlobChunks({ epoch: 1, ...empty }), expected);
        assert.equal((await pull(a)).status, "ok");
      }
      await h.asOwner("update samma.libraries set state='active' where library_id=$1", [library]);
      await a.push(request);
      assert.equal((await a.push({ ...request, writerVersion: 0 })).status, "writer_too_old");
      for (const items of [
        Array(201).fill({}),
        [create(randomUUID(), { body: "a".repeat(65537) })],
        Array.from({ length: 40 }, () => create(randomUUID(), { title: "a".repeat(60000) })),
      ]) {
        assert.equal((await a.push({ ...request, items })).status, "too_large");
      }
      assert.equal(
        (await a.putBlobChunks({ epoch: 1, ...empty, size: 52428801 })).status,
        "too_large"
      );
      assert.equal((await a.push({ ...request, items: {} })).status, "invalid_request");
    }
  );
});

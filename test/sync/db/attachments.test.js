const test = require("node:test");
const assert = require("node:assert/strict");
const { randomBytes, randomUUID } = require("node:crypto");
const { startPgCluster } = require("../harness/pgCluster");

const digest = () => randomBytes(32).toString("hex");
const bucket = "samma-attachments";
const object = (device, hash) => device.libraryId + "/" + hash;
const reserved = { status: "ok", state: "reserved" };
const stored = { status: "ok", state: "stored" };
const empty = { status: "ok", deletable: [] };
const ok = { status: "ok" };
const invalid = { status: "invalid_request" };
const denied = { code: "42501" };

function fixture(h) {
  async function as(d, sql, params = [], role = "authenticated") {
    const c = await h.pool.connect();
    try {
      await c.query("begin");
      await c.query("set local role " + role);
      await c.query("select set_config('request.jwt.claims',$1,true)", [
        JSON.stringify({ sub: d.authUserId, session_id: d.sessionId, role }),
      ]);
      const result = await c.query(sql, params);
      await c.query("commit");
      return result;
    } catch (error) {
      await c.query("rollback");
      throw error;
    } finally {
      c.release();
    }
  }
  const rpc = async (d, op, args = [], epoch = 1) => {
    const params = [epoch, ...args];
    const call =
      "public.samma_attachment_" + op + "(" + params.map((_, i) => "$" + (i + 1)).join() + ")";
    return (await as(d, "select " + call + " as result", params)).rows[0].result;
  };
  const reserve = (d, hash, size = 9, mime = "image/png") => rpc(d, "reserve", [hash, size, mime]);
  const insert = (d, hash, metadata = { size: 9 }, name = object(d, hash), id = bucket) =>
    as(d, "insert into storage.objects(bucket_id,name,owner,metadata) values($1,$2,$3,$4)", [
      id,
      name,
      d.authUserId,
      metadata,
    ]);
  const read = async (d) =>
    (await as(d, "select name from storage.objects order by name")).rows.map((r) => r.name);
  const remove = async (d, hash) =>
    (await as(d, "delete from storage.objects where name=$1", [object(d, hash)])).rowCount;
  const age = (d, hash, days = 8) =>
    h.asOwner(
      "update samma.attachments set unreferenced_since=now()-make_interval(days=>$3) where library_id=$1 and hash=$2",
      [d.libraryId, hash, days]
    );
  const upload = async (d, hash) => {
    assert.deepEqual(await reserve(d, hash), reserved);
    await insert(d, hash);
    assert.deepEqual(await rpc(d, "stored", [hash]), stored);
  };
  const push = async (d, items, writer = randomUUID()) =>
    (
      await as(d, "select public.samma_push(1,$1,1,1,$2,$3) as result", [
        writer,
        "e".repeat(64),
        JSON.stringify(items),
      ])
    ).rows[0].result;
  return { as, rpc, reserve, insert, read, remove, age, upload, push };
}

function manifest(hash, id = randomUUID()) {
  return {
    id,
    entity: "attachment",
    op: "create",
    expected: { lifecycle_rev: 0 },
    set: { hash, size: 9, mime: "image/png" },
  };
}

test("Storage and the attachment ledger", async (t) => {
  const h = await startPgCluster(t);
  if (!h) return;
  const { as, rpc, reserve, insert, read, remove, age, upload, push } = fixture(h);
  const device = async () => h.enrol(await h.createLibrary());

  await t.test("private write-once paths, library peers, and scoped ledger policies", async () => {
    const a = await device(),
      peer = await h.enrol(a.libraryId),
      b = await device();
    const hash = digest();
    await assert.rejects(insert(a, hash), denied);
    await h.asOwner("insert into storage.buckets(id,name) values('other','other')");
    assert.deepEqual(await reserve(a, hash), reserved);
    assert.deepEqual(await reserve(peer, hash), reserved);
    assert.deepEqual(await reserve(a, hash, 10), invalid);
    assert.deepEqual(await reserve(a, hash, 9, "image/gif"), invalid);
    const path = object(a, hash);
    for (const bad of [
      path + "/more",
      path + "/",
      "/" + path,
      hash,
      object(a, hash.toUpperCase()),
      object(b, hash),
    ]) {
      await assert.rejects(insert(a, hash, {}, bad), denied);
    }
    await assert.rejects(insert(b, hash, {}, path), denied);
    await assert.rejects(insert(a, hash, {}, path, "other"), denied);
    await assert.rejects(insert(peer, hash, { size: 99 }), denied);
    await insert(a, hash);
    assert.deepEqual(await read(a), [path]);
    assert.deepEqual(await read(peer), [path]);
    assert.deepEqual(await read(b), []);
    assert.equal((await as(a, "select from storage.objects", [], "anon")).rowCount, 0);
    assert.deepEqual(await rpc(b, "inventory"), { status: "ok", items: [], next_after_hash: null });
    assert.equal((await as(b, "select * from samma.attachments", [], "samma_api")).rowCount, 0);
    assert.equal((await as(b, "delete from samma.attachments", [], "samma_api")).rowCount, 0);
    assert.equal((await as(peer, "select * from samma.attachments", [], "samma_api")).rowCount, 1);
    assert.deepEqual(await rpc(peer, "stored", [hash]), stored);
    assert.deepEqual(await reserve(peer, hash), stored);
    await assert.rejects(insert(peer, hash), denied);
    assert.equal((await as(peer, "update storage.objects set metadata='{}'")).rowCount, 0);
    assert.equal(await remove(peer, hash), 0);
    assert.equal((await push(b, [manifest(hash)])).results[0].code, "attachment_missing");
    await upload(b, hash);
    assert.deepEqual(await read(b), [object(b, hash)]);
    assert.deepEqual(await read(a), [path]);
  });

  await t.test(
    "removal, revocation and expiry deny every RPC and object operation immediately",
    async () => {
      const a = await device(),
        hash = digest(),
        next = digest();
      const gone = await h.enrol(a.libraryId);
      await upload(gone, hash);
      await reserve(a, next);
      await age(a, hash);
      await as(a, "select public.samma_remove_device($1)", [gone.deviceId]);
      assert.equal(
        (await h.asOwner("select from auth.sessions where id=$1", [gone.sessionId])).rowCount,
        0
      );
      const revoked = await h.enrol(a.libraryId),
        expired = await h.enrol(a.libraryId);
      await h.asOwner("delete from auth.sessions where id=$1", [revoked.sessionId]);
      await h.asOwner("update auth.sessions set not_after=now() where id=$1", [expired.sessionId]);
      for (const d of [gone, revoked, expired, { ...a, sessionId: randomUUID() }]) {
        for (const [op, args] of [
          ["inventory"],
          ["reserve", [next, 9, "image/png"]],
          ["stored", [hash]],
          ["gc"],
          ["purge_moved"],
          ["forget", [hash]],
        ]) {
          await assert.rejects(rpc(d, op, args), { ...denied, message: "samma:not_a_device" });
        }
        assert.deepEqual(await read(d), []);
        await assert.rejects(insert(d, next), denied);
        assert.equal(await remove(d, hash), 0);
      }
      assert.deepEqual(await read(a), [object(a, hash)]);
      await insert(a, next);
    }
  );

  await t.test("validation, size confirmation, keyset paging and epoch checks", async () => {
    const d = await device(),
      first = "1".repeat(64),
      second = "2".repeat(64);
    for (const args of [
      [null],
      ["x"],
      ["A".repeat(64)],
      [first, null],
      [first, 0],
      [first, -1],
      [first, 52428801],
      [first, 1, null],
      [first, 1, "image/svg+xml"],
    ]) {
      assert.deepEqual(await reserve(d, ...args), invalid);
    }
    for (const [op, args] of [
      ["reserve", [first, 9, "image/png"]],
      ["inventory"],
      ["stored", [first]],
      ["forget", [first]],
      ["gc"],
      ["purge_moved"],
    ]) {
      assert.deepEqual(await rpc(d, op, args, 0), { status: "stale_epoch", epoch: 1 });
    }
    assert.deepEqual(await reserve(d, second, 52428800, "image/webp"), reserved);
    assert.deepEqual(await reserve(d, first), reserved);
    const confirm = () => rpc(d, "stored", [first]);
    assert.deepEqual(await confirm(), { status: "not_found" });
    await insert(d, first, {});
    assert.deepEqual(await confirm(), { status: "not_found" });
    // Simulate provider metadata, independent of the client's insert check.
    for (const size of [10, "oops", "9"]) {
      await h.asOwner("update storage.objects set metadata=$1 where name=$2", [
        { size },
        object(d, first),
      ]);
      assert.deepEqual(await confirm(), size === "9" ? stored : { status: "not_found" });
    }
    assert.deepEqual(await confirm(), stored);
    assert.deepEqual(await rpc(d, "inventory", [null, 1]), {
      status: "ok",
      items: [{ hash: first, size: 9, mime: "image/png", state: "stored" }],
      next_after_hash: first,
    });
    assert.deepEqual(await rpc(d, "inventory", [first, 1]), {
      status: "ok",
      items: [{ hash: second, size: 52428800, mime: "image/webp", state: "reserved" }],
      next_after_hash: null,
    });
    assert.deepEqual(await rpc(d, "inventory", [null, 0]), invalid);
  });

  await t.test(
    "push rejects missing or cleared hashes per item and preserves duplicate receipts",
    async () => {
      const d = await device(),
        hash = digest(),
        writer = randomUUID(),
        item = manifest(hash);
      await reserve(d, hash);
      await insert(d, hash);
      const items = [item, { ...manifest(digest()), entity: "note" }];
      const result = await push(d, items, writer);
      assert.deepEqual(result.results[0], {
        id: item.id,
        outcome: "rejected",
        code: "attachment_missing",
      });
      assert.equal(result.results[1].seq, 1);
      assert.deepEqual(await rpc(d, "stored", [hash]), stored);
      assert.deepEqual(await push(d, items, writer), result);
      assert.equal((await push(d, [item])).results[0].seq, 2);
      const patch = {
        id: item.id,
        entity: "attachment",
        op: "patch",
        expected: { lifecycle_rev: 2, fields: { hash: 2 } },
      };
      for (const change of [{ clear: ["hash"] }, { set: { hash: digest() } }]) {
        assert.equal(
          (await push(d, [{ ...patch, ...change }])).results[0].code,
          "attachment_missing"
        );
      }
      assert.equal((await push(d, [{ ...patch, set: { ref: "image.png" } }])).results[0].seq, 3);
    }
  );

  await t.test(
    "GC enforces grace, rechecks live references on delete and forget, and restarts the clock",
    async () => {
      const d = await device(),
        peer = await h.enrol(d.libraryId),
        hash = digest(),
        item = manifest(hash);
      const gc = (grace = 0) => rpc(d, "gc", [grace]);
      const forget = () => rpc(peer, "forget", [hash]);
      await upload(d, hash);
      assert.deepEqual(await gc(), empty);
      await age(d, hash, 6);
      assert.deepEqual(await gc(-1), empty);
      assert.equal(await remove(d, hash), 0);
      await age(d, hash);
      assert.deepEqual(await gc(10 * 86400), empty);
      assert.deepEqual((await gc()).deletable, [hash]);
      assert.deepEqual(await forget(), invalid);
      assert.equal((await push(peer, [item])).results[0].outcome, "applied");
      assert.equal(await remove(d, hash), 0);
      assert.deepEqual(await gc(), empty);
      // Even if an earlier scan somehow left a stale clock, a live reference wins.
      await age(d, hash);
      assert.equal(await remove(d, hash), 0);
      assert.deepEqual(await gc(), empty);
      const tombstone = (id, seq) => ({
        id,
        entity: "attachment",
        op: "delete",
        expected: { seq },
      });
      await push(peer, [tombstone(item.id, 1)]);
      assert.deepEqual(await gc(), empty);
      await age(d, hash, 6);
      const again = manifest(hash);
      assert.equal((await push(peer, [again])).results[0].seq, 3);
      assert.equal((await push(peer, [tombstone(again.id, 3)])).results[0].seq, 4);
      const row = await h.asOwner(
        "select unreferenced_since from samma.attachments where hash=$1",
        [hash]
      );
      assert.equal(row.rows[0].unreferenced_since, null);
      assert.deepEqual(await gc(), empty);
      await age(d, hash);
      assert.equal(await remove(d, hash), 1);
      assert.equal((await push(peer, [manifest(hash)])).results[0].code, "attachment_missing");
      assert.deepEqual(await forget(), ok);
      assert.deepEqual(await forget(), ok);
      assert.equal((await rpc(d, "inventory")).items.length, 0);
    }
  );

  await t.test(
    "an interrupted collection cannot strand or forget a replacement upload",
    async () => {
      const d = await device(),
        hash = digest();
      await upload(d, hash);
      await age(d, hash);
      assert.equal(await remove(d, hash), 1);
      assert.deepEqual(await reserve(d, hash), reserved);
      assert.deepEqual(await rpc(d, "forget", [hash]), invalid);
      await upload(d, hash);
      assert.equal(await remove(d, hash), 0);
      assert.equal((await push(d, [manifest(hash)])).results[0].outcome, "applied");
    }
  );

  await t.test("expired reservations can be collected with or without an upload", async () => {
    const d = await device(),
      hashes = [digest(), digest()].sort();
    for (const hash of hashes) await reserve(d, hash);
    await insert(d, hashes[0]);
    assert.deepEqual(await rpc(d, "forget", [hashes[1]]), invalid);
    await h.asOwner(
      "update samma.attachments set reserved_at=now()-interval '8 days' where library_id=$1",
      [d.libraryId]
    );
    assert.deepEqual((await rpc(d, "gc")).deletable, hashes);
    assert.equal(await remove(d, hashes[0]), 1);
    for (const hash of hashes) assert.deepEqual(await rpc(d, "forget", [hash]), ok);
  });

  await t.test(
    "frozen sources, importing targets, moved reads and explicit moved-source purge",
    async () => {
      const d = await device(),
        hash = digest(),
        pending = digest(),
        next = digest();
      const state = (s) =>
        h.asOwner("update samma.libraries set state=$1 where library_id=$2", [s, d.libraryId]);
      await upload(d, hash);
      await age(d, hash);
      await reserve(d, pending);
      assert.deepEqual(await rpc(d, "purge_moved"), { status: "not_moved" });
      for (const s of ["moved", "frozen"]) {
        await state(s);
        assert.equal((await reserve(d, next)).status, "moved_or_frozen");
        assert.equal((await rpc(d, "stored", [pending])).status, "moved_or_frozen");
        await assert.rejects(insert(d, pending), denied);
        assert.deepEqual(await read(d), [object(d, hash)]);
        assert.equal((await rpc(d, "inventory")).items.length, 2);
        assert.deepEqual(await rpc(d, "gc"), empty);
        assert.equal(await remove(d, hash), 0);
      }
      // Only this library's own importing target row opens writes.
      const other = await device();
      const move = (lib, role, state) =>
        h.asOwner("insert into samma.moves(library_id,move_id,role,state) values($1,$2,$3,$4)", [
          lib,
          randomUUID(),
          role,
          state,
        ]);
      await move(d.libraryId, "source", "frozen");
      await move(other.libraryId, "target", "importing");
      assert.equal((await reserve(d, next)).status, "moved_or_frozen");
      await h.asOwner("delete from samma.moves where library_id=$1", [d.libraryId]);
      await move(d.libraryId, "target", "importing");
      // A frozen target may import its manifest before copying the bytes.
      await as(
        d,
        "insert into samma.items(library_id,id,entity,seq,lifecycle_rev,fields) values($1,$2,'attachment',5,5,$3)",
        [d.libraryId, randomUUID(), { hash: next }],
        "samma_api"
      );
      await upload(d, next);
      await state("active");
      assert.deepEqual(await rpc(d, "gc"), empty);
      assert.equal(await remove(d, hash), 0);
      await h.asOwner("update samma.moves set state='activated' where library_id=$1", [
        d.libraryId,
      ]);
      await push(d, [manifest(next)]);
      await state("moved");
      const list = { status: "ok", deletable: [hash, pending, next].sort() };
      assert.deepEqual(await rpc(d, "purge_moved"), list);
      assert.deepEqual(await rpc(d, "purge_moved"), list);
      assert.deepEqual(await rpc(d, "forget", [next]), invalid);
      for (const key of list.deletable) {
        assert.equal(await remove(d, key), key === pending ? 0 : 1);
        assert.deepEqual(await rpc(d, "forget", [key]), ok);
      }
      assert.deepEqual(await rpc(d, "purge_moved"), empty);
      await h.asOwner("drop table samma.moves");
    }
  );

  await t.test(
    "Cloud charges both states once and shares the push and chunk minute budget",
    async () => {
      const d = await device(),
        hash = digest(),
        next = digest();
      await h.asOwner("update samma.instance set mode='cloud',attachment_byte_limit=10");
      await upload(d, hash);
      assert.deepEqual(await reserve(d, hash), stored);
      assert.deepEqual(await reserve(d, next, 1), reserved);
      assert.deepEqual(await reserve(d, digest(), 1), { status: "library_full" });
      assert.equal((await rpc(d, "inventory")).items.length, 2);
      const other = await device();
      const race = await Promise.all([reserve(other, digest(), 6), reserve(other, digest(), 6)]);
      assert.deepEqual(race.map((r) => r.status).sort(), ["library_full", "ok"]);
      await h.asOwner("update samma.instance set library_writes_per_minute=1");
      await h.asOwner("update samma.libraries set write_minute=null");
      assert.deepEqual(await reserve(d, next, 1), reserved);
      assert.equal((await push(d, [])).status, "rate_limited");
      assert.equal((await rpc(d, "stored", [next])).status, "rate_limited");
      assert.equal((await rpc(d, "gc")).status, "rate_limited");
      assert.equal((await rpc(d, "forget", [next])).status, "rate_limited");
      assert.equal((await rpc(d, "inventory")).status, "ok");
      await h.asOwner("update samma.libraries set write_minute=null");
      assert.equal((await push(d, [])).status, "ok");
      assert.equal((await reserve(d, next, 1)).status, "rate_limited");
    }
  );
});

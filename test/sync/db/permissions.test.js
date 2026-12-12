const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash, randomUUID } = require("node:crypto");
const { startPgCluster } = require("../harness/pgCluster");
const { createPgTransport } = require("../../../src/helpers/sync/transport/pgTransport");

const hash = (value) => createHash("sha256").update(value).digest("hex");
const emptyHash = hash("");
const move = `'${randomUUID()}'`;
const rpcArgs = {
  hello: "(1,'{}')",
  set_policy: "(1,0,'{}')",
  push: `(1,'${randomUUID()}',1,1,'${emptyHash}','[]')`,
  pull: "(1,0)",
  inventory: "(1)",
  attachment_reserve: `(1,'${emptyHash}',1,'image/png')`,
  attachment_stored: `(1,'${emptyHash}')`,
  attachment_inventory: "(1)",
  attachment_gc: "(1)",
  attachment_forget: `(1,'${emptyHash}')`,
  attachment_purge_moved: "(1)",
  put_blob_chunks: `(1,'${emptyHash}',0,0,'[]')`,
  get_blob: `(1,'${emptyHash}')`,
  move_freeze: `(1,${move},'{}')`,
  move_export: `(1,${move},0)`,
  move_receipts: `(1,${move})`,
  move_blobs: `(1,${move})`,
  move_digest: `(1,${move})`,
  move_finish: `(1,${move},'{}')`,
  move_abort: `(1,${move})`,
  move_purge: `(${move},true)`,
  move_adopt: `(${move},'${randomUUID()}','{}')`,
  move_import: `(${move},'[]','[]')`,
  move_import_receipts: `(${move},'[]')`,
  move_put_blob_chunks: `(${move},'${emptyHash}',0,0,'[]')`,
  move_digest_target: `(${move})`,
  move_create_invites: `(${move},'{}')`,
  move_activate: `(${move},'${emptyHash}',0,'',2)`,
  move_cancel: `(${move})`,
  move_status: `(${move})`,
};

test("sync permissions", async (t) => {
  const h = await startPgCluster(t);
  if (!h) return;
  const library = await h.createLibrary(),
    a = await h.enrol(library);
  const second = await h.createLibrary(),
    b = await h.enrol(second);
  async function as(role, claims, sql, topic) {
    const c = await h.pool.connect();
    try {
      await c.query("begin");
      await c.query(`set local role ${role}`);
      await c.query("select set_config('request.jwt.claims',$1,true)", [JSON.stringify(claims)]);
      if (topic) await c.query("select set_config('realtime.topic',$1,true)", [topic]);
      return await c.query(sql);
    } finally {
      try {
        await c.query("rollback");
      } finally {
        c.release();
      }
    }
  }
  const jwt = (d) => ({ sub: d.authUserId, session_id: d.sessionId, role: "authenticated" });
  const deviceRpcArgs = { ...rpcArgs, create_invite: "()", devices: "()", remove_device: "(null)" };
  const pub = Object.entries(deviceRpcArgs).map(
    ([name, args]) => `select public.samma_${name}${args}`
  );
  async function expectNonDevice(claims) {
    for (const sql of pub)
      await assert.rejects(as("authenticated", claims, sql), {
        code: "42501",
        message: "samma:not_a_device",
      });
  }
  await t.test("public RPCs have the designated owner, search path, and ACL", async () => {
    const { rows } =
      await h.asOwner(`select proname, pg_get_userbyid(proowner) owner,prosecdef, proconfig,
      has_function_privilege('authenticated',oid,'EXECUTE') authenticated,
      has_function_privilege('anon',oid,'EXECUTE') anon,has_function_privilege('service_role',oid,'EXECUTE') service_role
      from pg_proc where pronamespace='public'::regnamespace and starts_with(proname,'samma_')`);
    assert.deepEqual(
      rows.map((r) => r.proname).sort(),
      [...Object.keys(rpcArgs), "create_invite", "devices", "remove_device", "redeem_invite"]
        .map((n) => "samma_" + n)
        .sort()
    );
    for (const r of rows) {
      assert.equal(
        r.owner,
        Object.hasOwn(rpcArgs, r.proname.slice(6)) ? "samma_api" : "samma_admin"
      );
      assert.equal(r.prosecdef, true);
      assert.deepEqual(r.proconfig, ['search_path=""']);
      assert.equal(r.authenticated, true);
      assert.equal(r.anon, false);
      assert.equal(r.service_role, false);
    }
    for (const sql of pub) await assert.rejects(as("anon", jwt(a), sql), { code: "42501" });
  });

  await t.test("self-test catches leaked execution and missing move grants", async () => {
    for (const change of [
      "grant execute on function public.samma_move_status(uuid) to service_role",
      "revoke execute on function public.samma_move_cancel(uuid) from authenticated",
      "grant execute on function samma.move_digest(uuid,bigint) to anon",
      "alter function samma.push_batch(int,uuid,int,bigint,text,jsonb) reset search_path",
      "alter function public.samma_move_purge(uuid,boolean) owner to current_user",
    ]) {
      assert.equal(
        (await as(h.owner, {}, change + "; select samma.samma_self_test() as ok"))[1].rows[0].ok,
        false
      );
    }
  });

  await t.test(
    "every private table forces RLS and every client role lacks private grants",
    async () => {
      const tables = (
        await h.asOwner(`select c.relname,c.relrowsecurity,c.relforcerowsecurity,
      (select attname from pg_attribute where attrelid=c.oid and attnum=1) col
      from pg_class c where relnamespace='samma'::regnamespace and relkind='r'`)
      ).rows;
      assert.equal(tables.length, 12);
      for (const table of tables) {
        assert.equal(table.relrowsecurity, true);
        assert.equal(table.relforcerowsecurity, true);
        const name = "samma." + table.relname;
        for (const role of ["anon", "authenticated", "service_role"]) {
          const acl = await h.asOwner(
            `select has_table_privilege($1,$2,'SELECT,INSERT,UPDATE,DELETE') priv,
          has_any_column_privilege($1,$2,'SELECT,INSERT,UPDATE') col`,
            [role, name]
          );
          assert.deepEqual(acl.rows[0], { priv: false, col: false });
          if (role === "service_role") continue;
          for (const sql of [
            `select * from ${name}`,
            `insert into ${name} default values`,
            `update ${name} set ${table.col}=${table.col}`,
            `delete from ${name}`,
          ]) {
            await assert.rejects(as(role, jwt(a), sql), { code: "42501" });
          }
        }
      }
      for (const role of ["anon", "authenticated", "service_role"]) {
        for (const helper of [
          "caller()",
          "caller_library()",
          "dev_enrol(null,null,null,null)",
          "move_digest(null,0)",
          "move_lock()",
          "move_rekey(null)",
          "attachment_access(null,null)",
          "attachment_object(null)",
        ]) {
          await assert.rejects(as(role, jwt(a), `select samma.${helper}`), { code: "42501" });
        }
      }
      assert.deepEqual(
        (
          await h.asOwner(
            "select rolcanlogin, rolbypassrls from pg_roles where rolname in ('samma_api','samma_admin')"
          )
        ).rows,
        Array(2).fill({ rolcanlogin: false, rolbypassrls: false })
      );
    }
  );

  await t.test(
    "unknown, wrong-session, removed, ambiguous and erased devices are refused by every RPC",
    async () => {
      await expectNonDevice({ sub: randomUUID(), session_id: randomUUID() });
      await expectNonDevice({ ...jwt(a), session_id: randomUUID() });
      const gone = await h.enrol(library);
      await h.asOwner("update samma.devices set removed_at=now() where device_id=$1", [
        gone.deviceId,
      ]);
      await expectNonDevice(jwt(gone));
      const ambiguous = await h.enrol(library);
      await h.asOwner("select samma.dev_enrol($1,$2,null,'duplicate')", [
        second,
        ambiguous.authUserId,
      ]);
      await expectNonDevice(jwt(ambiguous));
      const erased = await h.enrol(await h.createLibrary());
      await h.asOwner("update samma.libraries set state='erased' where library_id=$1", [
        erased.libraryId,
      ]);
      await expectNonDevice(jwt(erased));
    }
  );

  await t.test(
    "Realtime restricts both the subscription and the rows to active devices",
    async () => {
      const own = "samma:lib:" + library;
      const other = "samma:lib:" + second;
      for (const device of [a, b])
        await device.transport.setPolicy({ epoch: 1, expectedRev: 0, policy: {} });
      const read = async (claims, topic) =>
        (await as("authenticated", claims, "select topic from realtime.messages", topic)).rows;
      assert.deepEqual(await read(jwt(a), own), [{ topic: own }]);
      assert.deepEqual(await read(jwt(b), other), [{ topic: other }]);
      assert.deepEqual(await read(jwt(a), other), []);
      assert.deepEqual(await read(jwt(b), own), []);
      assert.deepEqual(await read({}, own), []);
      assert.deepEqual(await read({ ...jwt(a), session_id: randomUUID() }, own), []);
      const peer = await h.enrol(library);
      assert.deepEqual(await read(jwt(peer), own), [{ topic: own }]);
      await h.asOwner("update samma.devices set removed_at=now() where device_id=$1", [
        peer.deviceId,
      ]);
      assert.deepEqual(await read(jwt(peer), own), []);
      for (const state of ["frozen", "moved", "erased"]) {
        await h.asOwner("update samma.libraries set state=$1 where library_id=$2", [state, second]);
        assert.deepEqual(await read(jwt(b), other), []);
      }
      await h.asOwner("update samma.libraries set state='active' where library_id=$1", [second]);
      await assert.rejects(
        as(
          "authenticated",
          jwt(a),
          "select realtime.send('{}','changed',realtime.topic(),true)",
          own
        ),
        { code: "42501" }
      );
    }
  );

  await t.test(
    "move records and invite digests are scoped by RLS even without a library filter",
    async () => {
      const target = await h.enrol(await h.createLibrary());
      const tag = { moveId: randomUUID() };
      await target.transport.moveAdopt({ ...tag, libraryId: target.libraryId, source: {} });
      await target.transport.moveCreateInvites({ ...tag, deviceIds: [randomUUID()] });
      for (const table of ["moves", "invites"]) {
        const query = "select library_id from samma." + table;
        assert.deepEqual((await as("samma_api", jwt(a), query)).rows, []);
        assert.deepEqual((await as("samma_api", jwt(target), query)).rows, [
          { library_id: target.libraryId },
        ]);
      }
    }
  );

  await t.test(
    "RPCs and API-role RLS isolate item, cursor, receipt and blob data by library",
    async () => {
      const id = randomUUID(),
        writerId = randomUUID(),
        secretHash = hash("private");
      const push = (d, items) =>
        d.transport.push({
          epoch: 1,
          writerId,
          writerVersion: 1,
          batchNo: 1,
          items,
          requestHash: hash(JSON.stringify(items)),
        });
      const put = (d, data) =>
        d.transport.putBlobChunks({
          epoch: 1,
          hash: secretHash,
          size: 7,
          chunkCount: 1,
          chunks: data ? [{ n: 0, data: Buffer.from(data).toString("base64") }] : [],
        });
      assert.equal((await put(b, "private")).complete, true);
      assert.equal(
        (
          await push(b, [
            {
              id,
              entity: "note",
              op: "create",
              expected: { lifecycle_rev: 0 },
              set: { body: "private" },
            },
          ])
        ).last_seq,
        1
      );
      const head = await b.transport.hello(1, {});
      const hello = await a.transport.hello(1, {}, 1, head.chain_head);
      assert.equal(hello.cursor_ok, false);
      assert.equal(hello.library_id, a.libraryId);
      assert.equal(hello.storage_bytes, 0);
      assert.deepEqual((await a.transport.pull({ epoch: 1, cursor: 0 })).items, []);
      assert.deepEqual((await a.transport.inventory({ epoch: 1 })).items, []);
      assert.deepEqual(await a.transport.getBlob({ epoch: 1, hash: secretHash }), {
        status: "not_found",
      });
      assert.deepEqual(await put(a), { status: "ok", complete: false, missing: [0] });
      const r = await push(a, [
        { id, entity: "note", op: "delete", expected: { seq: 1 } },
        {
          id,
          entity: "note",
          op: "create",
          expected: { lifecycle_rev: 0 },
          set: { body: { $blob: secretHash, size: 7 } },
        },
      ]);
      assert.deepEqual(
        r.results.map((x) => x.code),
        ["not_found", "blob_missing"]
      );
      assert.equal(
        (await b.transport.pull({ epoch: 1, cursor: 0 })).items[0].fields.body,
        "private"
      );
      // Omit the library filter deliberately: the database policy itself scopes both access paths.
      assert.deepEqual((await as("samma_api", jwt(a), "select id from samma.items")).rows, []);
      assert.equal(
        (await as("samma_api", jwt(a), "update samma.items set origin=null")).rowCount,
        0
      );
      assert.equal((await as("samma_api", jwt(b), "select id from samma.items")).rows.length, 1);
    }
  );
});

test("transport reports connection acquisition failures as network errors", async () => {
  const transport = createPgTransport({
    pool: {
      connect: async () => {
        throw new Error("connection refused");
      },
    },
  });
  await assert.rejects(transport.pull({ epoch: 1, cursor: 0 }), { code: "network" });
});

test("Postgres transport bounds pool acquisition and discards a timed-out client", async () => {
  const timeoutMs = 12345;
  let discarded;
  const queryLog = [];
  const pool = {
    options: {},
    connect: async () => ({
      query: async (query) => {
        queryLog.push(query);
        if (query.text.includes("samma_pull"))
          throw Object.assign(new Error("statement timeout"), { code: "57014" });
      },
      release: (discard) => {
        discarded = discard;
      },
    }),
  };
  const transport = createPgTransport({ pool, timeoutMs });
  await assert.rejects(transport.pull({ epoch: 1, cursor: 0 }), { code: "network" });
  assert.equal(pool.options.connectionTimeoutMillis, timeoutMs);
  assert.equal(pool.options.statement_timeout, timeoutMs);
  assert.ok(queryLog.every((query) => query.query_timeout === timeoutMs));
  assert.ok(
    queryLog.some(
      (query) =>
        query.text.includes("statement_timeout") && query.values.includes(String(timeoutMs))
    )
  );
  assert.equal(discarded, true);
});

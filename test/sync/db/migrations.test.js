const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash, randomUUID } = require("node:crypto");
const { verifyStorage } = require("../../../src/helpers/sync/setup/verify");
const { ATTACHMENTS_SCHEMA_VERSION } = require("../../../src/helpers/sync/attachments");
const { hashJson } = require("../../../src/helpers/sync/canonicalJson");
const { startPgCluster } = require("../harness/pgCluster");
const {
  loadMigrations,
  applyMigrations,
} = require("../../../src/helpers/sync/setup/migrationRunner");

test("migration ledger with a non-superuser owner", async (t) => {
  const h = await startPgCluster(t, { migrate: false });
  if (!h) return;
  const migrations = loadMigrations(h.migrationsDir);
  assert.equal(
    migrations.find((m) => m.name.endsWith("_attachments.sql")).version,
    ATTACHMENTS_SCHEMA_VERSION
  );
  assert.deepEqual(
    migrations.map(({ version }) => version),
    migrations.map((_, index) => index + 1)
  );
  const apply = (list = migrations, query = h.asOwner) =>
    applyMigrations({ query, migrations: list, appliedBy: "test' $samma$ installer $samma_" });
  await t.test("a later migration cannot bootstrap a missing ledger", async () => {
    await assert.rejects(apply([{ ...migrations[0], version: 2 }]), /missing migration ledger/i);
  });
  await t.test("two racing fresh installs apply exactly once", async () => {
    await Promise.all([apply(), apply()]);
    assert.deepEqual((await h.asOwner("select mode,schema_version from samma.instance")).rows, [
      { mode: "own", schema_version: migrations.at(-1).version },
    ]);
    const { rows } = await h.asOwner(
      "select version,name,checksum,applied_by from samma.schema_migrations order by version"
    );
    assert.deepEqual(
      rows,
      migrations.map(({ version, name, checksum }) => ({
        version,
        name,
        checksum,
        applied_by: "test' $samma$ installer $samma_",
      }))
    );
    assert.equal(
      (await h.asOwner("select rolsuper from pg_roles where rolname=current_user")).rows[0]
        .rolsuper,
      false
    );
  });
  await t.test("publishes the latest ledger version and verifies the own RPC surface", async () => {
    assert.deepEqual(
      (await h.asOwner("select schema_version,samma.samma_self_test() as ok from samma.instance"))
        .rows,
      [{ schema_version: migrations.at(-1).version, ok: true }]
    );
  });
  await t.test("re-apply preserves original ledger and instance", async () => {
    const query = "select instance_id,applied_at from samma.instance,samma.schema_migrations";
    const before = (await h.asOwner(query)).rows;
    await apply();
    assert.deepEqual((await h.asOwner(query)).rows, before);
  });
  await t.test("changed migration file is refused by the database", async () => {
    const sql = migrations[0].sql + "\n-- changed";
    const checksum = createHash("sha256").update(sql).digest("hex");
    await assert.rejects(apply([{ ...migrations[0], sql, checksum }]), /checksum mismatch/i);
  });
  await t.test("a gap leaves the ledger and schema untouched", async () => {
    await assert.rejects(
      apply([{ ...migrations[0], version: migrations.length + 2 }]),
      /missing previous migration/i
    );
    assert.equal(
      (await h.asOwner("select from samma.schema_migrations")).rowCount,
      migrations.length
    );
  });
  await t.test("the outside check and SQL self-test detect bucket and policy drift", async () => {
    const api = { runQuery: async (_, sql) => (await h.asOwner(sql)).rows };
    const selfTest = async () => (await h.asOwner("select samma.samma_self_test() ok")).rows[0].ok;
    await verifyStorage(api);
    assert.equal(await selfTest(), true);
    const c = await h.pool.connect();
    try {
      for (const sql of [
        "update storage.buckets set public=true",
        "update storage.buckets set file_size_limit=null",
        "alter table storage.objects disable row level security",
        "create policy open_bucket on storage.buckets for update using (true)",
        "drop policy samma_attachment_read on storage.objects",
        "alter policy samma_attachment_insert on storage.objects with check (true)",
        "alter policy samma_attachment_delete on storage.objects to anon",
        "create policy other on storage.objects for update using (true)",
      ]) {
        await c.query("begin");
        await c.query("set local role " + h.owner);
        await c.query(sql);
        assert.equal((await c.query("select samma.samma_self_test() ok")).rows[0].ok, false, sql);
        await assert.rejects(
          verifyStorage({ runQuery: async (_, query) => (await c.query(query)).rows }),
          { code: "verification_failed" }
        );
        await c.query("rollback");
      }
    } finally {
      c.release(true);
    }
    assert.equal(await selfTest(), true);
  });
  await t.test("lost commit reply and retry leave one copy of the next migration", async () => {
    const sql = "create table samma.upgrade_example (id int)";
    const list = [
      ...migrations,
      {
        sql,
        version: migrations.length + 1,
        name: "example.sql",
        checksum: createHash("sha256").update(sql).digest("hex"),
      },
    ];
    let requests = 0;
    await assert.rejects(
      apply(list, async (sqlText) => {
        await h.asOwner(sqlText);
        if (++requests === list.length) throw new Error("reply lost");
      }),
      /reply lost/
    );
    await apply(list);
    assert.deepEqual(
      (await h.asOwner("select version from samma.schema_migrations order by version")).rows,
      list.map(({ version }) => ({ version }))
    );
  });
});

for (const mode of ["own", "cloud"]) {
  test(`${mode} upgrades a populated chats library and keeps every phase after reactivation`, async (t) => {
    const h = await startPgCluster(t, { migrate: false });
    if (!h) return;
    const migrations = loadMigrations(h.migrationsDir);
    const apply = (list) =>
      applyMigrations({ query: h.asOwner, migrations: list, appliedBy: "test" });
    await apply(migrations.slice(0, ATTACHMENTS_SCHEMA_VERSION - 1));
    if (mode === "cloud") await h.asOwner("update samma.instance set mode='cloud'");
    const { transport } = await h.enrol(await h.createLibrary());
    const push = (items) =>
      transport.push({
        epoch: 1,
        writerId: randomUUID(),
        writerVersion: 1,
        batchNo: 1,
        requestHash: hashJson(items),
        items,
      });
    const id = randomUUID();
    const policy = { dictation: false };
    assert.equal((await transport.hello(1, {})).schema_version, ATTACHMENTS_SCHEMA_VERSION - 1);
    await transport.setPolicy({ epoch: 1, expectedRev: 0, policy });
    const created = await push([
      {
        id,
        entity: "conversation",
        op: "create",
        expected: { lifecycle_rev: 0 },
        set: { title: "Chat" },
      },
    ]);
    assert.equal(created.results[0].outcome, "applied");
    await apply(migrations);
    const check = async () => {
      const { rows } = await h.asOwner(
        "select mode,schema_version,samma.samma_self_test() ok from samma.instance"
      );
      assert.deepEqual(rows, [{ mode, schema_version: migrations.at(-1).version, ok: true }]);
    };
    await check();
    // A finalizer relying on alphabetical row-trigger order would run too early.
    await h.asOwner("alter trigger upgrade_storage_rpcs on samma.instance rename to aaa_finalize");
    await h.asOwner("update samma.instance set mode=mode");
    await check();
    await h.asOwner("update samma.instance set schema_version=schema_version");
    await check();
    const hello = await transport.hello(1, {});
    assert.deepEqual(hello.policy, policy);
    assert.equal(hello.policy_rev, 1);
    const result = await push([{ id, entity: "conversation", op: "withdraw" }]);
    assert.deepEqual(result.results[0].withdrawn, [id]);
    assert.equal((await transport.pull({ epoch: 1, cursor: 0 })).items[0].withdrawn, true);
    assert.equal((await transport.attachmentInventory({ epoch: 1 })).status, "ok");
    assert.equal((await h.asOwner("select from realtime.messages")).rowCount, 3);

    const client = await h.pool.connect();
    try {
      for (const sql of [
        "alter table samma.items no force row level security",
        "alter table samma.attachments disable row level security",
        "grant select(policy_rev) on samma.libraries to anon",
        "alter function public.samma_set_policy(int,bigint,jsonb) reset search_path",
        "alter function samma.item_snapshot(samma.items) security invoker",
        "alter function public.samma_attachment_gc(int,int) rename to samma_wrong_rpc",
        "alter policy samma_receive on realtime.messages using (true)",
        "drop policy samma_attachment_delete on storage.objects",
        "update storage.buckets set public=true",
        ...(mode === "cloud"
          ? ["grant execute on function public.samma_erase_library(boolean) to service_role"]
          : []),
      ]) {
        await client.query("begin");
        await client.query("set local role " + h.owner);
        await client.query(sql);
        assert.equal(
          (await client.query("select samma.samma_self_test() ok")).rows[0].ok,
          false,
          sql
        );
        await client.query("rollback");
      }
    } finally {
      client.release(true);
    }
    await check();
  });
}

test("schema 9 upgrades without Realtime and existing devices can still write", async (t) => {
  const h = await startPgCluster(t, { migrate: false });
  if (!h) return;
  await h.asOwner("drop schema realtime cascade");
  const migrations = loadMigrations(h.migrationsDir);
  const apply = (list) =>
    applyMigrations({ query: h.asOwner, migrations: list, appliedBy: "test" });
  await apply(migrations.slice(0, 9));
  const library = await h.createLibrary();
  const { transport } = await h.enrol(library);
  await apply(migrations.slice(9));
  assert.equal((await transport.hello(1, {})).policy_rev, 0);
  assert.equal((await transport.setPolicy({ epoch: 1, expectedRev: 0, policy: {} })).status, "ok");
  const items = [
    { id: randomUUID(), entity: "note", op: "create", expected: { lifecycle_rev: 0 } },
  ];
  const reply = await transport.push({
    epoch: 1,
    writerId: randomUUID(),
    writerVersion: 1,
    batchNo: 1,
    requestHash: createHash("sha256").update(JSON.stringify(items)).digest("hex"),
    items,
  });
  assert.equal(reply.last_seq, 1);
});

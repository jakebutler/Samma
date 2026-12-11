const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { startPgCluster } = require("../harness/pgCluster");
const {
  loadMigrations,
  applyMigrations,
} = require("../../../src/helpers/sync/setup/migrationRunner");

test("migration ledger with a non-superuser owner", async (t) => {
  const h = await startPgCluster(t, { migrate: false });
  if (!h) return;
  const migrations = loadMigrations(h.migrationsDir);
  const apply = (list = migrations, query = h.asOwner) =>
    applyMigrations({ query, migrations: list, appliedBy: "test' $samma$ installer $samma_" });
  await t.test("a later migration cannot bootstrap a missing ledger", async () => {
    await assert.rejects(apply([{ ...migrations[0], version: 2 }]), /missing migration ledger/i);
  });
  await t.test("two racing fresh installs apply exactly once", async () => {
    await Promise.all([apply(), apply()]);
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

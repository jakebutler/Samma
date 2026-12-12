const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createManagementApi } = require("../../../src/helpers/sync/setup/managementApi");
const {
  loadMigrations,
  applyMigrations,
} = require("../../../src/helpers/sync/setup/migrationRunner");
const { verifyStorage } = require("../../../src/helpers/sync/setup/verify");

test(
  "dev only: Management API can install and verify Storage, rolled back",
  {
    skip: process.env.SAMMA_SYNC_STORAGE_LIVE !== "1",
    timeout: 60000,
  },
  async () => {
    const env = require("dotenv").parse(
      fs.readFileSync(path.join(os.homedir(), "Documents/GitHub/samma/.env.local"))
    );
    const ref = /^https:\/\/([a-z0-9]{20})\.supabase\.co\/?$/.exec(
      env.NEXT_PUBLIC_SUPABASE_URL
    )?.[1];
    assert.ok(ref && ref !== env.SAMMA_CLOUD_PROJECT_REF);
    const api = createManagementApi({ accessToken: env.SUPABASE_ACCESS_TOKEN });
    const query = (sql) => api.runQuery(ref, sql);
    const state =
      "select mode,schema_version,(select count(*) from storage.buckets where id='samma-attachments') buckets from samma.instance";
    const before = await query(state);
    assert.equal(before[0].mode, "own");
    const statements = [];
    await applyMigrations({
      migrations: loadMigrations(path.resolve(__dirname, "../../../resources/sync/migrations")),
      appliedBy: "storage-rollback-test",
      query: (sql) => {
        assert.match(sql, /^begin isolation level read committed;[\s\S]+commit;$/);
        statements.push(
          sql
            .slice(sql.indexOf(";") + 1, sql.lastIndexOf("commit;"))
            .replace(
              "select pg_catalog.pg_advisory_xact_lock",
              "perform pg_catalog.pg_advisory_xact_lock"
            )
        );
      },
    });
    // Run both catalog checks inside one request. Catch and roll back all changes
    // through an inner subtransaction so the endpoint can return the result row.
    await verifyStorage(
      {
        runQuery: async (_ref, check) => {
          const rows = await query(`
      begin;
      set local lock_timeout='3s';
      create temp table storage_probe (result jsonb) on commit drop;
      do $probe$ declare result_row jsonb;
      begin
        begin
          if (select mode from samma.instance) is distinct from 'own' then raise exception 'not own'; end if;
          ${statements.join("\n")}
          select to_jsonb(v) into result_row from (${check}) v;
          raise exception using errcode='SM010',message='roll back probe';
        exception when sqlstate 'SM010' then null;
        end;
        insert into storage_probe values(result_row);
      end $probe$;
      select result from storage_probe;
      commit;`);
          return rows.map(({ result }) => result);
        },
      },
      ref
    );
    assert.deepEqual(await query(state), before);
  }
);

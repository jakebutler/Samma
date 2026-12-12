const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

function loadMigrations(dir) {
  return fs
    .readdirSync(dir)
    .sort()
    .filter((name) => /^\d{4}_[\w-]+\.sql$/.test(name))
    .map((name) => {
      const sql = fs.readFileSync(path.join(dir, name), "utf8");
      return { version: Number(name.slice(0, 4)), name, sql, checksum: checksum(sql) };
    });
}

function checksum(sql) {
  return createHash("sha256").update(sql).digest("hex");
}

// Both migration bodies and attribution can contain SQL delimiters or backslashes.
function literal(text) {
  let tag = "samma";
  while (text.includes(`$${tag}`)) tag += "_";
  return `$${tag}$${text}$${tag}$`;
}

async function applyMigrations({ query, migrations, appliedBy }) {
  for (const [i, migration] of migrations.entries()) {
    const { version, sql, name } = migration;
    if (
      !Number.isSafeInteger(version) ||
      version < 1 ||
      (i && version <= migrations[i - 1].version)
    )
      throw new Error("Expected positive migration versions in ascending order");
    if (checksum(sql) !== migration.checksum)
      throw new Error(`Migration ${version} checksum mismatch`);
    const guard = `
      declare stored text;
      begin
        if pg_catalog.to_regclass('samma.schema_migrations') is not null then
          select checksum into stored from samma.schema_migrations where version = ${version};
          if found then
            if stored <> ${literal(migration.checksum)} then
              raise exception 'Migration ${version} checksum mismatch';
            end if;
            return;
          end if;
          if ${version} > 1 and not exists
            (select from samma.schema_migrations where version = ${version - 1}) then
            raise exception 'Missing previous migration for ${version}';
          end if;
        elsif ${version} <> 1 then
          raise exception 'Missing migration ledger';
        end if;
        execute ${literal(sql)};
        insert into samma.schema_migrations(version, name, checksum, applied_by)
        values (${version}, ${literal(name)}, ${literal(migration.checksum)}, ${literal(appliedBy)});
      end`;
    await query(`begin isolation level read committed;
      select pg_catalog.pg_advisory_xact_lock(1935764845);
      do ${literal(guard)};
      commit;`);
  }
}

module.exports = { loadMigrations, applyMigrations };

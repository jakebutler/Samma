const { randomUUID } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { Client, Pool } = require("pg");
const {
  applyMigrations,
  loadMigrations,
} = require("../../../src/helpers/sync/setup/migrationRunner");
const { createPgTransport } = require("../../../src/helpers/sync/transport/pgTransport");

const migrationsDir = path.resolve(__dirname, "../../../resources/sync/migrations");

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) =>
    server.once("error", reject).listen(0, "127.0.0.1", resolve)
  );
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function binaryDir() {
  const dirs = [...process.env.PATH.split(path.delimiter), "/opt/homebrew/bin"];
  try {
    dirs.push(execFileSync("pg_config", ["--bindir"], { encoding: "utf8" }).trim());
  } catch {}
  return dirs.find((dir) =>
    ["initdb", "pg_ctl"].every((name) => fs.existsSync(path.join(dir, name)))
  );
}

async function startPgCluster(t, { migrate = true } = {}, parentConfig) {
  let config;
  let stop;
  let closeConnections;
  t.after(async () => {
    try {
      if (closeConnections) await closeConnections();
    } finally {
      if (stop) {
        process.off("exit", stop);
        stop();
      }
    }
  });
  if (parentConfig) {
    config = parentConfig;
  } else if (process.env.SAMMA_SYNC_PG_URL) {
    config = { connectionString: process.env.SAMMA_SYNC_PG_URL };
  } else {
    const bin = binaryDir();
    if (!bin) {
      t.skip("PostgreSQL binaries unavailable; set SAMMA_SYNC_PG_URL to run database tests");
      return null;
    }
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "samma-pg-"));
    const data = path.join(root, "data");
    const port = await freePort();
    const ctl = (...args) =>
      execFileSync(path.join(bin, "pg_ctl"), ["-D", data, ...args], { stdio: "pipe" });
    stop = () => {
      if (fs.existsSync(path.join(data, "postmaster.pid"))) ctl("-m", "immediate", "-w", "stop");
      fs.rmSync(root, { recursive: true, force: true });
    };
    process.once("exit", stop);
    execFileSync(
      path.join(bin, "initdb"),
      ["-D", data, "-A", "trust", "-U", "postgres", "--encoding=UTF8", "--no-locale"],
      { stdio: "pipe" }
    );
    ctl(
      "-l",
      path.join(root, "server.log"),
      "-o",
      `-F -p ${port} -h 127.0.0.1 -k ''`,
      "-w",
      "start"
    );
    config = { user: "postgres", database: "postgres", host: "127.0.0.1", port };
  }

  const suffix = randomUUID().replaceAll("-", "");
  const owner = `samma_owner_${suffix}`;
  const dbName = `samma_test_${suffix}`;
  const dbConfig = { ...config, database: dbName };
  if (config.connectionString) {
    const url = new URL(config.connectionString);
    url.pathname = "/" + dbName;
    dbConfig.connectionString = url.href;
  }
  const admin = new Client(config);
  await admin.connect();
  const pool = new Pool(dbConfig);
  // One coordinator per existing cluster, since roles are shared by its databases.
  const createdRoles = [];
  let ownerCreated = false;
  let databaseCreated = false;
  async function cleanup() {
    await pool.end();
    try {
      if (databaseCreated) await admin.query(`drop database ${dbName} with (force)`);
      if (ownerCreated) await admin.query(`drop role ${owner}`);
      for (const role of createdRoles) await admin.query(`drop role ${role}`);
    } finally {
      await admin.end();
    }
  }
  closeConnections = stop
    ? async () => {
        await pool.end();
        await admin.end();
      }
    : cleanup;

  async function asOwner(sql, values) {
    const client = await pool.connect();
    let discard = false;
    try {
      await client.query(`set role ${owner}`);
      return await client.query(sql, values);
    } catch (error) {
      discard = true;
      throw error;
    } finally {
      try {
        if (!discard) await client.query("reset role");
      } finally {
        client.release(discard);
      }
    }
  }
  // A shared server needs the cluster-wide fixture roles until the last test in
  // this file finishes. Disconnecting admin releases this lock after cleanup.
  if (!stop && !parentConfig) await admin.query("select pg_advisory_lock(1935764846)");

  await admin.query(`create role ${owner} nologin createrole`);
  ownerCreated = true;
  await admin.query(`grant ${owner} to current_user`);
  await admin.query(`create database ${dbName} owner ${owner} template template0`);
  databaseCreated = true;
  // Bootstrap cluster-wide roles on shared servers, including PG16+ ADMIN OPTION.
  if (!stop) {
    for (const role of [
      "anon",
      "authenticated",
      "service_role",
      "supabase_auth_admin",
      "samma_api",
      "samma_admin",
    ]) {
      if (!(await admin.query("select from pg_roles where rolname=$1", [role])).rowCount) {
        await admin.query(`create role ${role} nologin`);
        createdRoles.push(role);
      }
      if (role.startsWith("samma_"))
        await admin.query(`grant ${role} to ${owner} with admin option`);
    }
  }
  // In PG14 template0's public schema belongs to the bootstrap superuser.
  await pool.query(`alter schema public owner to ${owner}`);
  await asOwner(fs.readFileSync(path.join(__dirname, "../db/supabaseStub.sql"), "utf8"));
  if (migrate)
    await applyMigrations({
      query: asOwner,
      migrations: loadMigrations(migrationsDir),
      appliedBy: "pgCluster",
    });

  async function createLibrary() {
    return (await asOwner("insert into samma.libraries default values returning library_id"))
      .rows[0].library_id;
  }
  function transport(device) {
    return createPgTransport({ pool, ...device });
  }
  async function enrol(libraryId, name = "Mac") {
    const authUserId = randomUUID();
    const sessionId = randomUUID();
    await asOwner("insert into auth.users values ($1)", [authUserId]);
    await asOwner("insert into auth.sessions values ($1,$2)", [sessionId, authUserId]);
    const { rows } = await asOwner("select samma.dev_enrol($1,$2,$3,$4) as id", [
      libraryId,
      authUserId,
      sessionId,
      name,
    ]);
    const device = { libraryId, authUserId, sessionId, deviceId: rows[0].id };
    return { ...device, transport: transport(device) };
  }
  // Start a separate local server when possible. On a shared CI server use
  // another database under the parent's existing cluster-wide role lock.
  const startPeer = (subtest, options) =>
    startPgCluster(subtest, options, stop ? undefined : config);
  return { pool, owner, asOwner, createLibrary, enrol, transport, migrationsDir, startPeer };
}

module.exports = { startPgCluster };

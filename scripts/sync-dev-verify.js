const path = require("node:path");
const assert = require("node:assert/strict");
const { randomUUID, randomBytes, createHash } = require("node:crypto");
require("dotenv").config({ path: path.join(__dirname, "../.env.local"), quiet: true });
const { createManagementApi } = require("../src/helpers/sync/setup/managementApi");

async function verify() {
  const base = process.env.NEXT_PUBLIC_SUPABASE_URL?.replace(/\/$/, "");
  const key = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
  const secret = process.env.SUPABASE_SECRET_KEY;
  const url = new URL(base);
  if (url.protocol !== "https:" || !/^[a-z0-9-]+\.supabase\.co$/.test(url.hostname) || !key || !secret) throw new Error("Missing or invalid project configuration");
  const ref = url.hostname.split(".")[0];
  const api = createManagementApi({ accessToken: process.env.SUPABASE_ACCESS_TOKEN });
  const sql = (query) => api.runQuery(ref, query);
  const users = [], libraries = [];
  const inviteLibrary = randomUUID();
  let discoveryIncomplete = false;
  const check = (name) => console.log(`PASS ${name}`);
  async function request(endpoint, { token = key, apiKey = key, method = "GET", body, headers = {} } = {}) {
    let res;
    try {
      res = await fetch(base + endpoint, { method, headers: { apikey: apiKey, ...(token === key ? {} : { Authorization: `Bearer ${token}` }), ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    } catch { throw new Error(`Network failure: ${endpoint.split("?")[0]}`); }
    let data;
    try { data = await res.json(); } catch { data = null; }
    return { status: res.status, ok: res.ok, data };
  }
  async function required(endpoint, opts) {
    const result = await request(endpoint, opts);
    if (!result.ok) throw new Error(`Request failed: ${endpoint.split("?")[0]} (HTTP ${result.status})`);
    return result.data;
  }
  const args = {
    hello: { p_epoch: 1, p_device: {} },
    set_policy: { p_epoch: 1, p_expected_rev: 0, p_policy: {} },
    push: { p_epoch: 1, p_writer_id: randomUUID(), p_writer_version: 1, p_batch_no: 1, p_request_hash: "0".repeat(64), p_items: [] },
    pull: { p_epoch: 1, p_cursor: 0 }, inventory: { p_epoch: 1 },
    put_blob_chunks: { p_epoch: 1, p_hash: "0".repeat(64), p_size: 0, p_chunk_count: 1, p_chunks: [] },
    get_blob: { p_epoch: 1, p_hash: "0".repeat(64) },
  };
  const rpc = (name, body, token = key) => request(`/rest/v1/rpc/samma_${name}`, { method: "POST", body, token });
  async function createUser() {
    const code = randomBytes(16).toString("hex");
    const hash = createHash("sha256").update(code).digest("hex");
    await sql(`insert into samma.invites(code_hash,library_id) values(decode('${hash}','hex'),'${inviteLibrary}')`);
    const session = await required("/auth/v1/signup", { method:"POST", body:{data:{samma_invite:code}} });
    assert.ok(session.access_token && /^[a-f0-9-]{36}$/.test(session.user?.id));
    users.push(session.user.id);
    return { id:session.user.id, token:session.access_token };
  }
  let verificationError;
  try {
    const rows = await sql(`select
      (select count(*)=10 and bool_and(relrowsecurity and relforcerowsecurity) from pg_class where relnamespace='samma'::regnamespace and relkind='r') as rls,
      (select bool_and(not has_table_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') and not has_any_column_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE,REFERENCES')) from pg_class c cross join pg_roles r where c.relnamespace='samma'::regnamespace and c.relkind='r' and r.rolname in ('anon','authenticated','service_role')) as table_grants,
      (select count(*)=11 and bool_and(pg_get_userbyid(proowner)=case when proname in ('samma_devices','samma_remove_device','samma_create_invite','samma_redeem_invite') then 'samma_admin' else 'samma_api' end and prosecdef and proconfig @> array['search_path=""'] and has_function_privilege('authenticated',p.oid,'execute') and not has_function_privilege('anon',p.oid,'execute') and not has_function_privilege('service_role',p.oid,'execute')) from pg_proc p where pronamespace='public'::regnamespace and proname like 'samma\\_%' escape '\\') as rpc_security,
      (select count(*)=14 and bool_and(prosecdef=(proname not in ('before_user_created','samma_self_test','install_cloud_rpcs','upgrade_cloud_rpcs','install_policy_self_test')) and proconfig @> array['search_path=""'] and pg_get_userbyid(proowner)=case when proname in ('caller','caller_library','dev_enrol','active_library') then 'samma_admin' else current_user end) from pg_proc where pronamespace='samma'::regnamespace) as internal_security,
      (select count(*)=2 and bool_and(not rolcanlogin and not rolbypassrls and not rolsuper) from pg_roles where rolname in ('samma_api','samma_admin')) as roles`);
    for (const [name, value] of Object.entries(rows[0])) { assert.equal(value, true, `SQL ${name}`); check(`SQL ${name}`); }
    // Authoritative exposure checks: what PostgREST serves, what the full API listing
    // shows to the secret key, and whether GraphQL exists at all.
    const postgrestRes = await fetch(`https://api.supabase.com/v1/projects/${ref}/postgrest`, {
      headers: { Authorization: `Bearer ${process.env.SUPABASE_ACCESS_TOKEN}` },
    });
    if (!postgrestRes.ok) throw new Error(`PostgREST config read failed (HTTP ${postgrestRes.status})`);
    const exposed = String((await postgrestRes.json()).db_schema || "").split(",").map((x) => x.trim());
    assert.equal(exposed.includes("samma"), false, "schema samma is exposed by the Data API");
    check("Data API does not expose schema samma");
    const listing = await request("/rest/v1/", { apiKey: secret, token: secret });
    assert.equal(listing.ok, true, `secret-key API listing failed HTTP ${listing.status}`);
    assert.equal(Object.keys(listing.data?.definitions || {}).some((x) => /samma/i.test(x)), false, "samma tables in API listing");
    const rpcPaths = Object.keys(listing.data?.paths || {}).filter((x) => /samma/i.test(x)).sort();
    assert.deepEqual(rpcPaths, ["/rpc/samma_create_invite","/rpc/samma_devices","/rpc/samma_get_blob", "/rpc/samma_hello", "/rpc/samma_inventory", "/rpc/samma_pull", "/rpc/samma_push", "/rpc/samma_put_blob_chunks","/rpc/samma_redeem_invite","/rpc/samma_remove_device","/rpc/samma_set_policy"]);
    check("API listing shows only the installed samma_* RPCs and no samma tables");
    const graphqlInstalled = (await sql("select 1 from pg_extension where extname = 'pg_graphql'")).length > 0;
    if (graphqlInstalled) {
      const gql = await request("/graphql/v1", { apiKey: secret, token: secret, method: "POST", body: { query: "{ __schema { types { name } } }" } });
      const types = gql.data?.data?.__schema?.types;
      assert.ok(Array.isArray(types), "GraphQL introspection with the secret key failed");
      assert.equal(types.some((x) => /samma/i.test(x.name)), false, "samma types in GraphQL");
      check("GraphQL schema has no samma types");
    } else {
      check("GraphQL not installed, so it exposes nothing");
    }
    async function inspectSurface(token, role) {
      const rest = await request("/rest/v1/", { token });
      if (rest.ok) {
        assert.ok(rest.data && typeof rest.data === "object");
        assert.equal(Object.keys(rest.data.definitions || {}).some((x) => /samma/i.test(x)), false);
      } else {
        assert.equal(rest.status, 401, `REST discovery failed HTTP ${rest.status}`);
        // Supabase refuses the OpenAPI listing to publishable keys; the authoritative
        // exposure checks below (exposed schemas, secret-key listing) cover it.
        console.log(`NOTE ${role} REST discovery restricted by Supabase`);
      }
      for (const table of ["instance", "libraries", "devices", "writer_receipts", "items", "changes", "blobs", "blob_chunks", "schema_migrations"]) {
        const privateRest = await request(`/rest/v1/${table}`, { token, headers: { "Accept-Profile": "samma" } });
        assert.equal(privateRest.ok, false, `private table ${table} visible`);
      }
      check(`${role} direct REST private tables refused`);
      const gql = await request("/graphql/v1", { token, method: "POST", body: { query: "{ __schema { types { name } } }" } });
      if (gql.ok && !gql.data?.errors && gql.data?.data?.__schema?.types) {
        assert.equal(gql.data.data.__schema.types.some((x) => /samma/i.test(x.name)), false);
        check(`${role} GraphQL private schema hidden`);
      } else if (graphqlInstalled) {
        discoveryIncomplete = true;
        console.log(`UNVERIFIED ${role} GraphQL introspection unavailable`);
      } else {
        console.log(`NOTE ${role} GraphQL not installed on this project`);
      }
    }
    await inspectSurface(key, "anon");
    for (const [name, body] of Object.entries(args)) {
      const result = await rpc(name, body);
      assert.ok(!result.ok, `anon ${name} permitted`);
    }
    check("anon refused by all sync RPCs");
    await sql(`insert into samma.libraries(library_id) values ('${inviteLibrary}')`);
    libraries.push(inviteLibrary);
    const a = await createUser();
    for (const [name, body] of Object.entries(args)) {
      const result = await rpc(name, body, a.token);
      assert.ok(!result.ok && result.data?.message === "samma:not_a_device", `non-device ${name} not refused correctly (HTTP ${result.status}, code ${/^[A-Z0-9]+$/.test(result.data?.code || "") ? result.data.code : "unknown"})`);
    }
    check("authenticated non-device refused by all sync RPCs");
    const b = await createUser();
    for (const user of [a,b]) {
      user.library = randomUUID(); libraries.push(user.library);
      await sql(`insert into samma.libraries(library_id) values ('${user.library}'); select samma.dev_enrol('${user.library}','${user.id}',null,'live verification');`);
    }
    await inspectSurface(a.token, "device");
    async function call(name, body, token = a.token) {
      const result = await rpc(name, body, token);
      if (!result.ok) throw new Error(`RPC ${name} failed (HTTP ${result.status})`);
      assert.equal(result.data.status, "ok", `RPC ${name} protocol status`);
      return result.data;
    }
    const hello = await call("hello", args.hello);
    assert.equal(hello.library_id, a.library);
    check("device hello");
    const note = randomUUID(), folder = randomUUID(), writer = randomUUID();
    const items = [
      { id: note, entity: "note", op: "create", expected: { lifecycle_rev: 0 }, set: { body: "live test" } },
      { id: folder, entity: "folder", op: "create", expected: { lifecycle_rev: 0 }, set: { name: "live test" } },
    ];
    const digest = (v) => createHash("sha256").update(v).digest("hex");
    const push = { p_epoch: 1, p_writer_id: writer, p_writer_version: 1, p_batch_no: 1, p_request_hash: digest(JSON.stringify(items)), p_items: items };
    const receipt = await call("push", push);
    assert.deepEqual(receipt.results.map((x) => x.outcome), ["applied", "applied"]);
    assert.deepEqual(await call("push", push), receipt);
    const patch = [{ id: note, entity: "note", op: "patch", expected: { lifecycle_rev: receipt.results[0].lifecycle_rev, fields: { body: receipt.results[0].field_revs.body } }, set: { body: "updated" } }];
    const patched = await call("push", { ...push, p_batch_no: 2, p_request_hash: digest(JSON.stringify(patch)), p_items: patch });
    assert.equal(patched.results[0].outcome, "applied");
    check("push create, patch and identical retry receipt");
    const pulled = await call("pull", args.pull);
    assert.equal(pulled.items.find((x) => x.id === note)?.fields.body, "updated");
    assert.ok(pulled.items.some((x) => x.id === folder));
    check("pull note and folder");
    const bytes = Buffer.from("samma live verification"), hash = digest(bytes);
    const put = await call("put_blob_chunks", { p_epoch: 1, p_hash: hash, p_size: bytes.length, p_chunk_count: 1, p_chunks: [{ n: 0, data: bytes.toString("base64") }] });
    assert.equal(put.complete, true);
    const blob = await call("get_blob", { p_epoch: 1, p_hash: hash });
    assert.equal(blob.chunks[0].data, bytes.toString("base64"));
    check("blob put and get");
    const inventory = await call("inventory", args.inventory);
    assert.deepEqual(new Set(inventory.items.map((x) => x.id)), new Set([note,folder]));
    check("inventory");
    assert.deepEqual((await call("pull", args.pull, b.token)).items, []);
    assert.deepEqual((await call("inventory", args.inventory, b.token)).items, []);
    const otherBlob = await rpc("get_blob", { p_epoch: 1, p_hash: hash }, b.token);
    assert.equal(otherBlob.data?.status, "not_found");
    check("second library isolation for items and blob");
  } catch (error) {
    verificationError = error;
  }
  let cleanupFailed = false;
  for (const library of libraries) {
    try { await sql(`begin; delete from samma.invites where library_id='${library}'; delete from samma.blob_chunks where library_id='${library}'; delete from samma.blobs where library_id='${library}'; delete from samma.changes where library_id='${library}'; delete from samma.items where library_id='${library}'; delete from samma.writer_receipts where library_id='${library}'; delete from samma.devices where library_id='${library}'; delete from samma.libraries where library_id='${library}'; commit;`); } catch { cleanupFailed = true; }
  }
  for (const id of users) {
    try { const result = await request(`/auth/v1/admin/users/${id}`, { method: "DELETE", apiKey: secret, token: secret }); if (!result.ok) cleanupFailed = true; } catch { cleanupFailed = true; }
  }
  if (cleanupFailed) throw new Error("Throwaway cleanup failed; manual investigation required");
  check("throwaway cleanup");
  if (verificationError) throw verificationError;
  if (discoveryIncomplete) throw new Error("REST or GraphQL discovery could not be verified");
}
if (require.main === module) verify().catch((error) => { console.error(`FAIL ${error.message}`); process.exitCode = 1; });
module.exports = { verify };

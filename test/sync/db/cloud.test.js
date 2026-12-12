const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID, createHash } = require("node:crypto");
const { startPgCluster } = require("../harness/pgCluster");

test("Cloud enrollment, scoped writes, removal, report and erase", async (t) => {
  const h = await startPgCluster(t);
  if (!h) return;
  const { applyCloudMigrations } = require("../../../scripts/sync-cloud-install");
  await assert.rejects(applyCloudMigrations(h.asOwner), /Refusing own instance/);
  // Exercise Cloud activation with the finalizer ordered before the old row triggers by name.
  await h.asOwner("alter trigger upgrade_storage_rpcs on samma.instance rename to aaa_finalize");
  await h.asOwner("update samma.instance set mode='cloud'");
  await h.asOwner("update samma.instance set mode='cloud'");
  assert.equal((await h.asOwner("select samma.samma_self_test() as ok")).rows[0].ok, true);
  const c = await h.pool.connect();
  try {
    const owner = randomUUID(),
      other = randomUUID(),
      first = randomUUID(),
      second = randomUUID(),
      third = randomUUID();
    async function session(uid, sid, methods = ["otp"]) {
      await c.query("set role authenticated");
      await c.query("select set_config('request.jwt.claims',$1,false)", [
        JSON.stringify({ sub: uid, session_id: sid, amr: methods.map((method) => ({ method })) }),
      ]);
    }
    const call = async (sql, values) =>
      (await c.query("select " + sql + " as result", values)).rows[0].result;
    const enroll = () => call("public.samma_cloud_enroll('{}')");
    await h.asOwner(
      "insert into auth.users(id,email,email_confirmed_at,is_anonymous) values($1,'a@example.test',now(),false),($2,'b@example.test',now(),false)",
      [owner, other]
    );
    for (const [uid, sid] of [
      [owner, first],
      [owner, second],
      [other, third],
    ])
      await h.asOwner("insert into auth.sessions values($1,$2)", [sid, uid]);
    await c.query("set role supabase_auth_admin");
    const hook = (user) => call("samma.before_user_created($1)", [{ user }]);
    const email = {
      email: "a@example.test",
      is_anonymous: false,
      app_metadata: { provider: "email" },
    };
    assert.deepEqual(await hook(email), {});
    assert.ok((await hook({ ...email, app_metadata: { provider: "github" } })).error);
    assert.ok((await hook({ is_anonymous: true })).error);
    await session(owner, first);
    await session(owner, first, ["password", "otp"]);
    await assert.rejects(enroll(), /email_required/);
    await session(owner, first);
    const a = await enroll();
    assert.deepEqual(await enroll(), a);
    const invite = await call("public.samma_create_invite()");
    await h.asOwner("update samma.instance set enrollment_open=false");
    await c.query("set role supabase_auth_admin");
    assert.match((await hook(email)).error.message, /enrollment_closed/);
    assert.deepEqual(
      await hook({ is_anonymous: true, user_metadata: { samma_invite: invite } }),
      {}
    );
    await session(other, third);
    await assert.rejects(enroll(), /enrollment_closed/);
    await h.asOwner("update auth.users set is_anonymous=true where id=$1", [other]);
    await assert.rejects(enroll(), /email_required/);
    await h.asOwner(
      "update auth.users set is_anonymous=false,email_confirmed_at=null where id=$1",
      [other]
    );
    await assert.rejects(enroll(), /email_required/);
    await session(owner, second);
    const b = await enroll();
    assert.equal(a.library_id, b.library_id);
    assert.notEqual(a.device_id, b.device_id);
    await call("public.samma_remove_device($1)", [a.device_id]);
    assert.equal((await h.asOwner("select from auth.users where id=$1", [owner])).rowCount, 1);
    assert.equal((await h.asOwner("select from auth.sessions where id=$1", [first])).rowCount, 0);
    await session(owner, first);
    await assert.rejects(enroll(), /email_required/);
    await session(owner, second);
    const payload = "a private test value";
    const hash = createHash("sha256").update(payload).digest("hex");
    const put = () =>
      call("public.samma_put_blob_chunks(1,$1,$2,1,$3)", [
        hash,
        payload.length,
        JSON.stringify([{ n: 0, data: Buffer.from(payload).toString("base64") }]),
      ]);
    const push = () =>
      call("public.samma_push(1,$1,1,1,$2,$3)", [
        randomUUID(),
        hash,
        JSON.stringify([
          {
            id: randomUUID(),
            entity: "note",
            op: "create",
            expected: { lifecycle_rev: 0 },
            set: { body: payload },
          },
        ]),
      ]);
    const pairedUser = randomUUID(),
      pairedSession = randomUUID();
    await h.asOwner("insert into auth.users(id) values($1)", [pairedUser]);
    await h.asOwner("insert into auth.sessions values($1,$2)", [pairedSession, pairedUser]);
    await c.query("select set_config('request.jwt.claims',$1,false)", [
      JSON.stringify({ sub: pairedUser, session_id: pairedSession, is_anonymous: true }),
    ]);
    const paired = await call("public.samma_redeem_invite($1,'Mac')", [invite]);
    await session(owner, second);
    await call("public.samma_remove_device($1)", [paired.device_id]);
    assert.equal((await h.asOwner("select from auth.users where id=$1", [pairedUser])).rowCount, 0);
    await h.asOwner("update samma.instance set library_byte_limit=1");
    assert.equal((await put()).status, "library_full");
    assert.equal((await push()).status, "library_full");
    assert.equal((await h.asOwner("select from realtime.messages")).rowCount, 0);
    assert.equal(
      (await h.asOwner("select from samma.items union all select from samma.blobs")).rowCount,
      0
    );
    await h.asOwner(
      "update samma.instance set library_byte_limit=1000000,library_writes_per_minute=1"
    );
    await h.asOwner("update samma.libraries set write_minute=null");
    assert.equal((await put()).complete, true);
    assert.equal((await push()).status, "rate_limited");
    assert.equal((await put()).status, "rate_limited");
    const setPolicy = () => call("public.samma_set_policy(1,0,'{}')");
    assert.deepEqual(await setPolicy(), { status: "rate_limited" });
    await h.asOwner("update samma.libraries set write_minute=null");
    assert.deepEqual(await setPolicy(), { status: "ok", policy: {}, policy_rev: 1 });
    assert.equal((await push()).status, "rate_limited");
    assert.equal((await h.asOwner("select from realtime.messages")).rowCount, 1);
    await h.asOwner(
      "update samma.instance set library_byte_limit=2048,library_writes_per_minute=120"
    );
    let item = randomUUID();
    const writeItem = async (op, expected, set) =>
      call("public.samma_push(1,$1,1,1,$2,$3)", [
        randomUUID(),
        hash,
        JSON.stringify([{ id: item, entity: "note", op, expected, set }]),
      ]);
    const created = await writeItem("create", { lifecycle_rev: 0 }, { body: "a" });
    let revision = created.results[0].seq;
    for (let i = 0; i < 20; i++) {
      const edited = await writeItem(
        "patch",
        { lifecycle_rev: 1, fields: { body: revision } },
        { body: String(i) }
      );
      assert.equal(edited.results[0].outcome, "applied");
      revision = edited.results[0].seq;
    }
    await h.asOwner(
      "update samma.instance set library_byte_limit=(select used_bytes from samma.libraries where library_id=$1)",
      [a.library_id]
    );
    assert.equal((await push()).status, "library_full");
    assert.equal((await writeItem("delete", { seq: revision }, {})).results[0].outcome, "applied");
    item = randomUUID();
    // A similar-sized create now fits even though history grew during the delete.
    assert.equal((await writeItem("create", { lifecycle_rev: 0 }, {})).status, "ok");
    for (const role of ["authenticated", "anon"]) {
      await c.query("set role " + role);
      await assert.rejects(call("public.samma_cloud_load()"), { code: "42501" });
    }
    await c.query("set role service_role");
    const report = await call("public.samma_cloud_load()");
    assert.ok(Object.values(report).every((v) => ["number", "boolean"].includes(typeof v)));
    assert.equal(report.libraries, 1);
    assert.equal(report.blobs, 1);
    await session(owner, second);
    await session(owner, second, ["password"]);
    await assert.rejects(call("public.samma_erase_library(true)"), /email_required/);
    await assert.rejects(call("public.samma_devices()"), /not_a_device/);
    await session(owner, second);
    await h.asOwner("update samma.instance set library_byte_limit=1000000");
    const conversation = randomUUID();
    const chat = await call("public.samma_push(1,$1,1,1,$2,$3)", [
      randomUUID(),
      hash,
      JSON.stringify([
        { id: conversation, entity: "conversation", op: "create", expected: { lifecycle_rev: 0 } },
        {
          id: randomUUID(),
          entity: "message",
          op: "create",
          expected: { lifecycle_rev: 0 },
          set: { conversation_id: conversation, content: "Hello" },
        },
      ]),
    ]);
    assert.deepEqual(
      chat.results.map((item) => item.outcome),
      ["applied", "applied"]
    );
    assert.equal((await call(`public.samma_set_policy(1,1,'{"dictation":false}')`)).policy_rev, 2);
    const otherLibrary = await h.createLibrary();
    await h.asOwner(
      "create table samma.future_payloads(library_id uuid references samma.libraries)"
    );
    await h.asOwner("insert into samma.future_payloads values ($1),($2)", [
      a.library_id,
      otherLibrary,
    ]);
    const key = a.library_id + "/" + hash;
    await call("public.samma_attachment_reserve(1,$1,7,'image/png')", [hash]);
    await c.query(
      "insert into storage.objects(bucket_id,name,owner,metadata) values('samma-attachments',$1,$2,$3)",
      [key, owner, { size: 7 }]
    );
    assert.equal((await call("public.samma_attachment_stored(1,$1)", [hash])).state, "stored");
    const erased = await call("public.samma_erase_library(true)");
    assert.equal(erased.library_id, a.library_id);
    for (const table of [
      "items",
      "changes",
      "writer_receipts",
      "invites",
      "blobs",
      "blob_chunks",
      "attachments",
    ]) {
      assert.equal(
        (await h.asOwner(`select from samma.${table} where library_id=$1`, [a.library_id]))
          .rowCount,
        0,
        table
      );
    }
    assert.deepEqual((await h.asOwner("select * from samma.future_payloads")).rows, [
      { library_id: otherLibrary },
    ]);
    assert.equal((await c.query("select from storage.objects")).rowCount, 0);
    assert.equal((await h.asOwner("select from storage.objects where name=$1", [key])).rowCount, 1);
    await assert.rejects(call("public.samma_attachment_inventory(1)"), /not_a_device/);
    assert.equal(erased.epoch, 2);
    assert.deepEqual(await call("public.samma_erase_library(true)"), erased);
    await assert.rejects(push(), /not_a_device/);
    await assert.rejects(enroll(), /library_erased/);
    assert.deepEqual(
      (
        await h.asOwner(
          "select used_bytes::int,policy,policy_rev::int from samma.libraries where library_id=$1",
          [a.library_id]
        )
      ).rows,
      [{ used_bytes: 0, policy: {}, policy_rev: 0 }]
    );
    const fresh = randomUUID();
    await h.asOwner("insert into auth.sessions values($1,$2)", [fresh, owner]);
    await session(owner, fresh);
    assert.notEqual((await enroll()).library_id, a.library_id);
    await session(owner, second);
    await assert.rejects(enroll(), /library_erased/);
    await assert.rejects(call("public.samma_erase_library(true)"), /not_owner/);
  } finally {
    c.release(true);
  }
});

test("fresh Cloud installation and retry share one migration ledger", async (t) => {
  const h = await startPgCluster(t, { migrate: false });
  if (!h) return;
  const { applyCloudMigrations } = require("../../../scripts/sync-cloud-install");
  const { loadMigrations } = require("../../../src/helpers/sync/setup/migrationRunner");
  const migrations = loadMigrations(h.migrationsDir);
  await applyCloudMigrations(h.asOwner);
  await applyCloudMigrations(h.asOwner);
  assert.equal((await h.asOwner("select samma.samma_self_test() as ok")).rows[0].ok, true);
  assert.deepEqual((await h.asOwner("select mode,schema_version from samma.instance")).rows, [
    { mode: "cloud", schema_version: migrations.at(-1).version },
  ]);
  assert.equal(
    (await h.asOwner("select version from samma.schema_migrations")).rowCount,
    migrations.length
  );
  assert.equal((await h.asOwner("select samma.samma_self_test() as ok")).rows[0].ok, true);
});

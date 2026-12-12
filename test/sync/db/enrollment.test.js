const test = require("node:test");
const assert = require("node:assert/strict");
const { randomBytes, randomUUID, createHash } = require("node:crypto");
const { startPgCluster } = require("../harness/pgCluster");
test("hook and redemption reject expired and spent invites and a different session cannot replay redemption", async (t) => {
  const h = await startPgCluster(t);
  if (!h) return;
  const lib = await h.createLibrary(),
    user = randomUUID(),
    session = randomUUID();
  const code = randomBytes(16).toString("hex");
  const hash = createHash("sha256").update(code).digest("hex");
  await h.asOwner("insert into auth.users(id,raw_user_meta_data) values($1,$2)", [
    user,
    { samma_invite: code },
  ]);
  await h.asOwner(
    "insert into samma.invites(code_hash,library_id,expires_at) values(decode($1,'hex'),$2,now()-interval '1 second')",
    [hash, lib]
  );
  const client = await h.pool.connect();
  try {
    await client.query("set role supabase_auth_admin");
    async function hook() {
      return (
        await client.query("select samma.before_user_created($1) as response", [
          { user: { user_metadata: { samma_invite: code } } },
        ])
      ).rows[0].response;
    }
    assert.equal((await hook()).error.http_code, 403);
    await h.asOwner(
      "update samma.invites set expires_at=now()+interval '10 minutes' where code_hash=decode($1,'hex')",
      [hash]
    );
    assert.deepEqual(await hook(), {});
    async function asSession(sid) {
      await client.query("set role authenticated");
      await client.query("select set_config('request.jwt.claims',$1,false)", [
        JSON.stringify({ sub: user, session_id: sid, is_anonymous: true }),
      ]);
    }
    const redeem = async () =>
      (await client.query("select public.samma_redeem_invite($1,'test') as result", [code])).rows[0]
        .result;
    await asSession(session);
    const first = await redeem();
    assert.equal(first.library_id, lib);
    assert.deepEqual(await redeem(), first);
    const deviceList = await client.query("select public.samma_devices() as devices");
    assert.ok(Object.hasOwn(deviceList.rows[0].devices[0], "app_version"));
    assert.deepEqual(
      (await h.asOwner("select raw_user_meta_data from auth.users where id=$1", [user])).rows[0]
        .raw_user_meta_data,
      {}
    );
    for (let i = 0; i < 5; i++) await client.query("select public.samma_create_invite()");
    await assert.rejects(client.query("select public.samma_create_invite()"), /invite_limit/);
    await asSession(randomUUID());
    await assert.rejects(redeem(), /invalid_invite/);
    await client.query("set role supabase_auth_admin");
    assert.equal((await hook()).error.http_code, 403);
  } finally {
    await client.query("reset role");
    client.release();
  }
});

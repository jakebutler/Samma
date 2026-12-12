const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { startPgCluster } = require("../harness/pgCluster");

test("broker SQL enforces service-only access, expiration, atomic consumption and both limits", async (t) => {
  const h = await startPgCluster(t, { migrate: false });
  if (!h) return;
  const sql = fs.readFileSync(
    path.join(__dirname, "../../../resources/sync/corvo/functions/supabase-oauth/storage.sql"),
    "utf8"
  );
  await h.pool.query(sql);
  await h.pool.query(sql);
  const call = async (action, value) =>
    (await h.pool.query("select public.corvo_oauth_store($1,$2) as ok", [action, value])).rows[0]
      .ok;
  for (const role of ["anon", "authenticated", "service_role"]) {
    const {
      rows: [r],
    } = await h.pool.query(
      "select has_function_privilege($1,'public.corvo_oauth_store(text,text)','execute') as allowed, has_schema_privilege($1,'corvo_oauth','usage') as direct",
      [role]
    );
    assert.equal(r.allowed, role === "service_role");
    assert.equal(r.direct, false);
  }
  await call("start", "one");
  assert.deepEqual((await Promise.all([call("consume", "one"), call("consume", "one")])).sort(), [
    false,
    true,
  ]);
  await call("start", "old");
  await h.pool.query("update corvo_oauth.pending_states set expires_at=now()");
  assert.equal(await call("consume", "old"), false);
  // One transaction keeps the clock stable even if the wall clock crosses a minute.
  const c = await h.pool.connect();
  try {
    await c.query("begin");
    for (const [key, limit] of [
      ["ip:test", 30],
      [null, 300],
    ]) {
      await c.query("truncate corvo_oauth.rate_limits");
      for (let i = 0; i <= limit; i++) {
        const {
          rows: [row],
        } = await c.query("select public.corvo_oauth_store('limit',$1) as ok", [key]);
        assert.equal(row.ok, i < limit);
      }
    }
    assert.equal(
      (await c.query("select count(*) as n from corvo_oauth.pending_states")).rows[0].n,
      "0"
    );
  } finally {
    await c.query("rollback");
    c.release();
  }
});

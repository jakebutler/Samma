const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { startPgCluster } = require("../harness/pgCluster");
const { hashJson } = require("../../../src/helpers/sync/canonicalJson");

function batch() {
  const items = Array.from({ length: 2 }, () => ({
    id: randomUUID(),
    entity: "note",
    op: "create",
    expected: { lifecycle_rev: 0 },
    set: { body: "local test" },
    origin: { device_id: randomUUID() },
  }));
  return {
    epoch: 1,
    writerId: randomUUID(),
    writerVersion: 1,
    batchNo: 1,
    requestHash: hashJson(items),
    items,
  };
}

test("library policy and private broadcasts", async (t) => {
  const h = await startPgCluster(t);
  if (!h) return;
  const library = await h.createLibrary();
  const { transport: a, deviceId } = await h.enrol(library);
  const { transport: b } = await h.enrol(library);
  const messages = async () =>
    (
      await h.asOwner(
        "select topic,event,private,payload from realtime.messages order by inserted_at"
      )
    ).rows;
  const changed = (payload) => ({
    topic: "samma:lib:" + library,
    event: "changed",
    private: true,
    payload: { ...payload, device_id: deviceId },
  });
  const policy = { dictation: false, snippet: true };
  const request = { epoch: 1, expectedRev: 0, policy };

  await t.test(
    "epoch and state precede policy validation, which precedes revision checks",
    async () => {
      const hello = await a.hello(0, {});
      assert.equal(hello.schema_version, 10);
      assert.deepEqual(hello.policy, {});
      assert.equal(hello.policy_rev, 0);
      assert.equal((await h.asOwner("select samma.samma_self_test() as ok")).rows[0].ok, true);
      for (const state of ["frozen", "moved"]) {
        const moved_to = state === "moved" ? { instance_id: randomUUID() } : null;
        await h.asOwner("update samma.libraries set state=$1,moved_to=$2 where library_id=$3", [
          state,
          moved_to,
          library,
        ]);
        assert.deepEqual(await a.setPolicy({ ...request, epoch: 0, policy: null }), {
          status: "stale_epoch",
          epoch: 1,
        });
        assert.deepEqual(await a.setPolicy({ ...request, policy: null }), {
          status: "moved_or_frozen",
          state,
          moved_to,
        });
      }
      await h.asOwner("update samma.libraries set state='active',moved_to=null");
      for (const invalid of [
        null,
        [],
        "x",
        1,
        false,
        { a: null },
        { a: "false" },
        { a: {} },
        { a: 0 },
        { ["é".repeat(2044)]: true },
      ]) {
        assert.deepEqual(await a.setPolicy({ ...request, expectedRev: 9, policy: invalid }), {
          status: "invalid_request",
          code: "invalid_policy",
        });
      }
      assert.deepEqual(await messages(), []);
    }
  );

  await t.test("one nudge per new changing batch and successful policy replacement", async () => {
    const push = batch();
    const outcome = await a.push(push);
    assert.equal(outcome.last_seq, 2);
    assert.deepEqual(await a.push(push), outcome);
    const noop = await a.push({ ...push, batchNo: 2 });
    assert.ok(noop.results.every((item) => item.outcome === "equivalent"));
    assert.deepEqual(await messages(), [changed({ seq: 2 })]);
    assert.deepEqual(await a.setPolicy(request), { status: "ok", policy, policy_rev: 1 });
    for (const expectedRev of [0, null]) {
      assert.deepEqual(await b.setPolicy({ epoch: 1, expectedRev, policy: {} }), {
        status: "conflict",
        policy,
        policy_rev: 1,
      });
    }
    assert.deepEqual(await messages(), [changed({ seq: 2 }), changed({ policy_rev: 1 })]);
    const hello = await b.hello(1, {});
    assert.deepEqual(hello.policy, policy);
    assert.equal(hello.policy_rev, 1);
    assert.equal(hello.last_seq, 2);
  });

  await t.test("only one concurrent writer can replace a revision", async () => {
    const results = await Promise.all(
      [a, b].map((transport, i) =>
        transport.setPolicy({ epoch: 1, expectedRev: 1, policy: { dictation: Boolean(i) } })
      )
    );
    const ok = results.find((r) => r.status === "ok");
    assert.equal(ok.policy_rev, 2);
    assert.deepEqual(Object.keys(ok.policy), ["dictation"]);
    assert.deepEqual(
      results.find((r) => r.status === "conflict"),
      { ...ok, status: "conflict" }
    );
    assert.equal((await messages()).length, 3);
  });

  await t.test("failed sends cannot undo a push, receipt or policy write", async () => {
    await h.asOwner(`create or replace function realtime.send(payload jsonb,event text,topic text,private boolean)
      returns void language plpgsql as $$ begin raise exception 'offline'; end $$`);
    const push = batch();
    const outcome = await a.push(push);
    assert.equal(outcome.last_seq, 4);
    assert.deepEqual(await a.push(push), outcome);
    assert.deepEqual(await a.setPolicy({ epoch: 1, expectedRev: 2, policy: {} }), {
      status: "ok",
      policy: {},
      policy_rev: 3,
    });
    const hello = await b.hello(1, {});
    assert.equal(hello.last_seq, 4);
    assert.equal(hello.policy_rev, 3);
    assert.equal((await messages()).length, 3);
  });
});

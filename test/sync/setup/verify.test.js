const test = require("node:test");
const assert = require("node:assert/strict");
const { authLock, verifyBackend } = require("../../../src/helpers/sync/setup/verify");
const fixed = authLock({ external_github_enabled: true });
function fixture(change = () => null) {
  const checked = [];
  const config = {
    api: {
      getAuthConfig: () => fixed,
      runQuery: (_ref, q) => {
        if (q.includes("storage.buckets")) {
          checked.push("storage");
          return [
            {
              bucket_ok: true,
              rls: true,
              roles_ok: true,
              policies: {
                samma_attachment_read: [
                  "SELECT",
                  "((bucket_id = 'samma-attachments'::text) AND samma.attachment_access(name, 'select'::text))",
                  null,
                ],
                samma_attachment_insert: [
                  "INSERT",
                  null,
                  "((bucket_id = 'samma-attachments'::text) AND samma.attachment_access(name, ('insert'::text || COALESCE((':'::text || (metadata ->> 'size'::text)), ''::text))))",
                ],
                samma_attachment_delete: [
                  "DELETE",
                  "((bucket_id = 'samma-attachments'::text) AND samma.attachment_access(name, 'delete'::text))",
                  null,
                ],
              },
            },
          ];
        }
        assert.ok(q.includes("samma_self_test"));
        checked.push("self_test");
        return [{ ok: true }];
      },
    },
    ref: "fixture",
    url: "https://fixture.supabase.co",
    publishableKey: "fixture",
    fetch: async (url) => {
      const path = new URL(url).pathname;
      checked.push(path);
      const override = change(path);
      if (override) return override;
      if (path === "/rest/v1/") return Response.json({ paths: { "/rpc/samma_hello": {} } });
      if (path === "/rest/v1/instance") return Response.json({ code: "PGRST106" }, { status: 406 });
      if (path === "/graphql/v1")
        return Response.json({ data: { __schema: { types: [{ name: "Query" }] } } });
      if (path === "/auth/v1/signup")
        return Response.json({ msg: "samma:invite_required" }, { status: 403 });
      return Response.json({ code: "42501" }, { status: 401 });
    },
  };
  return { config, checked };
}
test("outside probes precede SQL self-test and exercise every public RPC", async () => {
  const { config, checked } = fixture();
  await verifyBackend(config);
  assert.equal(checked.at(-1), "self_test");
  assert.ok(checked.includes("/rest/v1/rpc/samma_set_policy"));
  assert.ok(checked.includes("/rest/v1/rpc/samma_attachment_reserve"));
  assert.ok(checked.includes("storage"));
  assert.equal(checked.filter((p) => p.includes("/rpc/")).length, 34);
});
for (const [label, path, reply] of [
  ["exposed samma schema", "/rest/v1/instance", () => Response.json([])],
  ["visible attachments", "/rest/v1/", () => Response.json({ paths: { "/attachments": {} } })],
  ["visible table", "/rest/v1/", () => Response.json({ paths: { "/devices": {} } })],
  [
    "GraphQL collection",
    "/graphql/v1",
    () => Response.json({ data: { __schema: { types: [{ name: "DevicesConnection" }] } } }),
  ],
  ["visible move table", "/rest/v1/", () => Response.json({ paths: { "/moves": {} } })],
  ["public move import", "/rest/v1/rpc/samma_move_import", () => Response.json({ status: "ok" })],
  ["rate-limited signup", "/auth/v1/signup", () => Response.json({}, { status: 429 })],
  ["RPC that replied successfully", "/rest/v1/rpc/samma_devices", () => Response.json([])],
])
  test("fails closed on " + label, async () => {
    const { config, checked } = fixture((p) => (p === path ? reply() : null));
    await assert.rejects(verifyBackend(config), { code: "verification_failed" });
    assert.ok(!checked.includes("self_test"));
  });

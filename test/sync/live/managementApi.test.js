const test = require("node:test");
const assert = require("node:assert/strict");
const { createManagementApi } = require("../../../src/helpers/sync/setup/managementApi");

test("management query retries rate limits and sends the SQL body", async () => {
  const calls = [];
  const api = createManagementApi({ accessToken: "private-token", fetch: async (url, options) => {
    calls.push({ url, options });
    if (calls.length === 1) return new Response("", { status: 429, headers: { "retry-after": "0" } });
    return Response.json([{ value: 1 }]);
  } });
  assert.deepEqual(await api.runQuery("ref", "select 1"), [{ value: 1 }]);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, "https://api.supabase.com/v1/projects/ref/database/query");
  assert.deepEqual(JSON.parse(calls[1].options.body), { query: "select 1" });
});

test("management errors never expose response or transport secrets, and key listing filters secret keys", async () => {
  const errorApi = createManagementApi({ accessToken: "private-token", fetch: async () => new Response("private-token", { status: 403 }) });
  await assert.rejects(errorApi.getProject("ref"), (error) => error.status === 403 && !error.message.includes("private-token"));
  const networkApi = createManagementApi({ accessToken: "private-token", fetch: async () => { throw Error("private-token"); } });
  await assert.rejects(networkApi.getProject("ref"), (error) => error.status === 0 && !error.message.includes("private-token"));
  const keysApi = createManagementApi({ accessToken: "private-token", fetch: async (url) => {
    assert.equal(new URL(url).search, "?reveal=false");
    return Response.json([
    { type: "secret", name: "default", api_key: "private" },
    { type: "publishable", name: "default", api_key: "public" },
  ]); } });
  assert.deepEqual(await keysApi.getApiKeys("ref"), [{ type: "publishable", name: "default", api_key: "public" }]);
});

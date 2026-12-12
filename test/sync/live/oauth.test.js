const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
test(
  "dev function consumes state even on a rejected exchange",
  { skip: process.env.SAMMA_LIVE_OAUTH !== "1" },
  async () => {
    const env = require("dotenv").parse(require("node:fs").readFileSync(".env.local"));
    const post = (action, body) =>
      fetch(new URL("/functions/v1/supabase-oauth/" + action, env.NEXT_PUBLIC_SUPABASE_URL), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    const start = await post("start", {});
    assert.equal(start.status, 200);
    const { state } = await start.json();
    assert.match(state, /^[a-f0-9]{64}$/);
    for (const [value, error] of [
      [state, "request_failed"],
      [state, "invalid_state"],
      [crypto.randomBytes(32).toString("hex"), "invalid_state"],
    ]) {
      const res = await post("exchange", {
        state: value,
        code: crypto.randomUUID(),
        code_verifier: crypto.randomBytes(32).toString("base64url"),
      });
      assert.equal(res.status, 400);
      assert.deepEqual(await res.json(), { error });
    }
  }
);

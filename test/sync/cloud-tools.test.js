const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { install, buildPlan, authConfig } = require("../../scripts/sync-cloud-install");
const env = {
  SAMMA_CLOUD_PROJECT_REF: "c".repeat(20),
  NEXT_PUBLIC_SUPABASE_URL: "https://" + "d".repeat(20) + ".supabase.co",
  RESEND_API_KEY: "test-only-key",
  SAMMA_CLOUD_EMAIL_FROM: "sender@example.test",
};
test("installer dry-run is local and redacted and refuses dev and unknown targets", async () => {
  const plan = await install(env, true);
  for (const value of Object.values(env)) assert.ok(!JSON.stringify(plan).includes(value));
  assert.throws(() => buildPlan({ ...env, SAMMA_CLOUD_PROJECT_REF: "d".repeat(20) }), /Unsafe/);
  assert.throws(() => buildPlan({ ...env, NEXT_PUBLIC_SUPABASE_URL: "" }), /Unsafe/);
  const cfg = authConfig({ external_github_enabled: true }, env);
  assert.equal(cfg.external_github_enabled, false);
  assert.equal(cfg.mailer_otp_length, 6);
  assert.equal(cfg.mailer_templates_confirmation_content, "{{ .Token }}");
  assert.equal(cfg.smtp_pass, env.RESEND_API_KEY);
});

function request(body, credential = "test-token") {
  return new Request("https://example.test", {
    method: "POST",
    headers: { authorization: "Bearer " + credential },
    body: JSON.stringify(body),
  });
}
test("delete uses caller JWT to erase before optional service-role deletion, and handles retry", async () => {
  const { createHandler } =
    await import("../../resources/sync/cloud/functions/samma-cloud-delete/handler.mjs");
  const calls = [],
    uid = randomUUID();
  let eraseStatus = 403,
    accountStatus = 502;
  const handler = createHandler({
    env: (k) => (k === "SUPABASE_URL" ? "https://example.test" : k),
    fetch: async (url, opts) => {
      calls.push({ url, opts });
      return opts.method === "DELETE"
        ? new Response(null, { status: accountStatus })
        : Response.json({ status: "erased", owner_id: uid }, { status: eraseStatus });
    },
  });
  assert.equal((await handler(request({}))).status, 400);
  assert.equal((await handler(request({ confirm: true, delete_account: true }))).status, 403);
  assert.equal(calls.length, 1);
  eraseStatus = 200;
  assert.equal((await handler(request({ confirm: true }))).status, 200);
  assert.equal((await handler(request({ confirm: true, delete_account: true }))).status, 502);
  accountStatus = 200;
  assert.equal(
    (await handler(request({ confirm: true, delete_account: true, user_id: randomUUID() }))).status,
    200
  );
  assert.equal(calls.at(-2).opts.headers.authorization, "Bearer test-token");
  assert.ok(calls.at(-1).url.endsWith("/" + uid));
  assert.equal(calls.at(-1).opts.headers.authorization, "Bearer SUPABASE_SERVICE_ROLE_KEY");
});
test("load requires scheduler secret and emails only on measured threshold with configured mail", async () => {
  const { createHandler } =
    await import("../../resources/sync/cloud/functions/samma-cloud-load/handler.mjs");
  const calls = [];
  let threshold = false,
    configured = false;
  const handler = createHandler({
    env: (k) =>
      k === "SAMMA_LOAD_TOKEN"
        ? "test-token"
        : k === "RESEND_API_KEY" && !configured
          ? undefined
          : k,
    fetch: async (url, opts) => {
      calls.push({ url, opts });
      return Response.json({ database_threshold: threshold });
    },
  });
  assert.equal((await handler(request({}, "wrong"))).status, 403);
  assert.equal(calls.length, 0);
  await handler(request({}));
  threshold = true;
  await handler(request({}));
  assert.equal(calls.length, 2);
  configured = true;
  await handler(request({}));
  assert.equal(calls.at(-1).url, "https://api.resend.com/emails");
});

test("release workflows include the runtime OAuth configuration", () => {
  const { readFileSync } = require("node:fs");
  const { resolve } = require("node:path");
  for (const workflow of ["build-and-notarize", "release"]) {
    const yaml = readFileSync(resolve(__dirname, "../../.github/workflows", workflow + ".yml"), "utf8");
    for (const name of ["SUPABASE_OAUTH_CLIENT_ID", "SUPABASE_OAUTH_FUNCTION_URL"]) {
      assert.ok(yaml.includes(name + ": ${{ secrets." + name + " }}"));
      assert.ok(yaml.includes('echo "' + name + "=$" + name + '" >> .env'));
    }
  }
});

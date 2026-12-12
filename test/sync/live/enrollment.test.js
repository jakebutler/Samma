const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { randomBytes, randomUUID, createHash } = require("node:crypto");
const {
  createHttpTransport,
  projectOrigin,
} = require("../../../src/helpers/sync/transport/httpTransport");
const { createManagementApi } = require("../../../src/helpers/sync/setup/managementApi");
const {
  loadMigrations,
  applyMigrations,
} = require("../../../src/helpers/sync/setup/migrationRunner");
const root = path.resolve(__dirname, "../../..");
const envFile = path.join(root, ".env.local");

test(
  "development project gates anonymous signup, enrols, pairs and removes",
  {
    skip: process.env.SAMMA_SYNC_ENROLL_LIVE !== "1" || !fs.existsSync(envFile),
    timeout: 120000,
  },
  async () => {
    const env = require("dotenv").parse(fs.readFileSync(envFile));
    const url = projectOrigin(env.NEXT_PUBLIC_SUPABASE_URL.replace(/\/$/, ""));
    const ref = new URL(url).hostname.split(".")[0];
    const key = env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
    const api = createManagementApi({ accessToken: env.SUPABASE_ACCESS_TOKEN });
    const query = (sql) => api.runQuery(ref, sql);
    await applyMigrations({
      query,
      migrations: loadMigrations(path.join(root, "resources/sync/migrations")),
      appliedBy: "dev-enrollment",
    });
    const config = {
      external_anonymous_users_enabled: true,
      hook_before_user_created_enabled: true,
      hook_before_user_created_uri: "pg-functions://postgres/samma/before_user_created",
    };
    const previous = await api.getAuthConfig(ref);
    if (Object.entries(config).some(([k, v]) => previous[k] !== v))
      await api.updateAuthConfig(ref, config);
    const actual = await api.getAuthConfig(ref);
    for (const [name, value] of Object.entries(config)) assert.ok(actual[name] === value, name);
    async function checkHook() {
      const denied = await fetch(url + "/auth/v1/signup", {
        method: "POST",
        redirect: "error",
        headers: { apikey: key, "Content-Type": "application/json" },
        body: "{}",
      });
      const rejection = await denied.json();
      return denied.status === 403 && JSON.stringify(rejection).includes("samma:invite_required");
    }
    let gated = false;
    for (let attempt = 0; attempt < 5 && !gated; attempt++) {
      if (attempt) await new Promise((resolve) => setTimeout(resolve, 1500));
      gated = await checkHook();
    }
    assert.ok(gated, "expected invite hook rejection");
    await require("../../../src/helpers/sync/setup/verify").verifySurface({
      api,
      ref,
      url,
      publishableKey: key,
    });
    const library = randomUUID();
    const code = randomBytes(16).toString("hex");
    const digest = createHash("sha256").update(code).digest("hex");
    await query(`begin; insert into samma.libraries(library_id) values ('${library}');
    insert into samma.invites(code_hash,library_id) values(decode('${digest}','hex'),'${library}'); commit;`);
    const users = [];
    function client() {
      let saved;
      return createHttpTransport({
        url,
        publishableKey: key,
        sessions: {
          get: () => saved,
          set: (v) => {
            saved = v;
          },
        },
        fetch: async (endpoint, options) => {
          const response = await fetch(endpoint, options);
          if (endpoint.endsWith("/signup") && response.ok) {
            const result = await response.clone().json();
            if (/^[a-f0-9-]{36}$/.test(result.user?.id)) users.push(result.user.id);
          }
          return response;
        },
      });
    }
    try {
      const a = client(),
        b = client();
      await a.signup(code);
      const first = await a.redeem(code, "first test Mac");
      assert.ok(first.library_id === library);
      assert.ok(
        (
          await query(
            `select not(raw_user_meta_data ? 'samma_invite') as cleared from auth.users where id='${users[0]}'`
          )
        )[0]?.cleared
      );
      const pairCode = await a.createInvite();
      await b.signup(pairCode);
      const second = await b.redeem(pairCode, "second test Mac");
      assert.ok(second.library_id === library);
      assert.equal((await a.listDevices()).length, 2);
      await a.removeDevice(second.device_id);
      await assert.rejects(b.hello(1, {}), { code: "refused_device" });
    } finally {
      await query(`begin; delete from samma.invites where library_id='${library}';
      delete from samma.devices where library_id='${library}';
      delete from samma.libraries where library_id='${library}'; commit;`);
      for (const id of users) await query(`delete from auth.users where id='${id}'`);
    }
  }
);

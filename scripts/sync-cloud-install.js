const fs = require("node:fs");
const path = require("node:path");
const { applyMigrations, loadMigrations } = require("../src/helpers/sync/setup/migrationRunner");
const { createManagementApi } = require("../src/helpers/sync/setup/managementApi");
const root = path.join(__dirname, "../resources/sync");
const functionsDir = path.join(root, "cloud/functions");
const functions = ["samma-cloud-delete", "samma-cloud-load"];

function buildPlan(env) {
  const dev = /^https:\/\/([a-z0-9-]+)\.supabase\.co\/?$/.exec(env.NEXT_PUBLIC_SUPABASE_URL || "");
  const ref = env.SAMMA_CLOUD_PROJECT_REF;
  if (!dev || !/^[a-z0-9]{20}$/.test(ref || "") || ref === dev[1])
    throw new Error("Unsafe Cloud target");
  if (Boolean(env.RESEND_API_KEY) !== Boolean(env.SAMMA_CLOUD_EMAIL_FROM))
    throw new Error("Provide both SMTP key and sender");
  return [
    "Verify Cloud ownership under migration lock",
    "Apply shared migration ledger",
    "Install Cloud RPCs and write guards",
    "Configure email OTP, invite hook and provider restrictions",
    ...(env.RESEND_API_KEY ? ["Configure Resend SMTP"] : []),
    "Set Edge secrets",
    "Deploy deletion and load functions",
    "Schedule daily load report",
  ];
}

function authConfig(current, env) {
  const config = Object.fromEntries(
    Object.keys(current)
      .filter((k) => /^external_.*_enabled$/.test(k))
      .map((k) => [k, false])
  );
  return {
    ...config,
    disable_signup: false,
    external_email_enabled: true,
    external_anonymous_users_enabled: true,
    external_phone_enabled: false,
    mailer_autoconfirm: false,
    mailer_otp_length: 6,
    refresh_token_rotation_enabled: true,
    hook_before_user_created_enabled: true,
    hook_before_user_created_uri: "pg-functions://postgres/samma/before_user_created",
    mailer_subjects_magic_link: "Your Samma sign-in code",
    mailer_subjects_confirmation: "Your Samma sign-in code",
    mailer_templates_magic_link_content: "{{ .Token }}",
    mailer_templates_confirmation_content: "{{ .Token }}",
    rate_limit_email_sent: 60,
    ...(env.RESEND_API_KEY && {
      smtp_host: "smtp.resend.com",
      smtp_port: "465",
      smtp_user: "resend",
      smtp_pass: env.RESEND_API_KEY,
      smtp_admin_email: env.SAMMA_CLOUD_EMAIL_FROM,
      smtp_sender_name: "Samma",
    }),
  };
}

async function applyCloudMigrations(query) {
  const migrations = loadMigrations(path.join(root, "migrations"));
  const lock = "select pg_catalog.pg_advisory_xact_lock(1935764845);";
  // Put the ownership check and first mode assignment inside the ledger transaction.
  // Fail closed if the shared runner changes its transaction boundaries.
  await applyMigrations({
    migrations,
    appliedBy: "sync-cloud-install",
    query: (sql) => {
      const start = sql.indexOf(lock),
        end = sql.lastIndexOf("commit;");
      if (start < 0 || end < start || sql.slice(end).trim() !== "commit;")
        throw new Error("Unrecognized migration transaction");
      const afterLock = start + lock.length;
      return query(
        sql.slice(0, afterLock) +
          `
      do $$ begin if to_regclass('samma.instance') is not null then
        if (select mode from samma.instance) is distinct from 'cloud' then raise exception 'Refusing own instance'; end if;
      end if; end $$;
      ` +
          sql.slice(afterLock, end) +
          "update samma.instance set mode='cloud' where mode='own'; commit;"
      );
    },
  });
}

async function install(env, dryRun) {
  const plan = buildPlan(env);
  if (dryRun) return plan;
  const ref = env.SAMMA_CLOUD_PROJECT_REF;
  // The Cloud project lives in its own organization, so it gets its own token.
  const token = env.SAMMA_CLOUD_SUPABASE_ACCESS_TOKEN || env.SUPABASE_ACCESS_TOKEN;
  const api = createManagementApi({ accessToken: token });
  const query = (sql) => api.runQuery(ref, sql);
  await applyCloudMigrations(query);
  await api.updateAuthConfig(ref, authConfig(await api.getAuthConfig(ref), env));
  const endpoint = "https://" + ref + ".supabase.co/functions/v1/samma-cloud-load";
  const [secret] = await query(`do $$ begin
    perform pg_advisory_xact_lock(1935764845);
    if not exists(select from vault.secrets where name='samma_load_token') then
      perform vault.create_secret(gen_random_uuid()::text || gen_random_uuid()::text,'samma_load_token');
    end if;
    if not exists(select from vault.secrets where name='samma_load_url') then
      perform vault.create_secret('${endpoint}','samma_load_url');
    end if; end $$;
    select decrypted_secret as token from vault.decrypted_secrets where name='samma_load_token';`);
  async function post(route, body) {
    const multipart = body instanceof FormData;
    const response = await fetch("https://api.supabase.com/v1/projects/" + ref + route, {
      method: "POST",
      redirect: "error",
      headers: {
        authorization: "Bearer " + token,
        ...(!multipart && { "content-type": "application/json" }),
      },
      body: multipart ? body : JSON.stringify(body),
    });
    if (!response.ok) throw new Error("Management request failed (HTTP " + response.status + ")");
  }
  await post("/secrets", [
    { name: "SAMMA_LOAD_TOKEN", value: secret.token },
    ...["RESEND_API_KEY", "CORVO_ALERT_EMAIL", "CORVO_ALERT_FROM"]
      .filter((name) => env[name])
      .map((name) => ({ name, value: env[name] })),
  ]);
  for (const name of functions) {
    const form = new FormData();
    form.set("metadata", JSON.stringify({ name, entrypoint_path: "index.ts", verify_jwt: false }));
    for (const file of ["index.ts", "handler.mjs"])
      form.append("file", new Blob([fs.readFileSync(path.join(functionsDir, name, file))]), file);
    await post("/functions/deploy?slug=" + name, form);
  }
  await query(fs.readFileSync(path.join(functionsDir, "samma-cloud-load/schedule.sql"), "utf8"));
  return plan;
}

if (require.main === module) {
  require("dotenv").config({ path: path.join(__dirname, "../.env.local"), quiet: true });
  install(process.env, process.argv.includes("--dry-run"))
    .then((plan) => console.log(plan.join("\n")))
    .catch(() => {
      console.error(
        "Cloud installation refused or failed. Check target, configuration and permissions."
      );
      process.exitCode = 1;
    });
}
module.exports = { buildPlan, authConfig, install, applyCloudMigrations };

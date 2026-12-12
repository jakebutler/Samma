// Hosted Edge Functions reserve SUPABASE_* names. Use CORVO_* for app secrets.
const fs = require("node:fs");
const path = require("node:path");
const env = require("dotenv").parse(fs.readFileSync(path.join(__dirname, "../.env.local")));
const dir = path.join(__dirname, "../resources/sync/corvo/functions/supabase-oauth");
async function main() {
  const match = /^https:\/\/([a-z0-9]+)\.supabase\.co\/?$/.exec(env.NEXT_PUBLIC_SUPABASE_URL);
  if (
    !match ||
    !env.SUPABASE_ACCESS_TOKEN ||
    !env.SUPABASE_OAUTH_APP_CLIENT_SECRET ||
    !env.SUPABASE_OAUTH_APP_CLIENT_ID
  )
    throw new Error("Missing dev configuration");
  async function post(endpoint, body) {
    const multipart = body instanceof FormData;
    const res = await fetch("https://api.supabase.com/v1/projects/" + match[1] + endpoint, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + env.SUPABASE_ACCESS_TOKEN,
        ...(!multipart && { "Content-Type": "application/json" }),
      },
      body: multipart ? body : JSON.stringify(body),
    });
    if (!res.ok) throw new Error(endpoint.split("?")[0] + " failed (HTTP " + res.status + ")");
  }
  await post("/database/query", { query: fs.readFileSync(path.join(dir, "storage.sql"), "utf8") });
  await post(
    "/secrets",
    ["ID", "SECRET"].map((suffix) => ({
      name: "CORVO_OAUTH_CLIENT_" + suffix,
      value: env["SUPABASE_OAUTH_APP_CLIENT_" + suffix],
    }))
  );
  const form = new FormData();
  form.set(
    "metadata",
    JSON.stringify({ name: "supabase-oauth", entrypoint_path: "index.ts", verify_jwt: false })
  );
  for (const file of ["index.ts", "handler.mjs"])
    form.append(
      "file",
      new Blob([fs.readFileSync(path.join(dir, file))], { type: "application/octet-stream" }),
      file
    );
  await post("/functions/deploy?slug=supabase-oauth", form);
  console.log("Corvo OAuth function deployed.");
}
main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});

const path = require("node:path");
require("dotenv").config({ path: path.join(__dirname, "../.env.local"), quiet: true });
const { createManagementApi } = require("../src/helpers/sync/setup/managementApi");
const { loadMigrations, applyMigrations } = require("../src/helpers/sync/setup/migrationRunner");

async function main() {
  const url = new URL(process.env.NEXT_PUBLIC_SUPABASE_URL);
  if (url.protocol !== "https:" || !/^[a-z0-9-]+\.supabase\.co$/.test(url.hostname)) throw new Error("Invalid Supabase project URL");
  const ref = url.hostname.split(".")[0];
  const api = createManagementApi({ accessToken: process.env.SUPABASE_ACCESS_TOKEN });
  const migrations = loadMigrations(path.join(__dirname, "../resources/sync/migrations"));
  await applyMigrations({ query: (sql) => api.runQuery(ref, sql), migrations, appliedBy: "sync-dev-install" });
  console.log(`Migrations verified: ${migrations.map((m) => m.version).join(", ")}`);
}
if (require.main === module) main().catch((error) => { console.error(error.message); process.exitCode = 1; });
module.exports = { main };

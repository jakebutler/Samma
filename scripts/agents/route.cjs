// Offline lookup. Each printed object is the target argument for T3 delegate_task.
const routes = require("./routes.json");
const args = process.argv.slice(2);

function printRoutes(primary, requestedRole, requestedVariant) {
  const roles = routes[primary];
  const role = requestedRole === "verify" ? "specialist" : requestedRole;

  if (role && !Object.hasOwn(roles, role)) return false;
  for (const [name, variants] of Object.entries(roles)) {
    if (role && role !== name) continue;
    if (requestedVariant && !Object.hasOwn(variants, requestedVariant)) return false;
    for (const [variant, target] of Object.entries(variants)) {
      if (requestedVariant && requestedVariant !== variant) continue;
      console.log(`${primary} ${name} ${variant}  ${JSON.stringify(target)}`);
    }
  }
  return true;
}

function run() {
  if (!args.length || (args.length === 1 && args[0] === "--list")) {
    for (const primary of Object.keys(routes)) printRoutes(primary);
    return true;
  }
  const [primary, role, variant] = args;
  if (Object.hasOwn(routes, primary) && args.length <= 3 && args.every(Boolean)) {
    return printRoutes(primary, role, variant);
  }
  // A role-only lookup shows both scenarios for callers of the original CLI.
  if (args.length === 1 && (primary === "verify" || Object.hasOwn(routes.codex, primary))) {
    for (const scenario of Object.keys(routes)) printRoutes(scenario, primary);
    return true;
  }
  return false;
}

if (!run()) {
  console.error("Usage: node scripts/agents/route.cjs --list | <codex|claude> [role [variant]]");
  process.exitCode = 2;
}

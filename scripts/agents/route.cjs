// Offline lookup. Each printed object is the target argument for T3 delegate_task.
const fs = require("node:fs");
const path = require("node:path");

const routesPath = path.join(__dirname, "routes.json");
const overridePath = path.join(__dirname, "routes.override.json");
const baseRoutes = require("./routes.json");
const args = process.argv.slice(2);

function loadOverride() {
  if (process.env.SAMMA_AGENT_ROUTES_NO_OVERRIDE === "1") return null;
  try {
    return JSON.parse(fs.readFileSync(overridePath, "utf8"));
  } catch (error) {
    if (error && error.code === "ENOENT") return null;
    throw error;
  }
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function applyRoutePatches(routes, patches) {
  if (!patches || typeof patches !== "object") return routes;
  for (const [dotted, target] of Object.entries(patches)) {
    const parts = String(dotted).split(".");
    if (parts.length !== 3) {
      throw new Error(`routePatches keys must be primary.role.variant, got ${dotted}`);
    }
    const [primary, role, variant] = parts;
    if (!routes[primary] || !routes[primary][role]) {
      throw new Error(`routePatches target missing: ${dotted}`);
    }
    routes[primary][role][variant] = clone(target);
  }
  return routes;
}

function loadRoutes() {
  const override = loadOverride();
  const routes = clone(baseRoutes);
  if (override) applyRoutePatches(routes, override.routePatches);
  return { routes, override };
}

function printOverrideBanner(override) {
  if (!override) return;
  const until = override.until ? ` until ${override.until}` : "";
  const active = override.activePrimary ? ` activePrimary=${override.activePrimary}` : "";
  console.error(`# temporary route override${until}${active}`);
  if (override.reason) console.error(`# ${override.reason}`);
}

function printRoutes(routes, primary, requestedRole, requestedVariant) {
  const roles = routes[primary];
  if (!roles) return false;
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
  const { routes, override } = loadRoutes();
  const primaries = Object.keys(routes);

  if (args.length === 1 && args[0] === "--active") {
    printOverrideBanner(override);
    console.log(override?.activePrimary || "");
    return true;
  }

  if (!args.length || (args.length === 1 && args[0] === "--list")) {
    printOverrideBanner(override);
    for (const primary of primaries) printRoutes(routes, primary);
    return true;
  }

  const [primaryOrRole, role, variant] = args;
  if (Object.hasOwn(routes, primaryOrRole) && args.length <= 3 && args.every(Boolean)) {
    return printRoutes(routes, primaryOrRole, role, variant);
  }

  // Role-only lookup: with an active override, prefer that primary; otherwise show all.
  const roleName = primaryOrRole === "verify" ? "specialist" : primaryOrRole;
  const roleExists = primaries.some((primary) => Object.hasOwn(routes[primary], roleName));
  if (args.length === 1 && roleExists) {
    printOverrideBanner(override);
    const preferred = override?.activePrimary;
    if (preferred && Object.hasOwn(routes, preferred) && Object.hasOwn(routes[preferred], roleName)) {
      return printRoutes(routes, preferred, primaryOrRole);
    }
    for (const scenario of primaries) printRoutes(routes, scenario, primaryOrRole);
    return true;
  }

  return false;
}

if (!run()) {
  console.error(
    "Usage: node scripts/agents/route.cjs --list | --active | <codex|claude|cursor> [role [variant]]"
  );
  process.exitCode = 2;
}

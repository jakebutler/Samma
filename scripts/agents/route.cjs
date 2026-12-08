// Offline lookup. This helper never starts a model session.
const routes = require("./routes.json");

function describe(name, route) {
  const model = route.assignment;
  const target = model
    ? [model.provider, model.model, model.effort].filter(Boolean).join(" / ")
    : "awaiting owner assignment";
  return `${name} — ${target}\n  ${route.task}\n  Return: ${route.deliverable}`;
}

const args = process.argv.slice(2);
if (args.length === 0 || (args.length === 1 && args[0] === "--list")) {
  console.log(
    Object.entries(routes)
      .map(([name, route]) => describe(name, route))
      .join("\n\n")
  );
} else if (args.length === 1 && Object.hasOwn(routes, args[0])) {
  const route = routes[args[0]];
  console.log(describe(args[0], route));
  if (!route.assignment) process.exitCode = 1;
} else {
  console.error(
    `Usage: node scripts/agents/route.cjs [--list | ${Object.keys(routes).join(" | ")}]`
  );
  process.exitCode = 2;
}

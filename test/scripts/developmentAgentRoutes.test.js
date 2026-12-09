const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const path = require("node:path");
const test = require("node:test");

const cli = path.resolve(__dirname, "../../scripts/agents/route.cjs");
function lookup(args, env = {}) {
  return spawnSync(process.execPath, [cli, ...args], {
    encoding: "utf8",
    env: { ...process.env, SAMMA_AGENT_ROUTES_NO_OVERRIDE: "1", ...env },
  });
}

test("single-route lookup preserves the Sol version and T3 effort key", () => {
  const result = lookup(["codex", "implement", "bounded"]);
  assert.equal(result.status, 0);
  assert.deepEqual(JSON.parse(result.stdout.slice(result.stdout.indexOf("{"))), {
    providerInstanceId: "codex",
    model: "gpt-6.1-sol",
    options: { reasoningEffort: "high" },
  });
});

test("reviewers cross providers, and only Codex primary offers a fallback", () => {
  const codex = lookup(["codex", "review"]);
  assert.equal(codex.status, 0);
  assert.match(codex.stdout, /primary .*"claudeAgent".*"claude-opus-5-5".*"effort":"high"/);
  assert.match(codex.stdout, /fallback .*"codex".*"gpt-6.2-astra".*"reasoningEffort":"high"/);
  const claude = lookup(["claude", "review"]);
  assert.equal(claude.status, 0);
  assert.match(claude.stdout, /primary .*"codex".*"gpt-6.2-astra"/);
  assert.equal(lookup(["claude", "review", "fallback"]).status, 2);
});

test("Claude verification uses its Anthropic specialist routes", () => {
  const result = lookup(["claude", "verify"]);
  assert.equal(result.status, 0);
  assert.equal(result.stdout, lookup(["claude", "specialist"]).stdout);
  const targets = result.stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line.slice(line.indexOf("{"))));
  assert.deepEqual(
    targets.map((target) => [target.providerInstanceId, target.model, target.options.effort]),
    [
      ["claudeAgent", "claude-opus-5-5", "medium"],
      ["claudeAgent", "claude-opus-5-5", "high"],
      ["claudeAgent", "claude-fable-5-2", "high"],
    ]
  );
});

test("Cursor primary prefers Grok and keeps independent review off Grok", () => {
  const bounded = lookup(["cursor", "implement", "bounded"]);
  assert.equal(bounded.status, 0);
  assert.deepEqual(JSON.parse(bounded.stdout.slice(bounded.stdout.indexOf("{"))), {
    providerInstanceId: "cursor",
    model: "grok-4.7",
    options: { reasoning_effort: "high", fastMode: false },
  });

  const review = lookup(["cursor", "review"]);
  assert.equal(review.status, 0);
  assert.match(review.stdout, /primary .*"claudeAgent".*"claude-opus-5-5".*"effort":"high"/);
  assert.match(review.stdout, /fallback .*"cursor".*"claude-opus-5-5".*"effort":"high"/);
  assert.doesNotMatch(review.stdout, /grok-4\.7/);
});

test("temporary override activates Cursor and remaps Codex-backed reviews", () => {
  const active = lookup(["--active"], { SAMMA_AGENT_ROUTES_NO_OVERRIDE: "0" });
  assert.equal(active.status, 0);
  assert.match(active.stderr, /temporary route override/);
  assert.equal(active.stdout.trim(), "cursor");

  const roleOnly = lookup(["implement"], { SAMMA_AGENT_ROUTES_NO_OVERRIDE: "0" });
  assert.equal(roleOnly.status, 0);
  assert.match(roleOnly.stdout, /^cursor implement bounded /m);
  assert.doesNotMatch(roleOnly.stdout, /^codex implement /m);

  const codexFallback = lookup(["codex", "review", "fallback"], {
    SAMMA_AGENT_ROUTES_NO_OVERRIDE: "0",
  });
  assert.equal(codexFallback.status, 0);
  assert.deepEqual(JSON.parse(codexFallback.stdout.slice(codexFallback.stdout.indexOf("{"))), {
    providerInstanceId: "cursor",
    model: "gpt-6.2-astra",
    options: { reasoning: "high" },
  });

  const claudeReview = lookup(["claude", "review", "primary"], {
    SAMMA_AGENT_ROUTES_NO_OVERRIDE: "0",
  });
  assert.equal(claudeReview.status, 0);
  assert.deepEqual(JSON.parse(claudeReview.stdout.slice(claudeReview.stdout.indexOf("{"))), {
    providerInstanceId: "cursor",
    model: "gpt-6.2-astra",
    options: { reasoning: "high" },
  });
});

test("unknown scenarios, roles and variants have no routable output", () => {
  for (const args of [["other"], ["codex", "toString"], ["codex", "specialist", "missing"]]) {
    const result = lookup(args);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, "");
  }
});

const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { mountSettingsPanel } = require("../lib/settingsPanelHarness");
const { managedPolicy } = require("../helpers/harness/policyFixtures");

const copy = "settingsPage.freeMode";
const SCOPES = [
  "dictationCleanup",
  "dictationAgent",
  "dictationTranslation",
  "noteFormatting",
  "chatIntelligence",
];
const FREE = { mode: "providers", provider: "openrouter", model: "openrouter/free" };

const model = (id, overrides = {}) => ({
  id,
  name: id,
  contextLength: 131072,
  tools: true,
  structuredOutputs: false,
  image: false,
  mandatoryReasoning: false,
  created: 1_790_000_000,
  sizeB: 30,
  uptime: 99,
  ...overrides,
});
const roster = () =>
  JSON.stringify({
    fetchedAt: Date.now(),
    models: [
      model("a/first:free", { uptime: 100 }),
      model("b/second:free", { uptime: 90 }),
      model("c/plain:free", { tools: false, uptime: 80 }),
    ],
  });

const json = (body) => new Response(JSON.stringify(body), { status: 200 });

async function mount(t, { scope = "noteFormatting", settings = {}, secrets = {}, policy } = {}) {
  const requested = [];
  const panel = await mountSettingsPanel(t, {
    module: "/components/settings/OpenRouterFreeModeCard.tsx",
    props: { scope, visibleScopes: SCOPES },
    settings: { _llmScopeKeysMigrated: "1", _dictationAgentSeeded: "1", ...settings },
    secrets,
    policy: policy ?? { status: "unmanaged", policy: null },
    // No test reaches OpenRouter: the usage count answers, the catalog is unreachable.
    fetch: async (input) => {
      requested.push(String(input));
      if (String(input).endsWith("/key")) {
        return json({
          data: { free_model_daily_requests: { used: 12, limit: 50, remaining: 38 } },
        });
      }
      throw new TypeError("Failed to fetch");
    },
  });
  const { selectResolvedLLMConfig } = await panel.vite.ssrLoadModule("/stores/settingsStore.ts");
  const freeMode = await panel.vite.ssrLoadModule("/stores/openRouterFreeMode.ts");
  const resolved = (name) => {
    const { mode, provider, model: id } = selectResolvedLLMConfig(panel.state(), name);
    return { mode, provider, model: id };
  };
  const toggle = () =>
    panel.find((node) => String(node.props?.ariaLabel ?? "").startsWith(`${copy}.toggleLabel`))[0];
  const dialog = () => panel.find((node) => typeof node.props?.onConfirm === "function")[0];
  const text = () =>
    panel
      .find((node) => typeof node.props?.children === "string")
      .map((node) => node.props.children);
  // The switch's row carries its status line in `description`, outside the children.
  const status = () => {
    const row = panel.find((node) => node.props?.label === `${copy}.title`)[0];
    const strings = [];
    const walk = (node) => {
      if (typeof node === "string") strings.push(node);
      else if (Array.isArray(node)) node.forEach(walk);
      else if (node && typeof node === "object") walk(node.props?.children);
    };
    walk(row.props.description);
    return strings;
  };
  const flush = () => React.act(async () => {});
  return { panel, requested, resolved, toggle, dialog, text, status, flush, ...freeMode };
}

test("the switch names its feature and asks once before the first switch-on", async (t) => {
  const card = await mount(t);
  assert.equal(card.toggle().props.checked, false);
  assert.match(card.toggle().props.ariaLabel, /settingsPage\.llms\.tabs\.noteFormatting/);
  assert.equal(card.dialog().props.open, false);

  await React.act(() => card.toggle().props.onChange(true));
  // Nothing moves until the user has read what free models may do with prompts.
  assert.equal(card.dialog().props.open, true);
  assert.notDeepEqual(card.resolved("noteFormatting"), FREE);

  await React.act(() => card.dialog().props.onConfirm());
  assert.deepEqual(card.resolved("noteFormatting"), FREE);
  assert.equal(card.toggle().props.checked, true);
  assert.equal(card.dialog().props.open, false);
  for (const other of SCOPES.filter((scope) => scope !== "noteFormatting")) {
    assert.notDeepEqual(card.resolved(other), FREE, other);
  }

  // Off and on again: the question was answered.
  await React.act(() => card.toggle().props.onChange(false));
  assert.notDeepEqual(card.resolved("noteFormatting"), FREE);
  await React.act(() => card.toggle().props.onChange(true));
  assert.equal(card.dialog().props.open, false);
  assert.deepEqual(card.resolved("noteFormatting"), FREE);
});

test("with the feature off, the card shows the switch and nothing of the list", async (t) => {
  const card = await mount(t, { settings: { openRouterFreeRoster: roster() } });
  assert.equal(card.panel.find((node) => node.type === "li").length, 0);
  assert.deepEqual(card.requested, []);
});

test("a feature on Free mode shows its order, today's count and the other features on", async (t) => {
  const card = await mount(t, {
    scope: "chatIntelligence",
    settings: {
      openRouterFreeRoster: roster(),
      openRouterFreePrefs: JSON.stringify({ privacyAcknowledged: true }),
    },
    secrets: { openrouterApiKey: "sk-or-test" },
  });
  await React.act(() => card.enableFreeMode("noteFormatting"));
  await React.act(() => card.toggle().props.onChange(true));
  await card.flush();
  assert.equal(card.toggle().props.checked, true);

  // Chat calls tools, so its tab opens on the order for tool requests.
  const rows = card.panel.find((node) => node.type === "li");
  assert.equal(rows.length, 2);
  const text = card.text();
  assert.ok(text.includes("a/first:free"));
  assert.ok(!text.includes("c/plain:free"));
  assert.ok(text.includes(`${copy}.role.primary`));
  assert.ok(text.some((line) => line.startsWith(`${copy}.role.fallback`)));
  assert.ok(
    card
      .status()
      .some((line) => line.startsWith(`${copy}.alsoOn`) && line.includes("noteFormatting"))
  );
  assert.ok(text.some((line) => line === `${copy}.usage.count {"used":12,"limit":50}`));
  assert.ok(card.requested.includes("https://openrouter.ai/api/v1/key"));
  // No key field once a key is saved.
  assert.ok(!text.includes(`${copy}.keyMissing`));
});

test("without a key the card asks for one instead of showing a count", async (t) => {
  const card = await mount(t, {
    settings: { openRouterFreePrefs: JSON.stringify({ privacyAcknowledged: true }) },
  });
  await React.act(() => card.toggle().props.onChange(true));
  await card.flush();
  const text = card.text();
  assert.ok(text.includes(`${copy}.keyMissing`));
  assert.ok(!card.requested.includes("https://openrouter.ai/api/v1/key"));
  // No list yet: the card says OpenRouter picks until it loads.
  assert.ok(text.includes(`${copy}.noRoster`));
});

test("pinning and excluding a model reorder the list for every feature", async (t) => {
  const card = await mount(t, {
    settings: {
      openRouterFreeRoster: roster(),
      openRouterFreePrefs: JSON.stringify({ privacyAcknowledged: true }),
    },
  });
  await React.act(() => card.toggle().props.onChange(true));
  await card.flush();
  const button = (label) =>
    card.panel.find((node) => String(node.props?.["aria-label"] ?? "").startsWith(label))[0];
  const saved = () => JSON.parse(localStorage.getItem("openRouterFreePrefs"));

  await React.act(() => button(`${copy}.actions.pin {"model":"b/second:free"}`).props.onClick());
  assert.equal(saved().pinned, "b/second:free");
  await React.act(() =>
    button(`${copy}.actions.exclude {"model":"b/second:free"}`).props.onClick()
  );
  // A model taken off the list can't stay the one tried first.
  assert.deepEqual([saved().pinned, saved().excluded], ["", ["b/second:free"]]);
  await React.act(() =>
    button(`${copy}.actions.include {"model":"b/second:free"}`).props.onClick()
  );
  assert.deepEqual(saved().excluded, []);
});

test("an organization that doesn't allow OpenRouter can't switch Free mode on", async (t) => {
  const card = await mount(t, {
    policy: {
      status: "managed",
      appVersion: "1.12.0",
      policy: managedPolicy({
        llm: { allowedModes: ["samma", "providers"], allowedByokProviders: ["openai"] },
      }),
    },
  });
  assert.equal(card.toggle().props.disabled, true);
  assert.ok(card.status().includes(`${copy}.policyBlocked`));
  await React.act(() => card.toggle().props.onChange(true));
  assert.equal(card.dialog().props.open, false);
  assert.notDeepEqual(card.resolved("noteFormatting"), FREE);
});

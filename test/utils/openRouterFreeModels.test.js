const test = require("node:test");
const assert = require("node:assert/strict");

const load = () => import("../../src/utils/openRouterFreeModels.ts");
// OpenRouter's /models answer of 2026-12-10, cut to its free entries and two paid ones.
const catalog = require("../fixtures/openRouterFreeCatalog.json");

const NOW = Date.UTC(2026, 11, 10);

const entry = (overrides = {}) => ({
  id: "vendor/model-12b:free",
  name: "Vendor: Model 12B (free)",
  created: 1_790_000_000,
  context_length: 131072,
  architecture: { input_modalities: ["text"], output_modalities: ["text"] },
  pricing: { prompt: "0", completion: "0" },
  supported_parameters: ["max_tokens", "temperature", "tools"],
  ...overrides,
});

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
  uptime: null,
  ...overrides,
});

test("a free model is a zero-priced :free variant that only writes text", async () => {
  const { isFreeCatalogModel } = await load();
  assert.equal(isFreeCatalogModel(entry(), NOW), true);
  // A paid model, and one whose free label no longer matches its price.
  assert.equal(isFreeCatalogModel(entry({ id: "vendor/model-12b" }), NOW), false);
  assert.equal(
    isFreeCatalogModel(entry({ pricing: { prompt: "0.0000001", completion: "0" } }), NOW),
    false
  );
  assert.equal(
    isFreeCatalogModel(entry({ pricing: { prompt: "0", completion: "0", request: "0.01" } }), NOW),
    false
  );
  assert.equal(isFreeCatalogModel(entry({ pricing: {} }), NOW), false);
  // Routers and aliases repeat a model that is listed under its own id.
  assert.equal(isFreeCatalogModel(entry({ id: "openrouter/free" }), NOW), false);
  assert.equal(isFreeCatalogModel(entry({ id: "~vendor/model-latest:free" }), NOW), false);
  // Music and image generators are priced at zero too.
  assert.equal(
    isFreeCatalogModel(
      entry({ architecture: { input_modalities: ["text"], output_modalities: ["text", "audio"] } }),
      NOW
    ),
    false
  );
  // A constrained decoder that only returns tool calls can't write a cleanup or a reply.
  assert.equal(
    isFreeCatalogModel(entry({ supported_parameters: ["tool_choice", "tools"] }), NOW),
    false
  );
  assert.equal(isFreeCatalogModel(entry({ supported_parameters: undefined }), NOW), true);
  assert.equal(isFreeCatalogModel(entry({ context_length: 4096 }), NOW), false);
  assert.equal(isFreeCatalogModel(entry({ expiration_date: "2026-12-01" }), NOW), false);
  assert.equal(isFreeCatalogModel(entry({ expiration_date: "2027-01-01" }), NOW), true);
  for (const junk of [null, undefined, "text", 3, {}, { id: 7 }]) {
    assert.equal(isFreeCatalogModel(junk, NOW), false);
  }
});

test("the real catalog yields its free text models and nothing else", async () => {
  const { buildFreeRoster } = await load();
  const roster = buildFreeRoster(catalog, {}, NOW);
  assert.equal(roster.fetchedAt, NOW);
  assert.deepEqual(roster.models.map(({ id }) => id).sort(), [
    "google/gemma-4-26b-a4b-it:free",
    "google/gemma-4-31b-it:free",
    "liquid/lfm-3-1.7b:free",
    "meta/muse-ember-1.1:free",
    "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free",
    "nvidia/nemotron-3-ultra-550b-a55b:free",
    "nvidia/nemotron-3.5-lightning:free",
    "nvidia/nemotron-3.5-super-vl:free",
    "recursive/flint-v1.1:free",
  ]);
  const gemma = roster.models.find(({ id }) => id === "google/gemma-4-31b-it:free");
  assert.equal(gemma.name, "Google: Gemma 4 31B");
  assert.equal(gemma.sizeB, 31);
  assert.equal(gemma.tools, true);
  assert.equal(gemma.image, true);
  assert.equal(gemma.mandatoryReasoning, false);
  const ember = roster.models.find(({ id }) => id === "meta/muse-ember-1.1:free");
  assert.equal(ember.mandatoryReasoning, true);
  assert.equal(ember.sizeB, null);
  // A size the id leaves out is read from the description, the total over the active share.
  const flint = roster.models.find(({ id }) => id === "recursive/flint-v1.1:free");
  assert.equal(flint.sizeB, 39.8);
  const superVl = roster.models.find(({ id }) => id === "nvidia/nemotron-3.5-super-vl:free");
  assert.equal(superVl.sizeB, 120);
});

test("a catalog of another shape yields an empty list rather than throwing", async () => {
  const { buildFreeRoster } = await load();
  for (const payload of [null, {}, { data: "no" }, { data: [null, 4, {}] }, "<html>"]) {
    assert.deepEqual(buildFreeRoster(payload, {}, NOW).models, []);
  }
});

test("a model's size is read from its id, total parameters over active ones", async () => {
  const { parseModelSizeB } = await load();
  assert.equal(parseModelSizeB("google/gemma-4-26b-a4b-it:free"), 26);
  assert.equal(parseModelSizeB("nvidia/nemotron-3-ultra-550b-a55b:free"), 550);
  assert.equal(parseModelSizeB("liquid/lfm-3-1.7b:free"), 1.7);
  assert.equal(parseModelSizeB("meta/muse-ember-1.1:free"), null);
  assert.equal(parseModelSizeB("recursive/flint-v1.1:free"), null);
});

test("a described size is the total, never a mixture of experts' active share", async () => {
  const { parseDescribedSizeB } = await load();
  assert.equal(parseDescribedSizeB("about 2.5B active parameters out of 39.8B total, built"), 39.8);
  assert.equal(parseDescribedSizeB("Despite 25.2B total parameters, only 3.8B activate"), 25.2);
  assert.equal(parseDescribedSizeB("DeepMind's 30.7B dense multimodal model"), 30.7);
  assert.equal(parseDescribedSizeB("A compact 1.7B-parameter text model"), 1.7);
  assert.equal(parseDescribedSizeB("a lightweight execution model from Meta"), null);
});

test("uptime is the best of a model's endpoints, the last half hour first", async () => {
  const { readEndpointUptime } = await load();
  const payload = (endpoints) => ({ data: { endpoints } });
  assert.equal(
    readEndpointUptime(
      payload([
        { uptime_last_30m: 40, uptime_last_1d: 99 },
        { uptime_last_30m: null, uptime_last_1d: 97 },
      ])
    ),
    97
  );
  assert.equal(readEndpointUptime(payload([{ uptime_last_30m: 88.5, uptime_last_1d: 99 }])), 88.5);
  assert.equal(
    readEndpointUptime(payload([{ uptime_last_30m: null, uptime_last_1d: null }])),
    null
  );
  assert.equal(readEndpointUptime(payload([])), null);
  assert.equal(readEndpointUptime({}), null);
});

test("what a request needs is read from the request", async () => {
  const { requestNeeds } = await load();
  assert.deepEqual(requestNeeds({ messages: [{ role: "user", content: "hi" }] }), []);
  assert.deepEqual(requestNeeds({ tools: [], messages: [] }), []);
  assert.deepEqual(requestNeeds({ tools: [{ type: "function" }], messages: [] }), ["tools"]);
  const withImage = [
    {
      role: "user",
      content: [
        { type: "text", text: "what is this" },
        { type: "image_url", image_url: { url: "data:image/jpeg;base64,AA" } },
      ],
    },
  ];
  assert.deepEqual(requestNeeds({ messages: withImage }), ["image"]);
  assert.deepEqual(requestNeeds({ tools: [{}], messages: withImage }), ["tools", "image"]);
  assert.deepEqual(requestNeeds(null), []);
});

test("a request turns reasoning off with enabled false or effort none", async () => {
  const { requestDisablesReasoning } = await load();
  assert.equal(requestDisablesReasoning({ reasoning: { enabled: false } }), true);
  assert.equal(requestDisablesReasoning({ reasoning: { effort: "none" } }), true);
  assert.equal(requestDisablesReasoning({ reasoning: { effort: "low" } }), false);
  assert.equal(requestDisablesReasoning({}), false);
  assert.equal(requestDisablesReasoning(null), false);
});

test("a chain holds only models that can serve the request", async () => {
  const { rankFreeModels } = await load();
  const roster = {
    fetchedAt: NOW,
    models: [
      model("a/plain:free", { tools: false }),
      model("b/tools:free"),
      model("c/vision:free", { image: true }),
    ],
  };
  const ids = (needs) => rankFreeModels(roster, needs).map(({ id }) => id);
  assert.equal(ids([]).length, 3);
  assert.deepEqual(ids(["tools"]).sort(), ["b/tools:free", "c/vision:free"]);
  assert.deepEqual(ids(["tools", "image"]), ["c/vision:free"]);
  assert.deepEqual(rankFreeModels(null, []), []);
});

test("live uptime outranks size, and a model that mostly fails goes last", async () => {
  const { rankFreeModels } = await load();
  const roster = {
    fetchedAt: NOW,
    models: [
      model("a/big:free", { sizeB: 120, uptime: 20 }),
      model("b/mid:free", { sizeB: 30, uptime: 99 }),
      model("c/small:free", { sizeB: 8, uptime: 99 }),
    ],
  };
  assert.deepEqual(
    rankFreeModels(roster, ["tools"]).map(({ id }) => id),
    ["b/mid:free", "c/small:free", "a/big:free"]
  );
});

test("plain text marks down a model that always reasons; tools mark down the smallest", async () => {
  const { rankFreeModels } = await load();
  const roster = {
    fetchedAt: NOW,
    models: [
      model("a/thinker:free", { sizeB: 30, mandatoryReasoning: true }),
      model("b/quick:free", { sizeB: 30 }),
      model("c/tiny:free", { sizeB: 1.7 }),
    ],
  };
  const text = rankFreeModels(roster, []).map(({ id }) => id);
  assert.equal(text[0], "b/quick:free");
  assert.equal(text.at(-1), "a/thinker:free");
  const tools = rankFreeModels(roster, ["tools"]).map(({ id }) => id);
  assert.equal(tools.at(-1), "c/tiny:free");
});

test("the user's pin leads and exclusions leave the list", async () => {
  const { rankFreeModels, freeModelChain } = await load();
  const roster = {
    fetchedAt: NOW,
    models: [
      model("a/best:free", { uptime: 100 }),
      model("b/ok:free", { uptime: 90 }),
      model("c/worst:free", { uptime: 60 }),
    ],
  };
  const prefs = { excluded: ["a/best:free"], pinned: "c/worst:free" };
  assert.deepEqual(
    rankFreeModels(roster, [], prefs).map(({ id }) => id),
    ["c/worst:free", "b/ok:free"]
  );
  // A pin on a model that can't serve the request changes nothing.
  assert.deepEqual(
    freeModelChain(
      { fetchedAt: NOW, models: [model("a/text:free", { tools: false }), model("b/tools:free")] },
      ["tools"],
      { excluded: [], pinned: "a/text:free" }
    ),
    ["b/tools:free"]
  );
});

test("a cooling model is skipped, and when all are cooling the soonest back leads", async () => {
  const { freeModelChain } = await load();
  const roster = {
    fetchedAt: NOW,
    models: [
      model("a/first:free", { uptime: 100 }),
      model("b/second:free", { uptime: 95 }),
      model("c/third:free", { uptime: 90 }),
    ],
  };
  const prefs = { excluded: [], pinned: "" };
  assert.deepEqual(
    freeModelChain(
      roster,
      [],
      prefs,
      { "a/first:free": { until: NOW + 60_000, code: "PROVIDER_RATE_LIMITED" } },
      NOW
    ),
    ["b/second:free", "c/third:free"]
  );
  // An expired cooldown no longer counts.
  assert.equal(
    freeModelChain(roster, [], prefs, { "a/first:free": { until: NOW - 1, code: "X" } }, NOW)[0],
    "a/first:free"
  );
  assert.deepEqual(
    freeModelChain(
      roster,
      [],
      prefs,
      {
        "a/first:free": { until: NOW + 300_000, code: "X" },
        "b/second:free": { until: NOW + 30_000, code: "X" },
        "c/third:free": { until: NOW + 90_000, code: "X" },
      },
      NOW
    ),
    ["b/second:free", "c/third:free", "a/first:free"]
  );
});

test("a chain is a primary and four fallbacks, sent three models to a request", async () => {
  const { freeModelChain, chainBatches, buildFreeRoster, FREE_CHAIN_LENGTH } = await load();
  const chain = freeModelChain(buildFreeRoster(catalog, {}, NOW), ["tools"]);
  assert.equal(chain.length, FREE_CHAIN_LENGTH);
  assert.equal(new Set(chain).size, chain.length);
  assert.ok(chain.every((id) => id.endsWith(":free")));
  assert.deepEqual(
    chainBatches(chain).map((batch) => batch.length),
    [3, 2]
  );
  assert.deepEqual(chainBatches([]), []);
});

test("Free mode takes screenshots only while a listed model reads images and calls tools", async () => {
  const { freeRosterSupportsVision, buildFreeRoster } = await load();
  assert.equal(freeRosterSupportsVision(buildFreeRoster(catalog, {}, NOW)), true);
  assert.equal(freeRosterSupportsVision(null), false);
  const roster = {
    fetchedAt: NOW,
    models: [model("a/eyes:free", { image: true }), model("b/blind:free")],
  };
  assert.equal(freeRosterSupportsVision(roster, { excluded: ["a/eyes:free"], pinned: "" }), false);
});

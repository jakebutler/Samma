const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

// The per-feature switch against the real settings store: what a request for each
// feature resolves to before, during and after.
async function loadStore(t, cachePrefix) {
  installBrowserGlobals(t, {
    initialStorage: { _llmScopeKeysMigrated: "1", _dictationAgentSeeded: "1" },
  });
  // Switching on asks OpenRouter for its list; no test reaches the network.
  const requested = [];
  t.mock.method(globalThis, "fetch", async (input) => {
    requested.push(String(input));
    throw new TypeError("Failed to fetch");
  });
  const vite = await createRendererServer(t, {
    cachePrefix,
    resolveAlias: { "@": path.resolve(__dirname, "../../src") },
  });
  const registry = await vite.ssrLoadModule("/models/ModelRegistry.ts");
  const store = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const freeMode = await vite.ssrLoadModule("/stores/openRouterFreeMode.ts");
  const state = await vite.ssrLoadModule("/services/ai/openRouterFreeState.ts");
  return { ...registry, ...store, ...freeMode, ...state, requested };
}

const FREE = { mode: "providers", provider: "openrouter", model: "openrouter/free" };

test("a feature's switch moves that feature alone, and off puts its model back", async (t) => {
  const {
    useSettingsStore,
    selectResolvedLLMConfig,
    setResolvedLLMConfig,
    enableFreeMode,
    disableFreeMode,
    requested,
  } = await loadStore(t, "samma-free-mode-switch-test-");
  const resolved = (scope) => {
    const { mode, provider, model } = selectResolvedLLMConfig(useSettingsStore.getState(), scope);
    return { mode, provider, model };
  };
  const claude = { mode: "providers", provider: "anthropic", model: "claude-haiku-5-5" };
  setResolvedLLMConfig("noteFormatting", { ...claude, cloudMode: "byok" });
  setResolvedLLMConfig("chatIntelligence", { ...claude, cloudMode: "byok" });
  const cleanupBefore = resolved("dictationCleanup");

  enableFreeMode("noteFormatting");
  // The list of free models is fetched as soon as a feature needs it.
  assert.deepEqual(requested, ["https://openrouter.ai/api/v1/models"]);
  assert.deepEqual(resolved("noteFormatting"), FREE);
  assert.deepEqual(resolved("chatIntelligence"), claude);
  assert.deepEqual(resolved("dictationCleanup"), cleanupBefore);

  enableFreeMode("chatIntelligence");
  disableFreeMode("noteFormatting");
  assert.deepEqual(resolved("noteFormatting"), claude);
  assert.deepEqual(resolved("chatIntelligence"), FREE);

  disableFreeMode("chatIntelligence");
  assert.deepEqual(resolved("chatIntelligence"), claude);
  assert.equal(localStorage.getItem("openRouterFreeModeSnapshot"), "{}");
});

test("Free mode takes a screenshot only once its list has a model that reads images", async (t) => {
  const { getCloudModel, updateFreeModeSettings } = await loadStore(
    t,
    "samma-free-mode-vision-test-"
  );
  const entry = () => getCloudModel("openrouter/free", "openrouter");
  assert.equal(entry().supportsVision, false);
  const model = (id, image) => ({
    id,
    name: id,
    contextLength: 131072,
    tools: true,
    structuredOutputs: false,
    image,
    mandatoryReasoning: false,
    created: 1,
    sizeB: 30,
    uptime: null,
  });
  localStorage.setItem(
    "openRouterFreeRoster",
    JSON.stringify({
      fetchedAt: Date.now(),
      models: [model("a/eyes:free", true), model("b/blind:free", false)],
    })
  );
  assert.equal(entry().supportsVision, true);
  updateFreeModeSettings({ excluded: ["a/eyes:free"] });
  assert.equal(entry().supportsVision, false);
});

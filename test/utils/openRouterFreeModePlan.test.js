const test = require("node:test");
const assert = require("node:assert/strict");

const load = () => import("../../src/utils/openRouterFreeModePlan.ts");

const FREE = {
  mode: "providers",
  cloudMode: "byok",
  provider: "openrouter",
  model: "openrouter/free",
};
const CLOUD = { mode: "samma", cloudMode: "", provider: "", model: "" };
const CLAUDE = {
  mode: "providers",
  cloudMode: "byok",
  provider: "anthropic",
  model: "claude-haiku-5-5",
};
const LOCAL = { mode: "local", cloudMode: "", provider: "local", model: "qwen-7b" };
const NO_OVERRIDE = { mode: "providers", cloudMode: "", provider: "", model: "" };

const stored = (overrides = {}) => ({
  dictationCleanup: CLOUD,
  dictationAgent: CLAUDE,
  dictationAgentVision: NO_OVERRIDE,
  dictationTranslation: CLOUD,
  noteFormatting: LOCAL,
  chatIntelligence: CLAUDE,
  ...overrides,
});

test("a feature is on Free mode when it runs OpenRouter's free router through its own key", async () => {
  const { isFreeModeSelection, scopesOnFreeMode } = await load();
  assert.equal(isFreeModeSelection(FREE), true);
  assert.equal(isFreeModeSelection({ ...FREE, model: "google/gemma-4-31b-it:free" }), false);
  assert.equal(isFreeModeSelection({ ...FREE, mode: "samma" }), false);
  assert.equal(isFreeModeSelection({ ...FREE, provider: "custom" }), false);
  assert.equal(isFreeModeSelection(undefined), false);
  assert.deepEqual(scopesOnFreeMode(stored({ noteFormatting: FREE, chatIntelligence: FREE })), [
    "noteFormatting",
    "chatIntelligence",
  ]);
});

test("switching one feature on moves that feature alone and remembers what it was", async () => {
  const { planFreeModeOn } = await load();
  const { snapshot, patches } = planFreeModeOn(stored(), {}, ["noteFormatting"]);
  assert.deepEqual(patches, { noteFormatting: FREE });
  assert.deepEqual(snapshot, { noteFormatting: LOCAL });
});

test("switching on twice never records Free mode as the thing to go back to", async () => {
  const { planFreeModeOn } = await load();
  const before = { noteFormatting: LOCAL };
  const again = planFreeModeOn(stored({ noteFormatting: FREE }), before, ["noteFormatting"]);
  assert.deepEqual(again.patches, {});
  assert.deepEqual(again.snapshot, before);
});

test("switching off puts the feature back and leaves the others on", async () => {
  const { planFreeModeOff } = await load();
  const { snapshot, patches } = planFreeModeOff(
    stored({ noteFormatting: FREE, chatIntelligence: FREE }),
    { noteFormatting: LOCAL, chatIntelligence: CLAUDE },
    ["noteFormatting"]
  );
  assert.deepEqual(patches, { noteFormatting: LOCAL });
  assert.deepEqual(snapshot, { chatIntelligence: CLAUDE });
});

test("a feature set to Free mode by hand keeps OpenRouter and asks for a model", async () => {
  const { planFreeModeOff } = await load();
  const { patches } = planFreeModeOff(stored({ dictationCleanup: FREE }), {}, ["dictationCleanup"]);
  assert.deepEqual(patches, { dictationCleanup: { model: "" } });
});

test("a feature the user changed since is left as they set it, and its snapshot is dropped", async () => {
  const { planFreeModeOff } = await load();
  const { snapshot, patches } = planFreeModeOff(
    stored({ chatIntelligence: LOCAL }),
    { chatIntelligence: CLAUDE },
    ["chatIntelligence"]
  );
  assert.deepEqual(patches, {});
  assert.deepEqual(snapshot, {});
});

test("the voice assistant's vision override is cleared with it and comes back with it", async () => {
  const { planFreeModeOn, planFreeModeOff } = await load();
  const vision = { ...NO_OVERRIDE, model: "claude-sonnet-5-5" };
  const raw = stored({ dictationAgentVision: vision });

  // Another feature's switch never touches it.
  assert.deepEqual(planFreeModeOn(raw, {}, ["chatIntelligence"]).patches, {
    chatIntelligence: FREE,
  });

  const on = planFreeModeOn(raw, {}, ["dictationAgent"]);
  assert.deepEqual(on.patches, { dictationAgent: FREE, dictationAgentVision: { model: "" } });
  assert.deepEqual(on.snapshot, { dictationAgent: CLAUDE, dictationAgentVision: vision });

  const cleared = stored({ dictationAgent: FREE });
  const off = planFreeModeOff(cleared, on.snapshot, ["dictationAgent"]);
  assert.deepEqual(off.patches, { dictationAgent: CLAUDE, dictationAgentVision: vision });
  assert.deepEqual(off.snapshot, {});

  // A vision model picked while Free mode was on is the newer choice.
  const picked = stored({
    dictationAgent: FREE,
    dictationAgentVision: { ...NO_OVERRIDE, model: "gemini-3.8-flash" },
  });
  assert.deepEqual(planFreeModeOff(picked, on.snapshot, ["dictationAgent"]).patches, {
    dictationAgent: CLAUDE,
  });
});

test("a snapshot from an older build that recorded Free mode restores to a model prompt", async () => {
  const { planFreeModeOff } = await load();
  const { patches } = planFreeModeOff(stored({ noteFormatting: FREE }), { noteFormatting: FREE }, [
    "noteFormatting",
  ]);
  assert.deepEqual(patches, { noteFormatting: { model: "" } });
});

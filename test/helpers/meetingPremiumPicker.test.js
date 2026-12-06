const test = require("node:test");
const assert = require("node:assert/strict");

const {
  resolvePremiumPickerOptions,
  snapPremiumProviderChoice,
} = require("../../src/helpers/meetingPremiumPicker.ts");

// The gating matrix from the Phase 4 brief, per the build spec's wording: an
// option without its key is hidden, not disabled; with no keys the premium
// control is hidden entirely; AssemblyAI preselects when it is on offer.

test("both keys: both options visible, AssemblyAI preselected", () => {
  const result = resolvePremiumPickerOptions({ hasAssemblyAIKey: true, hasElevenLabsKey: true });
  assert.equal(result.visible, true);
  assert.deepEqual(
    result.options.map((option) => option.id),
    ["assemblyai", "scribe"]
  );
  assert.equal(result.defaultProvider, "assemblyai");
});

test("only AssemblyAI: Scribe hidden, AssemblyAI preselected", () => {
  const result = resolvePremiumPickerOptions({ hasAssemblyAIKey: true, hasElevenLabsKey: false });
  assert.equal(result.visible, true);
  assert.deepEqual(
    result.options.map((option) => option.id),
    ["assemblyai"]
  );
  assert.equal(result.defaultProvider, "assemblyai");
});

test("only ElevenLabs: AssemblyAI hidden, Scribe preselected", () => {
  const result = resolvePremiumPickerOptions({ hasAssemblyAIKey: false, hasElevenLabsKey: true });
  assert.equal(result.visible, true);
  assert.deepEqual(
    result.options.map((option) => option.id),
    ["scribe"]
  );
  assert.equal(result.defaultProvider, "scribe");
});

test("neither key: the picker hides entirely", () => {
  const result = resolvePremiumPickerOptions({ hasAssemblyAIKey: false, hasElevenLabsKey: false });
  assert.equal(result.visible, false);
  assert.deepEqual(result.options, []);
  assert.equal(result.defaultProvider, "off");
});

test("snap: a kept key keeps its choice, a deleted key's choice snaps off", () => {
  const both = { hasAssemblyAIKey: true, hasElevenLabsKey: true };
  assert.equal(snapPremiumProviderChoice("assemblyai", both), "assemblyai");
  assert.equal(snapPremiumProviderChoice("scribe", both), "scribe");

  const onlyAssemblyAI = { hasAssemblyAIKey: true, hasElevenLabsKey: false };
  assert.equal(snapPremiumProviderChoice("assemblyai", onlyAssemblyAI), "assemblyai");
  assert.equal(snapPremiumProviderChoice("scribe", onlyAssemblyAI), "off");

  const onlyScribe = { hasAssemblyAIKey: false, hasElevenLabsKey: true };
  assert.equal(snapPremiumProviderChoice("scribe", onlyScribe), "scribe");
  assert.equal(snapPremiumProviderChoice("assemblyai", onlyScribe), "off");

  const none = { hasAssemblyAIKey: false, hasElevenLabsKey: false };
  assert.equal(snapPremiumProviderChoice("assemblyai", none), "off");
  assert.equal(snapPremiumProviderChoice("scribe", none), "off");
});

test("snap: unrecognized values snap to off", () => {
  const both = { hasAssemblyAIKey: true, hasElevenLabsKey: true };
  assert.equal(snapPremiumProviderChoice("off", both), "off");
  assert.equal(snapPremiumProviderChoice(undefined, both), "off");
  assert.equal(snapPremiumProviderChoice("deepgram", both), "off");
  assert.equal(snapPremiumProviderChoice(null, both), "off");
});

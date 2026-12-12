const assert = require("node:assert/strict");
const test = require("node:test");

const load = () => import("../../src/lib/settingsNav.ts");

const ids = (nav, group) => nav.filter((entry) => !group || entry.group === group).map((e) => e.id);

// Samma is local-only: the nav no longer carries account, workspace, or
// billing entries, and the input flags no longer change what is built.
test("the local-only nav lists the app's own settings, in order", async () => {
  const { buildSettingsNav } = await load();

  for (const input of [
    { isSignedIn: false, hasWorkspace: false, canManageSettings: false },
    { isSignedIn: true, hasWorkspace: true, canManageSettings: true },
  ]) {
    const nav = buildSettingsNav(input);
    assert.deepEqual(ids(nav), [
      "general",
      "account",
      "toneStyle",
      "hotkeys",
      "speechToText",
      "llms",
      "privacyData",
      "system",
      "help",
    ]);
    assert.deepEqual(ids(nav, "account"), ["general", "account", "toneStyle", "hotkeys"]);
    assert.deepEqual(ids(nav, "aiModels"), ["speechToText", "llms"]);
    assert.deepEqual(ids(nav, "system"), ["privacyData", "system", "help"]);
  }
});

test("help stays last and keeps its old deep links", async () => {
  const { buildSettingsNav, resolveSettingsSection } = await load();

  const nav = buildSettingsNav({ isSignedIn: false, hasWorkspace: false, canManageSettings: false });
  assert.equal(nav.at(-1).id, "help");
  for (const requested of ["help", "support", "feedback"]) {
    assert.equal(resolveSettingsSection(requested, nav), "help");
  }
});

test("legacy AI aliases resolve onto the two model sections", async () => {
  const { buildSettingsNav, resolveSettingsSection, LEGACY_SUB_TAB } = await load();

  const nav = buildSettingsNav({ isSignedIn: false, hasWorkspace: false, canManageSettings: false });

  assert.equal(resolveSettingsSection("agentMode", nav), "llms");
  assert.equal(resolveSettingsSection("aiModels", nav), "llms");
  assert.equal(resolveSettingsSection("transcription", nav), "speechToText");
  assert.equal(resolveSettingsSection("noteRecording", nav), "speechToText");
  assert.equal(resolveSettingsSection("permissions", nav), "privacyData");
  assert.equal(LEGACY_SUB_TAB.agentMode, "chatIntelligence");
  assert.equal(LEGACY_SUB_TAB.noteRecording, "noteRecording");
});

test("deleted sections and unknown deep links fall back to General", async () => {
  const { buildSettingsNav, resolveSettingsSection } = await load();

  const nav = buildSettingsNav({ isSignedIn: false, hasWorkspace: false, canManageSettings: false });
  // The billing surface is deleted; its deep links land on General.
  assert.equal(resolveSettingsSection("plansBilling", nav), "general");
  assert.equal(resolveSettingsSection("workspaceTeamspaces", nav), "general");
  assert.equal(resolveSettingsSection("noSuchSection", nav), "general");
  assert.equal(resolveSettingsSection(undefined, nav), "general");
});

test("a meeting's refusal opens Speech-to-Text on its Note Recording tab", async () => {
  const nav = await load();
  const { isProviderSettingsTarget } = await import("../../src/helpers/providerHttpErrors.js");

  assert.equal(isProviderSettingsTarget("noteRecording"), true);
  assert.equal(nav.SECTION_ALIASES.noteRecording, "speechToText");
  assert.equal(nav.LEGACY_SUB_TAB.noteRecording, "noteRecording");
});

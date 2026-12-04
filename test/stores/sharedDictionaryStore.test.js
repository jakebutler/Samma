// Local-only fork: the shared dictionary was a team-workspace feature backed
// by the cloud account. The store survives as a shape-compatible shim —
// every shared list is permanently empty and never syncs. These tests pin
// the shim contract its consumers (settingsStore hint publication, the
// dictionary UI) rely on; the workspace/cloud behaviors they replaced are
// deleted with the rest of the cloud-account surface.

const test = require("node:test");
const assert = require("node:assert/strict");

const harness = require("../helpers/harness/browserGlobals.js");

const EMPTY = { space: [], workspace: [] };

const flush = () => new Promise((resolve) => setImmediate(resolve));

async function setup(t) {
  harness.resetBrowserGlobals();
  harness.installBrowserGlobals();
  harness.window.electronAPI = {
    setSharedDictionaryHints: async () => {},
  };

  const { useSharedDictionaryStore } = require("../../src/stores/sharedDictionaryStore.ts");
  const { useSettingsStore } = require("../../src/stores/settingsStore.ts");
  const hints = () => useSettingsStore.getState().sharedDictionaryHints;
  return { useSharedDictionaryStore, useSettingsStore, hints };
}

test("the shim loads nothing, reports unavailable, and never syncs", async (t) => {
  const ctx = await setup(t);
  const store = ctx.useSharedDictionaryStore.getState();
  assert.equal(await store.load("workspace-a", 1), false);
  assert.equal(await store.reload(), false);
  assert.equal(store.snapshot, null);
  assert.equal(store.status, "unavailable");
  assert.equal(store.lastSyncedAt, null);
  assert.equal(store.workspaceId, null);
});

test("no-op transitions change nothing and publish no hints", async (t) => {
  const ctx = await setup(t);
  const store = () => ctx.useSharedDictionaryStore.getState();
  store().handleScopeChange("workspace-a");
  store().resetForAccountChange();
  store().markSynced(3);
  await flush();
  assert.equal(store().workspaceId, null);
  assert.equal(store().generation, 0);
  assert.equal(store().lastSyncedAt, null);
  assert.deepEqual(ctx.hints(), EMPTY);
});

test("requested list selection still works for the dictionary UI", async (t) => {
  const ctx = await setup(t);
  const store = ctx.useSharedDictionaryStore.getState();
  store.setRequestedList("allShared");
  assert.equal(ctx.useSharedDictionaryStore.getState().requestedList, "allShared");
  store.setRequestedList(null);
  assert.equal(ctx.useSharedDictionaryStore.getState().requestedList, null);
});

test("arrival helpers are permanently empty — there is nothing to welcome", async (t) => {
  await setup(t);
  const mod = require("../../src/stores/sharedDictionaryStore.ts");
  assert.equal(mod.takeSharedDictionaryArrival(), null);
  assert.equal(mod.hasWelcomedSharedDictionary("a", "w"), true);
  assert.deepEqual(mod.recordSharedDictionaryArrival({ workspaceId: "w" }), undefined);
});

test("cross-window status keys are still exported for retained consumers", async (t) => {
  await setup(t);
  const mod = require("../../src/stores/sharedDictionaryStore.ts");
  assert.equal(typeof mod.SHARED_DICTIONARY_CAPABILITY_KEY, "string");
  assert.equal(typeof mod.SHARED_DICTIONARY_ACCESS_KEY, "string");
  assert.equal(typeof mod.SHARED_DICTIONARY_PENDING_ARRIVAL_KEY, "string");
});

const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

// Local-only fork: workspaces were a cloud-account concept. The store is a live
// shim (settingsStore, noteStore, meetingRecordingStore and meetingModelRecovery
// still import it) permanently pinned to the personal scope. These tests pin
// that contract — not the deleted multi-workspace behavior.

async function setup(t) {
  installBrowserGlobals(t, { window: {} });
  const vite = await createRendererServer(t, { cachePrefix: "ow-workspace-shim-" });
  const store = await vite.ssrLoadModule("/stores/workspaceStore.ts");
  return store;
}

test("the store boots loaded, empty and in the personal scope", async (t) => {
  const store = await setup(t);
  const state = store.useWorkspaceStore.getState();
  assert.equal(state.activeWorkspaceId, null);
  assert.equal(state.activeWorkspaceProvisional, false);
  assert.equal(state.defaultWorkspaceId, null);
  assert.deepEqual(state.workspaces, []);
  assert.equal(state.loaded, true);
  assert.equal(state.loading, false);
  assert.equal(state.error, false);
  assert.deepEqual(state.members, []);
});

test("switching is a no-op: the personal scope is the only scope", async (t) => {
  const store = await setup(t);
  const { setActiveWorkspaceId, forgetWorkspace, resetForAccountChange } =
    store.useWorkspaceStore.getState();
  setActiveWorkspaceId("workspace-b");
  forgetWorkspace("workspace-b");
  resetForAccountChange();
  assert.equal(store.useWorkspaceStore.getState().activeWorkspaceId, null);
  assert.deepEqual(store.useWorkspaceStore.getState().workspaces, []);
});

test("readActiveWorkspaceId always reads the personal scope", async (t) => {
  const store = await setup(t);
  assert.equal(store.readActiveWorkspaceId(), null);
});

test("adoptActiveWorkspaceChoice and the yield guard are safe no-ops", async (t) => {
  const store = await setup(t);
  assert.doesNotThrow(() => store.adoptActiveWorkspaceChoice("workspace-b"));
  assert.doesNotThrow(() => store.setActiveWorkspaceYieldGuard(() => true));
  assert.equal(store.useWorkspaceStore.getState().activeWorkspaceId, null);
});

test("createWorkspace refuses: workspaces do not exist in the local-only build", async (t) => {
  const store = await setup(t);
  await assert.rejects(
    () => store.useWorkspaceStore.getState().createWorkspace("New team"),
    /Workspaces do not exist in the local-only build\./
  );
});

test("refresh and refreshMembers resolve without changing state", async (t) => {
  const store = await setup(t);
  await store.useWorkspaceStore.getState().refresh({ fresh: true });
  await store.useWorkspaceStore.getState().refreshMembers("workspace-b");
  const state = store.useWorkspaceStore.getState();
  assert.deepEqual(state.workspaces, []);
  assert.deepEqual(state.members, []);
  assert.equal(state.membersWorkspaceId, null);
  assert.equal(state.listAccountId, null);
});

test("scope-publication listeners never fire and unsubscribe cleanly", async (t) => {
  const store = await setup(t);
  let calls = 0;
  const unsubscribe = store.onWorkspaceScopePublished(() => {
    calls += 1;
  });
  assert.equal(typeof unsubscribe, "function");
  unsubscribe();
  assert.equal(calls, 0);
});

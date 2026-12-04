// Local-only fork: managed-enterprise identity was deleted with the
// cloud-account surface. The store survives as a shape-compatible shim that
// resolves every scope to the personal route. These tests pin that contract
// for its callers (chat routing, dictation scopes, the managed-provider
// picker); the managed sign-in, polling, and provider-envelope behaviors
// they replaced are deleted with the rest of the cloud-account surface.

const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

async function loadStore(t, prefix) {
  const vite = await createRendererServer(t, { cachePrefix: `ow-enterprise-shim-${prefix}-` });
  return vite.ssrLoadModule("/stores/enterpriseIdentityStore.ts");
}

test("the store is permanently idle with no account, workspace, or config", async (t) => {
  installBrowserGlobals(t);
  const mod = await loadStore(t, "state");
  const state = mod.useEnterpriseIdentityStore.getState();
  assert.deepEqual(state, {
    status: "idle",
    accountId: null,
    workspaceId: null,
    authGeneration: null,
    config: null,
    clear: state.clear,
  });
  state.clear();
  assert.equal(mod.useEnterpriseIdentityStore.getState().status, "idle");
});

test("there is never a managed refresh to await before use", async (t) => {
  const mod = await loadStore(t, "refresh");
  assert.equal(mod.refreshEnterpriseIdentityForUse(), undefined);
});

test("every scope resolves to the manual, personal route", async (t) => {
  const mod = await loadStore(t, "route");
  for (const scope of ["dictationCleanup", "dictationAgent", "dictationTranslation"]) {
    assert.deepEqual(mod.getManagedScopeResolution(scope, "auto"), { kind: "manual" });
    assert.deepEqual(mod.useManagedScopeResolution(scope, "auto"), { kind: "manual" });
    assert.equal(mod.inferenceRoutingKey(scope), mod.PERSONAL_INFERENCE_ROUTE);
  }
  assert.equal(mod.effectiveSetupMode("auto"), "manual");
});

test("route-currentness only accepts the personal route", async (t) => {
  const mod = await loadStore(t, "current");
  assert.equal(mod.isInferenceRouteCurrent(mod.PERSONAL_INFERENCE_ROUTE, "dictationAgent"), true);
  assert.equal(mod.isInferenceRouteCurrent("workspace-x", "dictationAgent"), false);
  const stillTrue = mod.captureInferenceOwner(["dictationCleanup", "dictationAgent"]);
  assert.equal(stillTrue(), true);
  let fired = 0;
  const unsubscribe = mod.subscribeInferenceRouteChange(() => fired++);
  unsubscribe();
  assert.equal(fired, 0);
});

test("dictation inference scopes are unchanged for retained callers", async (t) => {
  const mod = await loadStore(t, "scopes");
  assert.deepEqual([...mod.DICTATION_INFERENCE_SCOPES], [
    "dictationCleanup",
    "dictationAgent",
    "dictationTranslation",
  ]);
});

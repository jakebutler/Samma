const test = require("node:test");
const assert = require("node:assert/strict");

// Gransper is local-only: the workspace policy manager is a stub that answers
// a permanent "unmanaged, unrestricted" verdict. These tests pin that contract —
// every managed-workspace admission behavior upstream tested is gone with the
// hosted workspace surface.
const {
  createWorkspacePolicyManager,
  isScreenContextBlocked,
} = require("../../src/helpers/workspacePolicyManager");

test("getPolicy always answers unmanaged, even for a validated managed-looking request", async () => {
  const manager = createWorkspacePolicyManager({ getValidatedAccountId: () => "local-account" });
  const snapshot = await manager.getPolicy({
    accountId: "account-a",
    authGeneration: 7,
  });
  assert.deepEqual(snapshot, {
    success: true,
    accountId: "account-a",
    authGeneration: 7,
    managed: false,
    policy: null,
    policyUpdatedAt: null,
    endpointSupported: true,
  });
});

test("getPolicy falls back to the validated-account source when the request is not validated", async () => {
  const manager = createWorkspacePolicyManager({ getValidatedAccountId: () => "local-account" });
  assert.equal((await manager.getPolicy()).accountId, "local-account");
  const bare = createWorkspacePolicyManager();
  assert.equal((await bare.getPolicy()).accountId, null);
  assert.equal((await bare.getPolicy()).managed, false);
});

test("heldPolicy is always null and no account was ever managed", () => {
  const manager = createWorkspacePolicyManager();
  assert.equal(manager.heldPolicy(), null);
  assert.equal(manager.accountWasManaged(), false);
});

test("only an unresolvable policy blocks screen context capture", () => {
  assert.equal(
    isScreenContextBlocked({ success: false, status: "loading", code: "POLICY_UNRESOLVABLE" }),
    true
  );
  assert.equal(isScreenContextBlocked({ success: true, managed: false, policy: null }), false);
  assert.equal(isScreenContextBlocked(null), false);
  assert.equal(isScreenContextBlocked({ status: "error" }), false);
});

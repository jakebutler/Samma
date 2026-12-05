// Gransper is local-only: no hosted workspace can restrict this device.
// The policy gate's workspace source answers a permanent "unmanaged, unrestricted"
// verdict so the effective-policy machinery (device policy, local-model gate) keeps
// working unchanged without a cloud workspace service behind it.

function isValidatedAccount(identity) {
  return Boolean(identity?.accountId) && Number.isInteger(identity?.authGeneration);
}

function createWorkspacePolicyManager({ getValidatedAccountId } = {}) {
  return {
    // Nothing is ever held: no prior workspace verdict exists to fail closed on.
    heldPolicy: () => null,
    // The verdict every consumer understands as "no workspace policy applies".
    // Callers fence with expectedAuthGeneration (the original stamped the token
    // store's generation here) — echoing it back is what makes the snapshot
    // current for the identity that asked.
    getPolicy: async (request = {}) => ({
      success: true,
      accountId: isValidatedAccount(request)
        ? request.accountId
        : (getValidatedAccountId?.() ?? null),
      // No hosted workspace ever stamped a generation in Gransper. Leave it
      // undefined rather than null: the gate treats any defined, mismatched
      // authGeneration as a stale credential's answer and discards the verdict.
      authGeneration: request.expectedAuthGeneration ?? request.authGeneration,
      managed: false,
      policy: null,
      policyUpdatedAt: null,
      endpointSupported: true,
    }),
    // No account was ever managed by a hosted workspace in Gransper.
    accountWasManaged: () => false,
  };
}

// Same judgment as upstream: an unresolvable policy blocks screen context
// capture. The managed-disabled branch can no longer occur, but the shape
// check keeps the guard honest if a restricted snapshot shape ever returns.
function isScreenContextBlocked(snapshot) {
  return snapshot?.code === "POLICY_UNRESOLVABLE";
}

module.exports = { createWorkspacePolicyManager, isScreenContextBlocked };

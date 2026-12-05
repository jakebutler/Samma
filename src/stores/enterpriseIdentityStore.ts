// Local-only fork: managed-enterprise identity was deleted with the cloud-account
// surface. This module keeps the exported shapes its callers rely on, resolving
// every scope to the personal route — no managed provider exists to defer to.
import { create } from "zustand";
import type { InferenceScope } from "../config/inferenceScopes";
import type {
  EnterpriseSetupMode,
  ManagedEnterpriseRequestContext,
  ManagedEnterpriseScope,
  ManagedEnterpriseScopeResolution,
} from "../types/enterpriseIdentity";

export type { EnterpriseSetupMode };

interface EnterpriseIdentityState {
  status: "idle";
  accountId: null;
  workspaceId: null;
  authGeneration: null;
  config: null;
  clear: () => void;
}

export const useEnterpriseIdentityStore = create<EnterpriseIdentityState>(() => ({
  status: "idle",
  accountId: null,
  workspaceId: null,
  authGeneration: null,
  config: null,
  clear: () => {},
}));

/** No managed config exists, so there is never a refresh to await before use. */
export function refreshEnterpriseIdentityForUse(): Promise<void> | undefined {
  return undefined;
}

export function setManagedAnthropicModel(_requestedScope: InferenceScope, _model: string): void {
  // Managed Anthropic routing no longer exists; the model choice is a no-op.
}

export function effectiveSetupMode(_setupMode: EnterpriseSetupMode): EnterpriseSetupMode {
  return "manual";
}

function manualResolution(): ManagedEnterpriseScopeResolution {
  return { kind: "manual" };
}

/** Imperative reads (services, stores). Components should use useManagedScopeResolution. */
export function getManagedScopeResolution(
  _scope: ManagedEnterpriseScope,
  _setupMode: EnterpriseSetupMode,
  _operation?: "batch" | "realtime"
): ManagedEnterpriseScopeResolution {
  return manualResolution();
}

/** Subscribes to the managed config so the UI re-renders when an administrator changes it. */
export function useManagedScopeResolution(
  _scope: ManagedEnterpriseScope,
  _setupMode: EnterpriseSetupMode,
  _operation?: "batch" | "realtime"
): ManagedEnterpriseScopeResolution {
  return manualResolution();
}

export const PERSONAL_INFERENCE_ROUTE = "personal";

/** What a dictation can send for text inference: cleanup, a command or selection edit, translation. */
export const DICTATION_INFERENCE_SCOPES: readonly InferenceScope[] = [
  "dictationCleanup",
  "dictationAgent",
  "dictationTranslation",
];

export function inferenceRoutingKey(
  _scope: InferenceScope,
  _state?: unknown,
  _setupMode?: EnterpriseSetupMode
): string {
  return PERSONAL_INFERENCE_ROUTE;
}

/**
 * Captures the routes of the scopes some work will use. Routes are always the
 * personal route in this fork, so the check can only stay true.
 */
export function captureInferenceOwner(
  _scopes: InferenceScope | readonly InferenceScope[]
): () => boolean {
  return () => true;
}

/**
 * Whether work started on `route` may still run: only the personal route exists.
 */
export function isInferenceRouteCurrent(
  route: string,
  _scope: InferenceScope,
  _sourceWorkspaceId?: string | null
): boolean {
  return route === PERSONAL_INFERENCE_ROUTE;
}

/** No managed route exists to leave, so this never fires. */
export function subscribeInferenceRouteChange(
  _listener: () => void,
  _scopes?: InferenceScope | readonly InferenceScope[]
): () => void {
  return () => {};
}

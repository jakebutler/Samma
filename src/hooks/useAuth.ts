import { useSyncExternalStore } from "react";
import { usePolicyStore } from "../stores/policyStore";
import type { OfflineAccountProfile } from "../lib/offlineAccountProfile";

/**
 * Auth is gone in the Gransper hard fork: the app is local-only. Every consumer
 * keeps its shape and sees the signed-out, loaded, local-only presentation, the
 * same one the policy store's localOnly mode presented before the fork.
 */
export interface UseAuthResult {
  isSignedIn: boolean;
  isGracePeriodOnly: boolean;
  isLoaded: boolean;
  session: null;
  user: OfflineAccountProfile | null;
  isOfflineAccount: boolean;
  refetch: () => Promise<unknown>;
}

export function useAuth(): UseAuthResult {
  // Subscribing keeps this a live store consumer so components re-render on the
  // (never-changing) local-only state the same way they did on session events.
  useSyncExternalStore(
    (listener) => usePolicyStore.subscribe?.(listener) ?? (() => {}),
    () => usePolicyStore.getState().localOnly === true,
    () => false
  );

  return {
    isSignedIn: false,
    isGracePeriodOnly: false,
    isLoaded: true,
    session: null,
    user: null,
    isOfflineAccount: false,
    refetch: async () => null,
  };
}

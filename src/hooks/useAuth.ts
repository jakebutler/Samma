import type { OfflineAccountProfile } from "../lib/offlineAccountProfile";

/** Local profile state for surfaces that still consume the account-shaped interface. */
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

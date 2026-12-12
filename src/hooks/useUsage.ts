import type { UsageState, StoreBilling } from "../lib/usageStore";

export interface UseUsageResult {
  /** Entitlement is only known when this is `"success"`. Gate billing UI on it. */
  status: UsageState["status"];
  isRefreshing: boolean;
  isRetrying: boolean;
  error: string | null;
  retry: () => Promise<void>;
  refetch: () => Promise<void>;
  /**
   * Personal desktop builds have no paid plans; cloud usage may still report a
   * free tier but product gates stay open.
   */
  hasPaidAccess: boolean;
  hasPaidAccessOptimistic: boolean;
  plan: string;
  subscriptionStatus: string | null;
  isPastDue: boolean;
  wordsUsed: number;
  wordsRemaining: number;
  limit: number;
  isSubscribed: boolean;
  isPersonallySubscribed: boolean;
  /** Set when the plan was bought in the mobile app; manage it in the store, never through Stripe. */
  storeBilling: StoreBilling | null;
  entitledWorkspaceIds: string[];
  isTrial: boolean;
  trialDaysLeft: number | null;
  currentPeriodEnd: string | null;
  billingInterval: "monthly" | "annual" | null;
  isOverLimit: boolean;
  isApproachingLimit: boolean;
  resetAt: string | null;
}

export function useUsage(): UseUsageResult | null {
  return null;
}

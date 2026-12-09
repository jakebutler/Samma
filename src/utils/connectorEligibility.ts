import type { UsageState } from "../lib/usageStore";

/** Personal desktop builds do not gate connectors on a personal subscription. */
export function hasConnectorPlan(usage: UsageState, _isSubscribedFlag: boolean): boolean {
  if (usage.accountId) return true;
  return false;
}

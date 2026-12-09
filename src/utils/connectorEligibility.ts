import type { UsageState } from "../lib/usageStore";

/**
 * Personal desktop builds do not gate connectors on a personal subscription.
 * Callers still require sign-in (see useConnectorAccess / chatTurnEngine).
 */
export function hasConnectorPlan(_usage: UsageState, _isSubscribedFlag: boolean): boolean {
  return true;
}

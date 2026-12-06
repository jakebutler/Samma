// The renderer's read of the premium-usage meters (Phase 4c). The main
// process owns the 5-minute TTL cache, so this hook just asks once per
// mount (and whenever the visible provider set changes) and reports the
// result verbatim — including failures, which the UI renders as
// "unavailable" without breaking the picker.

import { useEffect, useState } from "react";
import type {
  PremiumProviderId,
} from "../helpers/meetingPremiumPicker";
import type {
  PremiumProviderUsageResult,
} from "../helpers/meetingPremiumUsageTypes";

export type PremiumUsageByProvider = Partial<Record<PremiumProviderId, PremiumProviderUsageResult>>;

export interface PremiumUsageState {
  usage: PremiumUsageByProvider;
  /** False until every visible provider's ask has settled (success or
   * failure alike) — the meter holds its loading shape until then. */
  ready: boolean;
}

/**
 * Asks main for each visible provider's meter. `providers` is the key-gated
 * visible set (resolvePremiumPickerOptions / the settings section's key
 * checks) — a provider never in the list is never fetched, and its meter
 * never renders (same hidden-not-disabled discipline as the picker).
 */
export const usePremiumUsage = (providers: PremiumProviderId[]): PremiumUsageState => {
  const [state, setState] = useState<PremiumUsageState>({
    usage: {},
    ready: false,
  });
  // Identity-stable key: the caller's array is rebuilt every render.
  const providerKey = providers.join("|");

  useEffect(() => {
    const visible = providerKey.split("|").filter(Boolean) as PremiumProviderId[];
    if (!visible.length) {
      setState({ usage: {}, ready: true });
      return;
    }
    let stale = false;
    void Promise.all(
      visible.map(async (provider) => {
        // A missing or throwing bridge reads as a failed meter, never as an
        // eternal spinner: the call happens inside the chain, so even a
        // synchronous throw is a rejection the .catch turns into a failure
        // result. The picker stays functional either way.
        const result = await Promise.resolve()
          .then(() => window.electronAPI?.getPremiumProviderUsage?.(provider))
          .catch(() => undefined);
        return [
          provider,
          result ?? { status: "failed" as const, provider, reason: "unavailable" as const },
        ] as const;
      })
    ).then((entries) => {
      if (stale) return;
      const next: PremiumUsageByProvider = {};
      for (const [provider, result] of entries) next[provider] = result;
      setState({ usage: next, ready: true });
    });
    return () => {
      stale = true;
    };
  }, [providerKey]);

  return state;
};

import type { ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { premiumUsageI18n } from "../helpers/meetingPremiumUsageFormat";
import { ASSEMBLYAI_USAGE_ALLOWANCE_SECONDS } from "../helpers/meetingPremiumUsageConstants";
import type { PremiumProviderUsageResult } from "../helpers/meetingPremiumUsageTypes";

interface PremiumUsageMeterProps {
  result: PremiumProviderUsageResult | undefined;
  /** False while the meter read is still in flight; the layout holds. */
  loaded: boolean;
  className?: string;
}

/**
 * The one-line usage meter a keyed premium provider renders (Phase 4c):
 * AssemblyAI hours used / left of the free tier, Scribe credits used of the
 * plan limit. Four states: loading (a placeholder dash, same shape), a
 * successful read (the meter line), a failed read ("unavailable" — the
 * meter degrades, the picker never does), and nothing for a provider the
 * caller never passed. Key values never reach this component; only counts.
 */
export function PremiumUsageMeter({
  result,
  loaded,
  className = "text-[11px] text-muted-foreground",
}: PremiumUsageMeterProps): ReactElement | null {
  const { t } = useTranslation();
  if (!loaded) return <span className={className}>…</span>;
  if (!result) return null;
  if (result.status === "failed") {
    return (
      <span className={className}>{t(`meetingPremium.usage.unavailable.${result.reason}`)}</span>
    );
  }
  const line = premiumUsageI18n(result, ASSEMBLYAI_USAGE_ALLOWANCE_SECONDS);
  if (!line) return null;
  return (
    <span className={className} data-meeting-region="premium-usage">
      {t(line.key, line.values)}
    </span>
  );
}

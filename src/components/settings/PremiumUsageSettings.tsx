import type { ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { KeyRound } from "../icons";
import { PremiumUsageMeter } from "../PremiumUsageMeter";
import { usePremiumUsage } from "../../hooks/usePremiumUsage";
import type { PremiumUsageState } from "../../hooks/usePremiumUsage";
import {
  PREMIUM_PROVIDER_IDS,
  type PremiumProviderId,
} from "../../helpers/meetingPremiumPicker";
import { useSettingsStore } from "../../stores/settingsStore";

interface PremiumProviderRowProps {
  id: PremiumProviderId;
  hasKey: boolean;
  usage: PremiumUsageState;
}

/** One provider's settings row: key status plus its usage meter line. */
function PremiumProviderRow({ id, hasKey, usage }: PremiumProviderRowProps): ReactElement {
  const { t } = useTranslation();
  return (
    <div
      className="flex items-center justify-between gap-4 text-sm"
      data-meeting-region={`premium-usage-row-${id}`}
    >
      <span className="flex items-center gap-2 text-foreground">
        <KeyRound className="size-3.5 text-muted-foreground" />
        {t(`meetingPremium.providers.${id}`)}
      </span>
      <span className="flex items-center gap-2">
        <span className={`text-xs ${hasKey ? "text-muted-foreground" : "text-destructive"}`}>
          {hasKey ? t("meetingPremium.usage.keySaved") : t("meetingPremium.usage.noKey")}
        </span>
        {hasKey && <PremiumUsageMeter result={usage.usage[id]} loaded={usage.ready} />}
      </span>
    </div>
  );
}

/**
 * The Phase 4c settings section for the premium batch providers: one row per
 * provider with its key status and usage meter. A provider without a key
 * shows "no key" (its meter has nothing to read); the meter line degrades
 * to "unavailable" on a failed read and never blocks the section.
 */
export function PremiumUsageSettings(): ReactElement | null {
  const { t } = useTranslation();
  const hasAssemblyAIKey = useSettingsStore((state) => Boolean(state.assemblyaiApiKey));
  const hasElevenLabsKey = useSettingsStore((state) => Boolean(state.elevenlabsApiKey));
  const visible = PREMIUM_PROVIDER_IDS.filter((id) =>
    id === "assemblyai" ? hasAssemblyAIKey : hasElevenLabsKey
  );
  const usage = usePremiumUsage(visible);

  if (!visible.length) return null;

  return (
    <div className="space-y-2" data-meeting-region="premium-usage-section">
      <p className="text-xs font-medium text-muted-foreground">
        {t("meetingPremium.usage.sectionTitle")}
      </p>
      {visible.map((id) => (
        <PremiumProviderRow
          key={id}
          id={id}
          hasKey={id === "assemblyai" ? hasAssemblyAIKey : hasElevenLabsKey}
          usage={usage}
        />
      ))}
    </div>
  );
}

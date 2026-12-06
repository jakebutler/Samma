// Pure gating for the Phase 4b premium-provider picker (spec: premium cloud
// STT is opt-in per meeting, never a default). Key presence decides what the
// picker offers; per the build spec an option without its key is hidden, not
// disabled, and with no keys at all the whole control is hidden. Unit-tested
// in test/helpers/meetingPremiumPicker.test.js; the overlay and note view
// apply these verdicts to their own key-presence sources.

export type PremiumProviderId = "assemblyai" | "scribe";

export interface PremiumPickerGatedOption {
  id: PremiumProviderId;
  /** i18n key for the display label; callers translate it. */
  labelKey: string;
}

export interface PremiumPickerShape {
  /** False when no provider has a key: the picker renders nothing. */
  visible: boolean;
  options: PremiumPickerGatedOption[];
  /** The preselected choice among the gated options, or "off". */
  defaultProvider: PremiumProviderId | "off";
}

/** The premium batch providers, in picker display order (AssemblyAI first). */
export const PREMIUM_PROVIDER_IDS: PremiumProviderId[] = ["assemblyai", "scribe"];

const PROVIDER_LABEL_KEYS: Record<PremiumProviderId, string> = {
  assemblyai: "meetingPremium.providers.assemblyai",
  scribe: "meetingPremium.providers.scribe",
};

/**
 * Key presence → the picker's shape. `hasAssemblyAIKey` / `hasElevenLabsKey`
 * are booleans — key values never cross into the picker, only the fact that
 * one is saved.
 */
export const resolvePremiumPickerOptions = ({
  hasAssemblyAIKey,
  hasElevenLabsKey,
}: {
  hasAssemblyAIKey: boolean;
  hasElevenLabsKey: boolean;
}): PremiumPickerShape => {
  const options: PremiumPickerGatedOption[] = [];
  if (hasAssemblyAIKey) {
    options.push({ id: "assemblyai", labelKey: PROVIDER_LABEL_KEYS.assemblyai });
  }
  if (hasElevenLabsKey) {
    options.push({ id: "scribe", labelKey: PROVIDER_LABEL_KEYS.scribe });
  }
  // Preselect AssemblyAI when it is on offer (build spec: AssemblyAI preselected
  // when its key exists); otherwise the only choice available preselects itself.
  const defaultProvider = options.some((option) => option.id === "assemblyai")
    ? "assemblyai"
    : (options[0]?.id ?? "off");
  return { visible: options.length > 0, options, defaultProvider };
};

/**
 * A stored choice → the choice still on offer. A key deleted after the choice
 * was made must not leave a premium provider armed that no longer has a key
 * (main refuses such a run at stop; the picker should not offer it either).
 * Anything unrecognizable snaps to "off".
 */
export const snapPremiumProviderChoice = (
  choice: unknown,
  {
    hasAssemblyAIKey,
    hasElevenLabsKey,
  }: {
    hasAssemblyAIKey: boolean;
    hasElevenLabsKey: boolean;
  }
): PremiumProviderId | "off" => {
  if (choice === "assemblyai") return hasAssemblyAIKey ? choice : "off";
  if (choice === "scribe") return hasElevenLabsKey ? choice : "off";
  return "off";
};

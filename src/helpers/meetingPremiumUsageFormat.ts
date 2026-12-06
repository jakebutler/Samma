// Pure number shaping for the Phase 4c premium-usage meters: a usage read →
// the interpolation values the settings section and the overlay picker pass
// through t() (meetingPremium.usage.* keys). UI components never format
// inline, so both surfaces can't drift; unit-tested in
// test/helpers/meetingPremiumUsageFormat.test.js.

import type { PremiumProviderUsageResult } from "./meetingPremiumUsageTypes";

const roundToOneDecimal = (value: number): string => value.toFixed(1);

/**
 * AssemblyAI's meter parts, in hours: used this month and left of the free
 * tier's pre-recorded allowance. Billing prorates to the second; the meter
 * speaks hours because that is what the allowance is denominated in.
 */
export const assemblyAiUsageParts = (
  monthSeconds: number,
  allowanceSeconds: number
): { hoursUsed: string; hoursLeft: string } => ({
  hoursUsed: roundToOneDecimal(monthSeconds / 3600),
  hoursLeft: roundToOneDecimal(Math.max(0, (allowanceSeconds - monthSeconds) / 3600)),
});

/** Thousands stay compact: 12345 → "12.3k", 999 → "999". */
const compactCount = (value: number, decimals = 1): string =>
  value >= 1000 ? `${(value / 1000).toFixed(decimals)}k` : value.toString();

/**
 * Scribe's meter parts, in account credits (characters): used, the plan
 * limit, and what remains of it.
 */
export const scribeUsageParts = (
  characterCount: number,
  characterLimit: number
): { used: string; limit: string; left: string } => ({
  used: compactCount(characterCount),
  limit: compactCount(characterLimit, 0),
  left: compactCount(Math.max(0, characterLimit - characterCount), 1),
});

/**
 * A meter read → the i18n key and its values, or null when the read failed
 * (the components render their own "unavailable" state for that). A
 * zero-sum month still formats — the meter saying "0 of N" earned its place.
 */
export const premiumUsageI18n = (
  result: PremiumProviderUsageResult,
  allowanceSeconds: number
): { key: string; values: Record<string, string> } | null => {
  if (result.status !== "ok") return null;
  if (result.usage.kind === "assemblyai") {
    return {
      key: "meetingPremium.usage.assemblyai",
      values: assemblyAiUsageParts(result.usage.monthSeconds, allowanceSeconds),
    };
  }
  return {
    key: "meetingPremium.usage.scribe",
    values: scribeUsageParts(result.usage.characterCount, result.usage.characterLimit),
  };
};

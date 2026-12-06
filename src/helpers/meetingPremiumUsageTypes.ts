// Shared types for the Phase 4c premium-usage meters. The meter read itself
// lives in main (src/helpers/meetingPremiumUsage.js, which needs electron);
// this module is renderer-safe so the overlay picker and settings import the
// same shapes without pulling the main-process file in.

import type { PremiumProviderId } from "./meetingPremiumPicker";

/** Why a meter read has no number, phrased for the UI (i18n keys in meetingPremium.usage). */
export type PremiumUsageFailureReason =
  "key_missing" | "auth_failed" | "rate_limited" | "unavailable";

/**
 * AssemblyAI's meter: seconds of completed batch audio this month (its
 * billing basis, prorated to the second) against the free tier's
 * pre-recorded allowance.
 */
export interface AssemblyAiUsage {
  kind: "assemblyai";
  monthSeconds: number;
  transcriptCount: number;
}

/** Scribe's meter: account credits used vs the plan limit, in characters. */
export interface ScribeUsage {
  kind: "scribe";
  characterCount: number;
  characterLimit: number;
  /** Unix seconds the count resets, when the account reports one. */
  resetUnix: number | null;
}

export type PremiumProviderUsage = AssemblyAiUsage | ScribeUsage;

// String discriminant on purpose: with the repo's strictNullChecks off,
// TypeScript collapses boolean literal types into `boolean`, so an
// `ok: true / ok: false` union would not discriminate (`.reason` becomes
// unreachable on the failure arm).
export type PremiumProviderUsageResult =
  | { status: "ok"; provider: PremiumProviderId; usage: PremiumProviderUsage }
  | { status: "failed"; provider: PremiumProviderId; reason: PremiumUsageFailureReason };

// Renderer-safe constants for the Phase 4c premium-usage meters. The main
// process reads this through require(esm) (the providerHttpErrors pattern),
// so the meter's allowance is defined in exactly one place.

// The AssemblyAI free tier's pre-recorded allowance — what the meeting
// overlay's meter shows remaining. Batch billing prorates to the second,
// so seconds is the honest unit.
export const ASSEMBLYAI_USAGE_ALLOWANCE_SECONDS = 185 * 60 * 60;

// How long a successful meter read is reused before the next ask reaches
// the provider: the overlay asks per notification, settings on mount.
export const PREMIUM_USAGE_TTL_MS = 5 * 60 * 1000;

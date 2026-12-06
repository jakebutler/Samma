const test = require("node:test");
const assert = require("node:assert/strict");

const {
  assemblyAiUsageParts,
  scribeUsageParts,
  premiumUsageI18n,
} = require("../../src/helpers/meetingPremiumUsageFormat.ts");

// The AssemblyAI free tier's pre-recorded allowance (the shared constant's
// value, restated here so a changed constant fails loudly here).
const ALLOWANCE_SECONDS = 185 * 60 * 60;

test("assemblyAiUsageParts speaks hours, one decimal, clamped at zero", () => {
  assert.deepEqual(assemblyAiUsageParts(3600, ALLOWANCE_SECONDS), {
    hoursUsed: "1.0",
    hoursLeft: "184.0",
  });
  // Over the allowance: "left" never goes negative.
  assert.deepEqual(assemblyAiUsageParts(ALLOWANCE_SECONDS + 1800, ALLOWANCE_SECONDS), {
    hoursUsed: "185.5",
    hoursLeft: "0.0",
  });
  assert.deepEqual(assemblyAiUsageParts(0, ALLOWANCE_SECONDS), {
    hoursUsed: "0.0",
    hoursLeft: "185.0",
  });
});

test("scribeUsageParts compacts credit counts", () => {
  assert.deepEqual(scribeUsageParts(12345, 100000), { used: "12.3k", limit: "100k", left: "87.7k" });
  assert.deepEqual(scribeUsageParts(999, 1000), { used: "999", limit: "1k", left: "1" });
  assert.deepEqual(scribeUsageParts(0, 10000), { used: "0", limit: "10k", left: "10.0k" });
});

test("premiumUsageI18n picks the provider key and interpolates its values", () => {
  const assemblyai = premiumUsageI18n(
    { status: "ok", provider: "assemblyai", usage: { kind: "assemblyai", monthSeconds: 3600, transcriptCount: 1 } },
    ALLOWANCE_SECONDS
  );
  assert.equal(assemblyai.key, "meetingPremium.usage.assemblyai");
  assert.deepEqual(assemblyai.values, { hoursUsed: "1.0", hoursLeft: "184.0" });

  const scribe = premiumUsageI18n(
    { status: "ok", provider: "scribe", usage: { kind: "scribe", characterCount: 2500, characterLimit: 100000, resetUnix: null } },
    ALLOWANCE_SECONDS
  );
  assert.equal(scribe.key, "meetingPremium.usage.scribe");
  assert.deepEqual(scribe.values, { used: "2.5k", limit: "100k", left: "97.5k" });
});

test("premiumUsageI18n returns null for a failed read — the component renders its own state", () => {
  assert.equal(
    premiumUsageI18n({ status: "failed", provider: "scribe", reason: "unavailable" }, ALLOWANCE_SECONDS),
    null
  );
});

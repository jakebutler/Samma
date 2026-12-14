const test = require("node:test");
const assert = require("node:assert/strict");

const { voiceSamplesEnabled, historyEnabled } = require("../../src/helpers/sync/policy");

function binding(policy, backend = {}) {
  return { policy: JSON.stringify(policy), backend: JSON.stringify(backend) };
}

test("syncVoiceSamples is off unless the key is exactly true, and cloud stays off", () => {
  assert.equal(voiceSamplesEnabled(binding({})), false);
  assert.equal(voiceSamplesEnabled(binding({ syncVoiceSamples: false })), false);
  assert.equal(voiceSamplesEnabled(binding({ dictation_history: true })), false);
  assert.equal(voiceSamplesEnabled(binding({ syncVoiceSamples: true })), true);
  assert.equal(voiceSamplesEnabled(binding({ syncVoiceSamples: true }, { mode: "own" })), true);
  assert.equal(voiceSamplesEnabled(binding({ syncVoiceSamples: true }, { mode: "cloud" })), false);
  assert.equal(voiceSamplesEnabled(null), false);
  assert.equal(historyEnabled(binding({})), true);
  assert.equal(historyEnabled(binding({ dictation_history: false })), false);
});

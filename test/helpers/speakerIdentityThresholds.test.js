const test = require("node:test");
const assert = require("node:assert/strict");

const {
  MODE,
  COHERENT_CORE_MIN_SIM,
  OVER_CAP_PROMOTION_MIN_SCORE,
  SAME_CONTACT_CONFIRM_MIN_LEAD,
  SWEEP_AUTO_MIN_SCORE,
  SWEEP_AUTO_MIN_LEAD,
  gateOverCapPromotion,
  gateSameContact,
  gateSweepAutoMove,
} = require("../../src/helpers/speakerIdentityThresholds");

test("thresholds stay conservative until the harness records measurements", () => {
  assert.equal(MODE, "conservative");
  assert.equal(typeof COHERENT_CORE_MIN_SIM, "number");
  assert.equal(typeof OVER_CAP_PROMOTION_MIN_SCORE, "number");
  assert.equal(typeof SAME_CONTACT_CONFIRM_MIN_LEAD, "number");
  assert.equal(typeof SWEEP_AUTO_MIN_SCORE, "number");
  assert.equal(typeof SWEEP_AUTO_MIN_LEAD, "number");
  assert.equal(gateOverCapPromotion(0.99), "hold");
  assert.equal(gateSameContact(0.5), "offer");
  assert.equal(gateSweepAutoMove(0.99, 0.5), "offer");
});

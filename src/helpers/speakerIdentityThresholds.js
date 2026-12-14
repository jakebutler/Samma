// Speaker-identity decision thresholds (#83).
//
// Budget (#78), ledger match (#76) and correction sweep (#79) import this
// module. ADR 0013 holds extra voices until a measured over-cap bar exists.
// The household and shared-room harness (docs/eval-harness.md,
// `npm run eval:speaker-identity`) is what may later record those numbers.
//
// MODE stays "conservative" until that harness has recorded results.
// Conservative: over-cap voices stay held, sweep stays offer-only, and a
// same-contact match is offered rather than confirmed.

const MODE = "conservative";

// A voice above the invite floor is promoted only in measured mode, and only
// when its score clears this bar. Conservative never promotes.
const OVER_CAP_PROMOTION_MIN_SCORE = 0.85;

// Same-contact confirm (#76). Confirm needs this lead over the next person
// on that contact. Conservative offers instead.
const SAME_CONTACT_CONFIRM_MIN_LEAD = 0.12;

// Samples in one person's coherent core are at least this cosine to each
// other. The ledger (#76) is what applies it.
const COHERENT_CORE_MIN_SIM = 0.72;

// Sweep auto-move (#79). Needs both a score and a lead over the line's
// current voice. Conservative never auto-moves.
const SWEEP_AUTO_MIN_SCORE = 0.88;
const SWEEP_AUTO_MIN_LEAD = 0.15;

const CONSERVATIVE = MODE === "conservative";

function allowOverCapPromotion() {
  return !CONSERVATIVE;
}

function allowSameContactConfirm() {
  return !CONSERVATIVE;
}

function allowSweepAutoMove() {
  return !CONSERVATIVE;
}

// "hold" or "promote". Conservative is always "hold".
function gateOverCapPromotion(score) {
  if (!allowOverCapPromotion()) return "hold";
  return score >= OVER_CAP_PROMOTION_MIN_SCORE ? "promote" : "hold";
}

// "offer" or "confirm". Conservative is always "offer".
function gateSameContact(lead) {
  if (!allowSameContactConfirm()) return "offer";
  return lead >= SAME_CONTACT_CONFIRM_MIN_LEAD ? "confirm" : "offer";
}

// "offer" or "auto". Conservative is always "offer".
function gateSweepAutoMove(score, lead) {
  if (!allowSweepAutoMove()) return "offer";
  return score >= SWEEP_AUTO_MIN_SCORE && lead >= SWEEP_AUTO_MIN_LEAD ? "auto" : "offer";
}

module.exports = {
  MODE,
  CONSERVATIVE,
  OVER_CAP_PROMOTION_MIN_SCORE,
  SAME_CONTACT_CONFIRM_MIN_LEAD,
  COHERENT_CORE_MIN_SIM,
  SWEEP_AUTO_MIN_SCORE,
  SWEEP_AUTO_MIN_LEAD,
  allowOverCapPromotion,
  allowSameContactConfirm,
  allowSweepAutoMove,
  gateOverCapPromotion,
  gateSameContact,
  gateSweepAutoMove,
};

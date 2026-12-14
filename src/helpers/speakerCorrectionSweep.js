// Correction sweep (#79). Pure: it never receives a ledger, a database, or a
// write handle, and it never returns sample operations. Auto-moves and
// accepted offers change transcript labels only.
//
// The sweep scores other lines on this note by voice. It does not look at
// email, so a shared invite address cannot move every line under that
// address. `user-line` locks stay put. `user-label` locks, inherited from a
// whole-voice rename, may move.
//
// Until #83 records a measured lead, gateSweepAutoMove is offer-only.

const { PROFILE_SUGGESTION_SIMILARITY } = require("./diarizationPolicy");
const { cosineSimilarity } = require("./voiceLedger");
const { gateSweepAutoMove } = require("./speakerIdentityThresholds");

function planCorrectionSweep({
  lines = [],
  correctedEmbedding = null,
  similarity = cosineSimilarity,
} = {}) {
  const corrected = correctedEmbedding;
  const moves = [];
  if (!corrected || corrected.length === 0) {
    return { moves, writesLedger: false };
  }
  for (const line of lines) {
    if (!line?.segmentId) continue;
    if (line.lockKind === "user-line") continue;
    // The recorder's own mic and "you" lines are not other people.
    if (line.recorder === true || line.self === true || line.source === "mic") continue;
    if (line.speaker != null && String(line.speaker).toLowerCase() === "you") continue;
    const embedding = line.embedding;
    if (!embedding || embedding.length === 0) continue;
    const score = similarity(embedding, corrected);
    if (!(score >= PROFILE_SUGGESTION_SIMILARITY)) continue;
    const currentScore = line.currentEmbedding?.length
      ? similarity(embedding, line.currentEmbedding)
      : 0;
    const lead = score - currentScore;
    // A line closer to the voice it already has is not an offer.
    if (!(lead > 0)) continue;
    moves.push({
      segmentId: line.segmentId,
      tier: gateSweepAutoMove(score, lead),
      score,
      lead,
    });
  }
  return { moves, writesLedger: false };
}

module.exports = { planCorrectionSweep };

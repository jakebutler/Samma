// Diarization Error Rate (DER) scoring on a discretized time grid (pure functions).
//
// Conventions (documented in docs/eval-harness.md):
// - Time is discretized into fixed frames (default 10 ms, same order as NIST
//   dscore). Each frame contributes speaker-time for every reference speaker
//   active in it, so overlapping reference regions count once per speaker.
// - Scored region: the full file duration minus frames within the collar
//   (default 0.25 s) of any reference turn boundary. Collar frames are removed
//   from both numerator and denominator for every metric.
// - Hypothesis speaker labels are mapped onto reference labels by the optimal
//   permutation (exact search up to 6 hypothesis speakers, greedy above that).
// - DER = (false alarm + missed + speaker confusion) / scored reference time.
//   In overlap frames each reference speaker is scored separately against the
//   (normally single) hypothesis speaker.

const DEFAULT_COLLAR_SEC = 0.25;
const DEFAULT_FRAME_SEC = 0.01;
// Factorial search above this size is impractical; fall back to greedy mapping.
const MAX_EXACT_MAPPING_SPEAKERS = 6;

/**
 * @typedef {{ start: number, end: number, speaker: string }} Turn
 */

/**
 * @typedef {Object} DerResult
 * @property {number} der
 * @property {number} falseAlarmSec
 * @property {number} missedSec
 * @property {number} confusionSec
 * @property {number} correctSec
 * @property {number} scoredSec total scored reference speaker-time (denominator)
 */

/**
 * @param {Turn[]} turns
 * @returns {string[]}
 */
function uniqueSpeakers(turns) {
  return [...new Set(turns.map((t) => t.speaker))].sort();
}

/**
 * Greedy assignment: repeatedly pair the hypothesis speaker with the reference
 * speaker sharing the most scored time.
 *
 * @param {string[]} hypSpeakers
 * @param {string[]} refSpeakers
 * @param {(hyp: string, ref: string) => number} overlapTimeSec
 * @returns {Map<string, string>}
 */
function greedyMapping(hypSpeakers, refSpeakers, overlapTimeSec) {
  /** @type {Map<string, string>} */
  const mapping = new Map();
  const usedRef = new Set();
  const pairs = [];
  for (const hyp of hypSpeakers) {
    for (const ref of refSpeakers) {
      pairs.push({ hyp, ref, time: overlapTimeSec(hyp, ref) });
    }
  }
  pairs.sort((a, b) => b.time - a.time);
  for (const pair of pairs) {
    if (mapping.has(pair.hyp) || usedRef.has(pair.ref)) continue;
    mapping.set(pair.hyp, pair.ref);
    usedRef.add(pair.ref);
  }
  return mapping;
}

/**
 * @param {Turn[]} refTurns
 * @param {Turn[]} hypTurns
 * @param {number} durationSec
 * @param {number} frameSec
 * @param {number} collarSec
 * @returns {{ refByFrame: string[][], hypByFrame: string[][], boundaries: boolean[] }}
 */
function buildFrames(refTurns, hypTurns, durationSec, frameSec, collarSec) {
  const frameCount = Math.max(1, Math.ceil(durationSec / frameSec));
  /** @type {string[][]} */
  const refByFrame = Array.from({ length: frameCount }, () => []);
  /** @type {string[][]} */
  const hypByFrame = Array.from({ length: frameCount }, () => []);

  const fill = (turns, target) => {
    for (const turn of turns) {
      const first = Math.max(0, Math.floor(turn.start / frameSec));
      const last = Math.min(frameCount - 1, Math.ceil(turn.end / frameSec) - 1);
      for (let f = first; f <= last; f += 1) {
        if (!target[f].includes(turn.speaker)) target[f].push(turn.speaker);
      }
    }
  };
  fill(refTurns, refByFrame);
  fill(hypTurns, hypByFrame);

  const boundaries = new Array(frameCount).fill(false);
  // Mark every frame whose center lies within the collar of a reference turn
  // edge. Frames are excluded based on their center time so collar=0 excludes
  // nothing (within float tolerance) — matching NIST dscore semantics.
  for (const turn of refTurns) {
    for (const edge of [turn.start, turn.end]) {
      const first = Math.max(0, Math.ceil((edge - collarSec) / frameSec - 0.5));
      const last = Math.min(frameCount - 1, Math.floor((edge + collarSec) / frameSec - 0.5));
      for (let f = first; f <= last; f += 1) boundaries[f] = true;
    }
  }
  return { refByFrame, hypByFrame, boundaries };
}

/**
 * @param {Turn[]} refTurns
 * @param {Turn[]} hypTurns
 * @param {{ collarSec?: number, frameSec?: number, durationSec?: number }} [options]
 * @returns {DerResult}
 */
function computeDer(refTurns, hypTurns, options = {}) {
  const collarSec = options.collarSec ?? DEFAULT_COLLAR_SEC;
  const frameSec = options.frameSec ?? DEFAULT_FRAME_SEC;
  const durationSec =
    options.durationSec ??
    Math.max(0, ...[...refTurns, ...hypTurns].map((t) => t.end));
  if (durationSec <= 0) {
    return { der: 0, falseAlarmSec: 0, missedSec: 0, confusionSec: 0, correctSec: 0, scoredSec: 0 };
  }

  const { refByFrame, hypByFrame, boundaries } = buildFrames(
    refTurns,
    hypTurns,
    durationSec,
    frameSec,
    collarSec,
  );
  const isScored = (frame) => {
    // boundaries[] already marks every frame within the collar of a reference
    // edge, so a scored frame is simply one that was not marked.
    return !boundaries[frame];
  };
  /** @type {Map<string, Map<string, number>>} */
  const pairTime = new Map();
  const refSpeakers = uniqueSpeakers(refTurns);
  const hypSpeakers = uniqueSpeakers(hypTurns);
  let scoredSec = 0;
  for (let f = 0; f < refByFrame.length; f += 1) {
    if (!isScored(f)) continue;
    const refSet = refByFrame[f];
    const hypSet = hypByFrame[f];
    scoredSec += refSet.length * frameSec;
    for (const hyp of hypSet) {
      for (const ref of refSet) {
        if (!pairTime.has(hyp)) pairTime.set(hyp, new Map());
        const inner = pairTime.get(hyp);
        inner.set(ref, (inner.get(ref) ?? 0) + frameSec);
      }
    }
  }

  const overlapTimeSec = (hyp, ref) => pairTime.get(hyp)?.get(ref) ?? 0;
  const mapping =
    hypSpeakers.length <= MAX_EXACT_MAPPING_SPEAKERS
      ? optimalMapping(hypSpeakers, refSpeakers, overlapTimeSec)
      : greedyMapping(hypSpeakers, refSpeakers, overlapTimeSec);

  let correctSec = 0;
  let confusionSec = 0;
  let missedSec = 0;
  let falseAlarmSec = 0;

  for (let f = 0; f < refByFrame.length; f += 1) {
    if (!isScored(f)) continue;
    const refSet = refByFrame[f];
    const hypSet = hypByFrame[f];
    // Frames with no reference speaker at all: any hypothesis speech here is
    // false alarm time (not part of the denominator).
    if (refSet.length === 0) {
      falseAlarmSec += hypSet.length * frameSec;
      continue;
    }
    // Each reference speaker in the frame must be covered by a hypothesis
    // speaker mapped to it.
    for (const ref of refSet) {
      const covered = hypSet.some((hyp) => mapping.get(hyp) === ref);
      if (covered) {
        correctSec += frameSec;
      } else {
        missedSec += frameSec;
      }
    }
    for (const hyp of hypSet) {
      const mapped = mapping.get(hyp);
      if (mapped !== undefined && refSet.includes(mapped)) continue;
      confusionSec += frameSec;
    }
  }

  const errors = confusionSec + missedSec + falseAlarmSec;
  const der = scoredSec > 0 ? errors / scoredSec : 0;
  return { der, falseAlarmSec, missedSec, confusionSec, correctSec, scoredSec };
}

/**
 * Exact optimal hyp→ref mapping via full permutation search (small n only).
 *
 * @param {string[]} hypSpeakers
 * @param {string[]} refSpeakers
 * @param {(hyp: string, ref: string) => number} overlapTimeSec
 * @returns {Map<string, string>}
 */
function optimalMapping(hypSpeakers, refSpeakers, overlapTimeSec) {
  let bestMapping = new Map(hypSpeakers.map((h) => [h, undefined]));
  let bestScore = -1;
  // Recursive permutation enumeration over the reference speakers.
  const refSorted = [...refSpeakers];

  /**
   * @param {number} index
   * @param {Map<string, string>} current
   */
  const search = (index, current) => {
    if (index === hypSpeakers.length) {
      const score = hypSpeakers.reduce(
        (sum, hyp) => sum + overlapTimeSec(hyp, current.get(hyp)),
        0,
      );
      if (score > bestScore) {
        bestScore = score;
        bestMapping = new Map(current);
      }
      return;
    }
    const hyp = hypSpeakers[index];
    for (const ref of refSorted) {
      if ([...current.values()].includes(ref)) continue;
      current.set(hyp, ref);
      search(index + 1, current);
      current.delete(hyp);
    }
  };
  search(0, new Map());
  return bestMapping;
}

module.exports = { computeDer, uniqueSpeakers, greedyMapping, optimalMapping, DEFAULT_COLLAR_SEC, DEFAULT_FRAME_SEC };

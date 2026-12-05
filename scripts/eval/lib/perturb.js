// Deterministic hypothesis perturbation ("noise baseline", pure functions).
//
// Produces a degraded hypothesis from a gold reference so the runner can show
// that WER/DER respond correctly. It is NOT a model: the noise baseline arm
// only demonstrates metric sensitivity with a fixed seed.

const { mulberry32 } = require("./synth");
const { mergeAdjacentTurns } = require("./rttm");

const SUBSTITUTE_POOL = ["thing", "maybe", "later", "well", "okay"];

/**
 * @typedef {object} NoiseOptions
 * @property {number} [seed=42]
 * @property {number} [wordErrorRate=0.25] target fraction of reference words touched
 * @property {number} [turnShiftSec=1.0] boundary shift applied to some turns
 * @property {number} [speakerSwapFraction=0.2] fraction of turns that swap speaker labels
 */

/**
 * Build a corrupted hypothesis (transcript words + RTTM turns) from a gold
 * transcript. Same seed + same gold => same hypothesis, always.
 *
 * @param {{ words: Array<{ word: string, start: number, end: number, speaker: string }>, segments: Array<{ start: number, end: number, speaker: string }>, durationSec: number }} gold
 * @param {NoiseOptions} [options]
 * @returns {{ words: Array<{ word: string, start: number, end: number, speaker: string }>, turns: Array<{ start: number, end: number, speaker: string }> }}
 */
function buildNoiseHypothesis(gold, options = {}) {
  const seed = options.seed ?? 42;
  const targetRate = options.wordErrorRate ?? 0.25;
  const turnShiftSec = options.turnShiftSec ?? 1.0;
  const speakerSwapFraction = options.speakerSwapFraction ?? 0.2;
  const rng = mulberry32(seed);

  // Word errors: substitute, delete, or insert, cycling deterministically.
  const touched = new Set();
  const words = [];
  for (const goldWord of gold.words) {
    if (touched.has(goldWord.start)) continue; // an insertion added a copy already
    const roll = rng();
    if (roll < targetRate) {
      const kind = rng();
      if (kind < 0.5) {
        // substitution
        words.push({ ...goldWord, word: SUBSTITUTE_POOL[Math.floor(rng() * SUBSTITUTE_POOL.length)] });
      } else if (kind < 0.8) {
        // deletion — drop the word entirely
      } else {
        // insertion — duplicate with a mangled token
        words.push({ ...goldWord });
        touched.add(goldWord.start);
        words.push({ ...goldWord, word: "um" });
      }
    } else {
      words.push({ ...goldWord });
    }
  }

  // Diarization noise: shift some turn boundaries and swap some speaker labels.
  const speakers = [...new Set(gold.segments.map((s) => s.speaker))].sort();
  const turns = gold.segments.map((seg) => {
    const shift = (rng() - 0.5) * 2 * turnShiftSec;
    const swap = rng() < speakerSwapFraction && speakers.length > 1;
    return {
      start: Math.max(0, seg.start + shift),
      end: Math.min(gold.durationSec, seg.end + shift),
      speaker: swap ? speakers[(speakers.indexOf(seg.speaker) + 1) % speakers.length] : seg.speaker,
    };
  });

  return { words, turns: mergeAdjacentTurns(turns) };
}

module.exports = { buildNoiseHypothesis, SUBSTITUTE_POOL };

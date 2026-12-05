// Deterministic tone-based speech synthesis for fixtures (pure functions).
//
// The fixtures use tone bursts rather than real or synthetic speech: they
// exercise the scoring pipeline's timing/alignment behavior deterministically,
// not the acoustic sensitivity of an ASR model. This is an explicit, documented
// limitation (see docs/eval-harness.md) — fixture WER numbers only become
// meaningful once a real ASR hypothesis is supplied.

/**
 * Mulberry32 — small, stable seeded PRNG (deterministic across platforms).
 *
 * @param {number} seed
 * @returns {() => number} values in [0, 1)
 */
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Synthesize one "word" as a short harmonic tone burst.
 *
 * @param {{ f0: number, durationSec: number, amplitude: number, jitter: () => number }} spec
 * @returns {Float32Array}
 */
function synthesizeWordTone(spec) {
  const { f0, durationSec, amplitude, jitter } = spec;
  const sampleRate = 16000;
  const length = Math.max(1, Math.round(durationSec * sampleRate));
  const samples = new Float32Array(length);
  // Per-word pitch drift keeps words acoustically distinguishable.
  const drift = 1 + (jitter() - 0.5) * 0.12;
  const f = f0 * drift;
  const attack = Math.max(1, Math.floor(0.012 * sampleRate));
  const release = Math.max(1, Math.floor(0.03 * sampleRate));
  for (let i = 0; i < length; i += 1) {
    const t = i / sampleRate;
    // Three harmonics with falling amplitudes — a crude voiced-speech spectrum.
    const wave =
      Math.sin(2 * Math.PI * f * t) * 1.0 +
      Math.sin(2 * Math.PI * 2 * f * t) * 0.45 +
      Math.sin(2 * Math.PI * 3 * f * t) * 0.2;
    let envelope = 1;
    if (i < attack) envelope = i / attack;
    else if (i > length - release) envelope = Math.max(0, (length - i) / release);
    samples[i] = (wave * envelope * amplitude) / 1.65; // 1.65 = sum of harmonic amplitudes
  }
  return samples;
}

/**
 * Mix source samples into a target buffer at a given offset.
 *
 * @param {Float32Array} target
 * @param {Float32Array} source
 * @param {number} offsetSamples
 */
function mixInto(target, source, offsetSamples) {
  const end = Math.min(target.length, offsetSamples + source.length);
  for (let i = 0, s = 0; offsetSamples + i < end; i += 1, s += 1) {
    target[offsetSamples + i] += source[s];
  }
}

module.exports = { mulberry32, synthesizeWordTone, mixInto, SAMPLE_RATE: 16000 };

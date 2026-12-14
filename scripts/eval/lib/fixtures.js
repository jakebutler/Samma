// Fixture case definitions and builder (pure functions).
//
// Deterministic fixtures, built from turn scripts:
// 1. asr-single-speaker — one speaker, one turn; WER pipeline sanity.
// 2. diar-two-speaker   — two speakers, alternating clean turns; DER baseline.
// 3. overlap-two-speaker— two speakers with one controlled overlap region.
// 4. household-three-speaker — Mom, Dad, Brother; the undercount shape.
// 5. shared-room-four-speaker — a room with one short overlap.

const { mulberry32, synthesizeWordTone, mixInto, SAMPLE_RATE } = require("./synth");

const SYNTHETIC_LICENSE =
  "Synthetic fixture, generated in-repo (scripts/eval/generate-fixtures.js). No third-party audio.";

// Deterministic word duration: longer words take longer, no randomness needed.
const WORD_GAP_SEC = 0.06;
const TURN_GAP_SEC = 0.7;
const SPEAKER_PITCH_HZ = [120, 190, 155, 210];

/** @typedef {{ speaker: number, text: string, start?: number }} TurnScript */
/** @typedef {{ id: string, seed: number, turns: TurnScript[], trailingSilenceSec: number }} FixtureSpec */

/** @type {Record<string, FixtureSpec>} */
const FIXTURE_SPECS = {
  "asr-single-speaker": {
    id: "asr-single-speaker",
    seed: 1,
    trailingSilenceSec: 0.5,
    turns: [
      { speaker: 0, text: "good morning everyone let's get started with the project review" },
    ],
  },
  "diar-two-speaker": {
    id: "diar-two-speaker",
    seed: 2,
    trailingSilenceSec: 0.5,
    turns: [
      { speaker: 0, text: "ok let's begin with the sprint recap from last week" },
      { speaker: 1, text: "sure we shipped the export feature and fixed three bugs" },
      { speaker: 0, text: "great what about the search latency issue" },
      { speaker: 1, text: "it's down to two hundred milliseconds after the index change" },
    ],
  },
  "overlap-two-speaker": {
    id: "overlap-two-speaker",
    seed: 3,
    trailingSilenceSec: 0.5,
    turns: [
      { speaker: 0, text: "i think we should keep the design simple for the first release" },
      // Overlap: speaker 1 starts while speaker 0 is still finishing.
      { speaker: 1, text: "agreed let's not block on the details", start: -1.2 },
      { speaker: 0, text: "fine i will write up the summary notes after the call" },
    ],
  },
  // Household undercount: three voices, one invite's worth of people. Tone
  // audio only; identity thresholds use scripts/eval/lib/speakerIdentityFixtures.js.
  "household-three-speaker": {
    id: "household-three-speaker",
    seed: 4,
    trailingSilenceSec: 0.5,
    turns: [
      { speaker: 0, text: "dinner is ready in ten minutes so wrap the call up" },
      { speaker: 1, text: "i will set the table as soon as this meeting ends" },
      { speaker: 2, text: "i can grab the plates from the cupboard after that" },
    ],
  },
  // Shared room: four voices and one short overlap, the far-field shape.
  "shared-room-four-speaker": {
    id: "shared-room-four-speaker",
    seed: 5,
    trailingSilenceSec: 0.5,
    turns: [
      { speaker: 0, text: "let us start the design review in the big room" },
      { speaker: 1, text: "the far microphone is picking up the hallway too" },
      { speaker: 2, text: "i can hear two people talking from the sofa" },
      { speaker: 3, text: "please mute the room speaker when you present", start: -0.8 },
    ],
  },
};

/**
 * Build the gold transcript and mono audio samples for a fixture.
 *
 * Turn `start` semantics: undefined = place after the previous turn plus a gap;
 * positive = absolute start; negative = absolute start minus |value| from the
 * previous turn's end (i.e. starts |value| seconds before that turn ends,
 * creating a controlled overlap).
 *
 * @param {FixtureSpec} spec
 * @returns {{ transcript: object, samples: Float32Array, audioSec: number }}
 */
function buildFixture(spec) {
  const rng = mulberry32(spec.seed);
  /** @type {Array<{ word: string, start: number, end: number, speaker: string }>} */
  const words = [];
  /** @type {Array<{ start: number, end: number, speaker: string }>} */
  const segments = [];
  /** @type {Float32Array[]} */
  const wordAudioChunks = [];
  /** @type {number[]} */
  const wordAudioOffsets = [];

  let prevEnd = 0;
  for (const turn of spec.turns) {
    const start =
      turn.start === undefined
        ? prevEnd + TURN_GAP_SEC
        : turn.start < 0
          ? prevEnd + turn.start
          : turn.start;
    let cursor = start;
    for (const token of turn.text.split(/\s+/)) {
      const wordDur = 0.11 + 0.011 * token.replace(/[^a-z]/gi, "").length;
      words.push({
        word: token,
        start: cursor,
        end: cursor + wordDur,
        speaker: `SPEAKER_${turn.speaker}`,
      });
      const tone = synthesizeWordTone({
        f0: SPEAKER_PITCH_HZ[turn.speaker % SPEAKER_PITCH_HZ.length],
        durationSec: wordDur,
        amplitude: 0.6,
        jitter: rng,
      });
      wordAudioChunks.push(tone);
      wordAudioOffsets.push(Math.round(cursor * SAMPLE_RATE));
      cursor += wordDur + WORD_GAP_SEC;
    }
    segments.push({ start, end: cursor - WORD_GAP_SEC, speaker: `SPEAKER_${turn.speaker}` });
    prevEnd = Math.max(prevEnd, cursor - WORD_GAP_SEC);
  }

  const audioSec = prevEnd + spec.trailingSilenceSec;
  const samples = new Float32Array(Math.ceil(audioSec * SAMPLE_RATE));
  for (let i = 0; i < wordAudioChunks.length; i += 1) {
    mixInto(samples, wordAudioChunks[i], wordAudioOffsets[i]);
  }

  const transcript = {
    case: spec.id,
    source: "synthetic",
    license: SYNTHETIC_LICENSE,
    sampleRate: SAMPLE_RATE,
    durationSec: audioSec,
    words,
    segments,
  };
  return { transcript, samples, audioSec };
}

module.exports = { FIXTURE_SPECS, buildFixture, SYNTHETIC_LICENSE, WORD_GAP_SEC, TURN_GAP_SEC };

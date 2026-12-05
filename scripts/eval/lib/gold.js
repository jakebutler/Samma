// Gold transcript schema shared by fixtures and converted AMI references.
//
// transcript JSON shape:
// {
//   "case": "diar-two-speaker",       // unique case id
//   "source": "synthetic" | "ami-1.6.2",
//   "license": "...",                 // license basis for the reference
//   "sampleRate": 16000,              // of the paired audio file
//   "durationSec": 14.2,
//   "words":  [{ "word": "...", "start": 0.0, "end": 0.2, "speaker": "SPEAKER_0" }],
//   "segments": [{ "start": 0.0, "end": 3.4, "speaker": "SPEAKER_0" }]
// }
//
// Times are seconds from the start of the paired audio file. Words are sorted
// by start; segments are speaker turns (possibly overlapping).

const fs = require("node:fs");

/**
 * Validate a transcript object; throws on the first structural problem.
 *
 * @param {unknown} transcript
 * @param {string} label used in error messages
 */
function validateTranscript(transcript, label) {
  if (typeof transcript !== "object" || transcript === null) {
    throw new Error(`${label}: transcript must be an object`);
  }
  const t = /** @type {Record<string, unknown>} */ (transcript);
  for (const field of ["case", "source"]) {
    if (typeof t[field] !== "string") {
      throw new Error(`${label}: missing string field "${field}"`);
    }
  }
  if (typeof t.durationSec !== "number" || t.durationSec <= 0) {
    throw new Error(`${label}: durationSec must be a positive number`);
  }
  if (!Array.isArray(t.words) || !Array.isArray(t.segments)) {
    throw new Error(`${label}: words and segments must be arrays`);
  }
  for (const word of /** @type {unknown[]} */ (t.words)) {
    const w = /** @type {Record<string, unknown>} */ (word);
    if (typeof w.word !== "string" || typeof w.start !== "number" || typeof w.end !== "number" || typeof w.speaker !== "string") {
      throw new Error(`${label}: word entries need { word, start, end, speaker }`);
    }
    if (!(w.end >= w.start) || w.start < 0) {
      throw new Error(`${label}: word "${w.word}" has invalid times ${w.start}..${w.end}`);
    }
  }
  for (const seg of /** @type {unknown[]} */ (t.segments)) {
    const s = /** @type {Record<string, unknown>} */ (seg);
    if (typeof s.speaker !== "string" || typeof s.start !== "number" || typeof s.end !== "number") {
      throw new Error(`${label}: segment entries need { start, end, speaker }`);
    }
    if (!(s.end >= s.start) || s.start < 0) {
      throw new Error(`${label}: segment has invalid times ${s.start}..${s.end}`);
    }
  }
}

/**
 * @param {string} path
 * @returns {{ case: string, source: string, license?: string, sampleRate?: number, durationSec: number, words: Array<{word: string, start: number, end: number, speaker: string}>, segments: Array<{start: number, end: number, speaker: string}> }}
 */
function readTranscript(path) {
  const transcript = JSON.parse(fs.readFileSync(path, "utf8"));
  validateTranscript(transcript, path);
  return transcript;
}

module.exports = { validateTranscript, readTranscript };

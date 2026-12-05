#!/usr/bin/env node
// Download the pinned DiPCo far-field subset (audio + session transcripts) and
// convert DiPCo's released session JSONs into the harness gold-transcript
// format.
//
//   npm run eval:fetch-dipco
//
// Files land in eval/data/dipco/ (git-ignored). Re-running with verified-local
// copies makes zero network requests. Any sha256 mismatch aborts loudly.
//
// DiPCo reference quality caveat: DiPCo's released transcripts are known to be
// imperfect. Word timings inside a transcript entry (a word GROUP with one
// start/end pair per channel) are interpolated linearly across the group span,
// because DiPCo does not ship per-word timestamps. WERs scored against these
// references are indicative, not authoritative — the deliverable is engine
// ORDERING on far-field audio.

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const { decodeWav } = require("./lib/wav");
const { DIPCO_SESSIONS, dipcoAudioUrl, dipcoTranscriptUrl } = require("./lib/dipco-pins");

const DIPCO_DATA_DIR = path.join(__dirname, "..", "..", "eval", "data", "dipco");
const DIPCO_AUDIO_DIR = path.join(DIPCO_DATA_DIR, "audio");
const DIPCO_REFERENCES_DIR = path.join(DIPCO_DATA_DIR, "references");
const DIPCO_LICENSE =
  "DiPCo — Dinner Party Corpus, CDLA-Permissive 1.0 (Zenodo record 8122551, https://zenodo.org/records/8122551); redistribution requires retaining notices. Gold references derived from DiPCo's released session transcripts (known imperfect; word timings interpolated within transcript entries) — far-field WERs are indicative.";

/**
 * @param {string} url
 * @returns {Promise<Buffer>}
 */
async function download(url) {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`download failed: ${url} -> HTTP ${response.status}`);
  }
  return Buffer.from(await response.arrayBuffer());
}

/**
 * @param {string} filePath
 * @param {string} expectedSha256
 * @returns {boolean} true when the file exists and hashes match
 */
function verifySha256(filePath, expectedSha256) {
  if (!fs.existsSync(filePath)) return false;
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex") === expectedSha256;
}

/**
 * Parse DiPCo's "HH:MM:SS.mmm" timestamp into seconds.
 * @param {string} stamp
 */
function parseStamp(stamp) {
  const [h, m, rest] = stamp.split(":");
  return Number(h) * 3600 + Number(m) * 60 + Number(rest);
}

/**
 * Convert one session's released transcript JSON into transcript.json +
 * reference.rttm in the harness gold format.
 * @param {string} session
 * @param {number} durationSec
 */
function convertDipcoSessionReference(session, durationSec) {
  const raw = JSON.parse(
    fs.readFileSync(path.join(DIPCO_DATA_DIR, "transcripts", `${session}.json`), "utf8"),
  );

  /** @type {Array<{word: string, start: number, end: number, speaker: string}>} */
  const words = [];
  /** @type {Array<{start: number, end: number, speaker: string}>} */
  const turns = [];

  for (const entry of raw) {
    // Per-channel timing: prefer the U01 array clock, fall back to close-talk.
    const startStamp = (entry.start_time && (entry.start_time.U01 || entry.start_time["close-talk"])) || null;
    const endStamp = (entry.end_time && (entry.end_time.U01 || entry.end_time["close-talk"])) || null;
    if (!startStamp || !endStamp || typeof entry.words !== "string") continue;
    const start = parseStamp(startStamp);
    const end = parseStamp(endStamp);
    const toks = entry.words.trim().split(/\s+/).filter(Boolean);
    if (!toks.length || end <= start) continue;
    const speaker = entry.speaker_id || "SPEAKER_0";
    const dur = end - start;
    turns.push({ start, end, speaker });
    toks.forEach((tok, i) => {
      words.push({
        word: tok,
        start: start + (dur * i) / toks.length,
        end: start + (dur * (i + 1)) / toks.length,
        speaker,
      });
    });
  }

  const transcript = {
    case: session,
    source: "dipco-1.0",
    license: DIPCO_LICENSE,
    sampleRate: 16000,
    durationSec,
    words,
    segments: turns,
  };

  const refDir = path.join(DIPCO_REFERENCES_DIR, session);
  fs.mkdirSync(refDir, { recursive: true });
  fs.writeFileSync(path.join(refDir, "transcript.json"), `${JSON.stringify(transcript, null, 2)}\n`);

  const rttm = turns
    .map((t) => `SPEAKER ${session} 1 ${t.start.toFixed(3)} ${Math.max(0.01, t.end - t.start).toFixed(3)} <NA> <NA> ${t.speaker} <NA> <NA>`)
    .join("\n");
  fs.writeFileSync(path.join(refDir, "reference.rttm"), rttm ? `${rttm}\n` : "");
  return { words: words.length, turns: turns.length };
}

async function main() {
  fs.mkdirSync(DIPCO_AUDIO_DIR, { recursive: true });
  fs.mkdirSync(path.join(DIPCO_DATA_DIR, "transcripts"), { recursive: true });

  for (const pin of DIPCO_SESSIONS) {
    const audioPath = path.join(DIPCO_AUDIO_DIR, `${pin.meeting}_U01.CH1.wav`);
    const transcriptPath = path.join(DIPCO_DATA_DIR, "transcripts", `${pin.meeting}.json`);

    if (!verifySha256(audioPath, pin.audioSha256)) {
      console.log(`downloading ${dipcoAudioUrl(pin.meeting)}`);
      fs.writeFileSync(audioPath, await download(dipcoAudioUrl(pin.meeting)));
      if (!verifySha256(audioPath, pin.audioSha256)) {
        throw new Error(`sha256 mismatch for ${audioPath}`);
      }
    } else {
      console.log(`${pin.meeting} audio already present and pinned`);
    }

    if (!verifySha256(transcriptPath, pin.transcriptSha256)) {
      console.log(`downloading ${dipcoTranscriptUrl(pin.meeting)}`);
      fs.writeFileSync(transcriptPath, await download(dipcoTranscriptUrl(pin.meeting)));
      if (!verifySha256(transcriptPath, pin.transcriptSha256)) {
        throw new Error(`sha256 mismatch for ${transcriptPath}`);
      }
    } else {
      console.log(`${pin.meeting} transcript already present and pinned`);
    }

    const wav = decodeWav(fs.readFileSync(audioPath));
    const durationSec = wav.samples.length / wav.sampleRate;
    const { words, turns } = convertDipcoSessionReference(pin.meeting, durationSec);
    console.log(`${pin.meeting}: ${words} gold words in ${turns} turns, ${durationSec.toFixed(1)}s audio`);
  }
  console.log("done");
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});

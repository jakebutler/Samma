#!/usr/bin/env node
// Download the pinned AMI Meeting Corpus + ICSI Meeting Corpus selections
// (audio + manual annotations) and convert the annotations into the harness
// gold-transcript format.
//
//   npm run eval:fetch-datasets
//
// Files land in eval/data/ami/ and eval/data/icsi/ (git-ignored). Re-running
// with verified-local copies makes zero network requests. Any sha256 mismatch
// aborts loudly.

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const { decodeWav } = require("./lib/wav");
const { extractZip } = require("./lib/unzip");
const { parseAmiWordsXml, parseAmiSegmentsXml, amiSpeakersForMeeting } = require("./lib/ami-xml");
const { parseIcsiSegmentsXml, icsiSpeakersForMeeting } = require("./lib/icsi-xml");
const { serializeRttm } = require("./lib/rttm");
const {
  AMI_ANNOTATIONS_VERSION,
  AMI_ANNOTATIONS_URL,
  AMI_ANNOTATIONS_SHA256,
  AMI_MEETINGS,
  amiAudioUrl,
} = require("./lib/ami-pins");
const {
  ICSI_ANNOTATIONS_URL,
  ICSI_ANNOTATIONS_SHA256,
  ICSI_MEETINGS,
  icsiAudioUrl,
} = require("./lib/icsi-pins");

const AMI_DATA_DIR = path.join(__dirname, "..", "..", "eval", "data", "ami");
const ICSI_DATA_DIR = path.join(__dirname, "..", "..", "eval", "data", "icsi");
const AMI_LICENSE =
  "AMI Meeting Corpus, CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/) — annotations package LICENCE.txt confirms CC BY 4.0 for corpus and annotations.";
const ICSI_LICENSE =
  "ICSI Meeting Corpus, CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/) — distributor licence page (https://groups.inf.ed.ac.uk/ami/icsi/license.shtml) and ICSI_core_NXT.zip LICENCE.txt confirm CC BY 4.0 for signals and annotations.";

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
  const hash = crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
  if (hash !== expectedSha256) {
    throw new Error(
      `sha256 mismatch for ${filePath}\n  expected ${expectedSha256}\n  actual   ${hash}\nDelete the file and re-run to re-download.`,
    );
  }
  return true;
}

/**
 * Convert one meeting's AMI annotations into transcript.json + reference.rttm.
 *
 * @param {string} annotationsDir
 * @param {string} meeting
 * @param {number} durationSec from the downloaded audio header
 */
function convertMeetingReference(annotationsDir, meeting, durationSec) {
  const speakers = amiSpeakersForMeeting(annotationsDir, meeting);
  /** @type {Array<{ word: string, start: number, end: number, speaker: string }>} */
  const words = [];
  /** @type {Array<{ start: number, end: number, speaker: string }>} */
  const segments = [];

  for (const letter of speakers) {
    const speaker = `SPEAKER_${letter}`;
    const wordsXml = fs.readFileSync(path.join(annotationsDir, "words", `${meeting}.${letter}.words.xml`), "latin1");
    for (const w of parseAmiWordsXml(wordsXml)) {
      words.push({ word: w.word, start: w.start, end: w.end, speaker });
    }
    const segmentsXml = fs.readFileSync(path.join(annotationsDir, "segments", `${meeting}.${letter}.segments.xml`), "latin1");
    for (const seg of parseAmiSegmentsXml(segmentsXml)) {
      segments.push({ start: seg.start, end: seg.end, speaker });
    }
  }

  words.sort((a, b) => a.start - b.start);
  segments.sort((a, b) => a.start - b.start);

  const transcript = {
    case: meeting,
    source: `ami-${AMI_ANNOTATIONS_VERSION}`,
    license: AMI_LICENSE,
    sampleRate: 16000,
    durationSec,
    words,
    segments,
  };
  return { transcript, rttm: serializeRttm(segments, meeting) };
}

/**
 * Convert one meeting's ICSI NXT annotations into transcript.json + reference.rttm.
 * Same gold schema as the AMI path; channel letters become SPEAKER_<letter>.
 *
 * @param {string} annotationsRoot extracted ICSI annotation root (Words/, Segments/, ...)
 * @param {string} meeting
 * @param {number} durationSec from the downloaded audio header
 */
function convertIcsiMeetingReference(annotationsRoot, meeting, durationSec) {
  const speakers = icsiSpeakersForMeeting(annotationsRoot, meeting);
  /** @type {Array<{ word: string, start: number, end: number, speaker: string }>} */
  const words = [];
  /** @type {Array<{ start: number, end: number, speaker: string }>} */
  const segments = [];

  for (const letter of speakers) {
    const speaker = `SPEAKER_${letter}`;
    const wordsXml = fs.readFileSync(path.join(annotationsRoot, "Words", `${meeting}.${letter}.words.xml`), "latin1");
    for (const w of parseAmiWordsXml(wordsXml)) {
      words.push({ word: w.word, start: w.start, end: w.end, speaker });
    }
    const segmentsXml = fs.readFileSync(path.join(annotationsRoot, "Segments", `${meeting}.${letter}.segs.xml`), "latin1");
    for (const seg of parseIcsiSegmentsXml(segmentsXml)) {
      segments.push({ start: seg.start, end: seg.end, speaker });
    }
  }

  words.sort((a, b) => a.start - b.start);
  segments.sort((a, b) => a.start - b.start);

  const transcript = {
    case: meeting,
    source: "icsi-1.0",
    license: ICSI_LICENSE,
    sampleRate: 16000,
    durationSec,
    words,
    segments,
  };
  return { transcript, rttm: serializeRttm(segments, meeting) };
}

async function main() {
  const annotationsDir = path.join(AMI_DATA_DIR, "annotations");
  const audioDir = path.join(AMI_DATA_DIR, "audio");
  const referencesDir = path.join(AMI_DATA_DIR, "references");
  const zipPath = path.join(AMI_DATA_DIR, `ami_public_manual_${AMI_ANNOTATIONS_VERSION}.zip`);

  fs.mkdirSync(AMI_DATA_DIR, { recursive: true });

  if (!verifySha256(zipPath, AMI_ANNOTATIONS_SHA256)) {
    console.log(`downloading ${AMI_ANNOTATIONS_URL}`);
    fs.writeFileSync(zipPath, await download(AMI_ANNOTATIONS_URL));
    verifySha256(zipPath, AMI_ANNOTATIONS_SHA256);
  } else {
    console.log("annotations zip already present and pinned");
  }

  const zipMarker = path.join(annotationsDir, ".extracted");
  if (!fs.existsSync(zipMarker)) {
    extractZip(zipPath, annotationsDir);
    fs.writeFileSync(zipMarker, `${AMI_ANNOTATIONS_SHA256}\n`);
    console.log(`extracted annotations to ${path.relative(process.cwd(), annotationsDir)}`);
  }

  fs.mkdirSync(audioDir, { recursive: true });

  for (const pin of AMI_MEETINGS) {
    const audioPath = path.join(audioDir, `${pin.meeting}.Mix-Headset.wav`);
    if (!verifySha256(audioPath, pin.audioSha256)) {
      console.log(`downloading ${amiAudioUrl(pin.meeting)}`);
      fs.writeFileSync(audioPath, await download(amiAudioUrl(pin.meeting)));
      verifySha256(audioPath, pin.audioSha256);
    } else {
      console.log(`${pin.meeting} audio already present and pinned`);
    }

    const decoded = decodeWav(fs.readFileSync(audioPath));
    const durationSec = decoded.samples.length / decoded.sampleRate;

    const outDir = path.join(referencesDir, pin.meeting);
    fs.mkdirSync(outDir, { recursive: true });
    const { transcript, rttm } = convertMeetingReference(annotationsDir, pin.meeting, durationSec);
    fs.writeFileSync(path.join(outDir, "transcript.json"), `${JSON.stringify(transcript, null, 2)}\n`);
    fs.writeFileSync(path.join(outDir, "reference.rttm"), `${rttm}\n`);
    console.log(
      `${pin.meeting}: ${transcript.words.length} words, ${transcript.segments.length} turns, ` +
        `${transcript.segments.map((s) => s.speaker).filter((v, i, a) => a.indexOf(v) === i).length} speakers, ` +
        `${durationSec.toFixed(1)} s audio`,
    );
  }

  // ICSI Meeting Corpus subset — same acquisition pattern as AMI above.
  const icsiAnnotationsDir = path.join(ICSI_DATA_DIR, "annotations");
  const icsiAudioDir = path.join(ICSI_DATA_DIR, "audio");
  const icsiReferencesDir = path.join(ICSI_DATA_DIR, "references");
  const icsiZipPath = path.join(ICSI_DATA_DIR, "ICSI_core_NXT.zip");

  fs.mkdirSync(ICSI_DATA_DIR, { recursive: true });

  if (!verifySha256(icsiZipPath, ICSI_ANNOTATIONS_SHA256)) {
    console.log(`downloading ${ICSI_ANNOTATIONS_URL}`);
    fs.writeFileSync(icsiZipPath, await download(ICSI_ANNOTATIONS_URL));
    verifySha256(icsiZipPath, ICSI_ANNOTATIONS_SHA256);
  } else {
    console.log("ICSI annotations zip already present and pinned");
  }

  const icsiZipMarker = path.join(icsiAnnotationsDir, ".extracted");
  if (!fs.existsSync(icsiZipMarker)) {
    extractZip(icsiZipPath, icsiAnnotationsDir);
    fs.writeFileSync(icsiZipMarker, `${ICSI_ANNOTATIONS_SHA256}\n`);
    console.log(`extracted ICSI annotations to ${path.relative(process.cwd(), icsiAnnotationsDir)}`);
  }

  fs.mkdirSync(icsiAudioDir, { recursive: true });

  for (const pin of ICSI_MEETINGS) {
    const audioPath = path.join(icsiAudioDir, `${pin.meeting}.interaction.wav`);
    if (!verifySha256(audioPath, pin.audioSha256)) {
      console.log(`downloading ${icsiAudioUrl(pin.meeting)}`);
      fs.writeFileSync(audioPath, await download(icsiAudioUrl(pin.meeting)));
      verifySha256(audioPath, pin.audioSha256);
    } else {
      console.log(`${pin.meeting} audio already present and pinned`);
    }

    const decoded = decodeWav(fs.readFileSync(audioPath));
    const durationSec = decoded.samples.length / decoded.sampleRate;

    const outDir = path.join(icsiReferencesDir, pin.meeting);
    fs.mkdirSync(outDir, { recursive: true });
    const { transcript, rttm } = convertIcsiMeetingReference(path.join(icsiAnnotationsDir, "ICSI"), pin.meeting, durationSec);
    fs.writeFileSync(path.join(outDir, "transcript.json"), `${JSON.stringify(transcript, null, 2)}\n`);
    fs.writeFileSync(path.join(outDir, "reference.rttm"), `${rttm}\n`);
    console.log(
      `${pin.meeting}: ${transcript.words.length} words, ${transcript.segments.length} turns, ` +
        `${transcript.segments.map((s) => s.speaker).filter((v, i, a) => a.indexOf(v) === i).length} speakers, ` +
        `${durationSec.toFixed(1)} s audio`,
    );
  }

  console.log("\nAMI + ICSI datasets ready — run: npm run eval:transcription -- --suite=all");
}

main().catch((error) => {
  console.error(`eval:fetch-datasets failed: ${error.message}`);
  process.exit(1);
});

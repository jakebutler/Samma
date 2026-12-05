#!/usr/bin/env node
// Transcription/diarization evaluation runner.
//
//   npm run eval:transcription                 # fixtures only (offline, safe for PR CI)
//   npm run eval:transcription -- --suite=ami  # pinned AMI meetings (needs eval:fetch-datasets first)
//   npm run eval:transcription -- --suite=icsi # pinned ICSI meetings (needs eval:fetch-datasets first)
//   npm run eval:transcription -- --suite=all
//   npm run eval:transcription -- --hypothesis-dir=<dir> [--out=report.json]
//
// Arms per case:
//   oracle — hypothesis is the gold reference itself (harness sanity: WER 0, DER 0)
//   noise  — deterministic perturbation of the gold (proves metrics respond; NOT a model)
//   asr    — real system output when --hypothesis-dir supplies it (see docs/eval-harness.md)
//
// All arms score without the audio file; audio existence is checked for
// fixtures/AMI so a broken dataset fails loudly rather than scoring air.

const fs = require("node:fs");
const path = require("node:path");

const { computeWer } = require("./lib/wer");
const { computeDer } = require("./lib/der");
const { readTranscript } = require("./lib/gold");
const { buildNoiseHypothesis } = require("./lib/perturb");
const { FIXTURE_SPECS, buildFixture } = require("./lib/fixtures");
const { AMI_MEETINGS } = require("./lib/ami-pins");
const { ICSI_MEETINGS } = require("./lib/icsi-pins");
const { DIPCO_SESSIONS } = require("./lib/dipco-pins");

const REPO_ROOT = path.join(__dirname, "..", "..");
const FIXTURES_DIR = path.join(REPO_ROOT, "eval", "fixtures");
const AMI_DATA_DIR = path.join(REPO_ROOT, "eval", "data", "ami");
const AMI_AUDIO_DIR = path.join(AMI_DATA_DIR, "audio");
const AMI_REFERENCES_DIR = path.join(AMI_DATA_DIR, "references");
const ICSI_DATA_DIR = path.join(REPO_ROOT, "eval", "data", "icsi");
const ICSI_AUDIO_DIR = path.join(ICSI_DATA_DIR, "audio");
const ICSI_REFERENCES_DIR = path.join(ICSI_DATA_DIR, "references");
const DIPCO_DATA_DIR = path.join(REPO_ROOT, "eval", "data", "dipco");
const DIPCO_AUDIO_DIR = path.join(DIPCO_DATA_DIR, "audio");
const DIPCO_REFERENCES_DIR = path.join(DIPCO_DATA_DIR, "references");

/**
 * @typedef {{ caseId: string, audioPath: string | null, gold: object }} EvalCase
 */

/**
 * @param {string[]} argv
 * @returns {{ suite: "fixtures" | "ami" | "icsi" | "all", hypothesisDir: string | null, collarSec: number, out: string | null }}
 */
function parseArgs(argv) {
  const args = { suite: "fixtures", hypothesisDir: null, collarSec: 0.25, out: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const eq = arg.indexOf("=");
    const name = eq === -1 ? arg : arg.slice(0, eq);
    const value = eq === -1 ? argv[i + 1] : arg.slice(eq + 1);
    if (name === "--suite") args.suite = value;
    else if (name === "--hypothesis-dir") args.hypothesisDir = value;
    else if (name === "--collar") args.collarSec = Number(value);
    else if (name === "--out") args.out = value;
    else if (name === "--help" || name === "-h") {
      console.log("Usage: npm run eval:transcription [-- --suite=fixtures|ami|all] [--hypothesis-dir=DIR] [--collar=0.25] [--out=FILE]");
      process.exit(0);
    } else if (eq === -1 && name.startsWith("--")) {
      continue; // flag without value
    } else if (eq === -1) {
      continue;
    }
  }
  return args;
}

/** @returns {EvalCase[]} */
function loadFixtureCases() {
  // Generate in memory rather than reading committed files so the runner works
  // even from a tree where fixtures were regenerated but not yet written.
  return Object.keys(FIXTURE_SPECS).map((fixtureId) => {
    const { transcript } = buildFixture(FIXTURE_SPECS[fixtureId]);
    const audioPath = path.join(FIXTURES_DIR, fixtureId, "audio.wav");
    if (!fs.existsSync(audioPath)) {
      throw new Error(`fixture audio missing: ${audioPath} — run npm run eval:generate-fixtures`);
    }
    return { caseId: fixtureId, audioPath, gold: transcript };
  });
}

/** @returns {EvalCase[]} */
function loadAmiCases() {
  return AMI_MEETINGS.map((pin) => {
    const audioPath = path.join(AMI_AUDIO_DIR, `${pin.meeting}.Mix-Headset.wav`);
    const transcriptPath = path.join(AMI_REFERENCES_DIR, pin.meeting, "transcript.json");
    if (!fs.existsSync(audioPath) || !fs.existsSync(transcriptPath)) {
      throw new Error(
        `AMI data for ${pin.meeting} not found — run npm run eval:fetch-datasets first (needs network)`,
      );
    }
    return { caseId: pin.meeting, audioPath, gold: readTranscript(transcriptPath) };
  });
}

/** @returns {EvalCase[]} */
function loadIcsiCases() {
  return ICSI_MEETINGS.map((pin) => {
    const audioPath = path.join(ICSI_AUDIO_DIR, `${pin.meeting}.interaction.wav`);
    const transcriptPath = path.join(ICSI_REFERENCES_DIR, pin.meeting, "transcript.json");
    if (!fs.existsSync(audioPath) || !fs.existsSync(transcriptPath)) {
      throw new Error(
        `ICSI data for ${pin.meeting} not found — run npm run eval:fetch-datasets first (needs network)`,
      );
    }
    return { caseId: pin.meeting, audioPath, gold: readTranscript(transcriptPath) };
  });
}

/** @returns {EvalCase[]} */
function loadDipcoCases() {
  return DIPCO_SESSIONS.map((pin) => {
    const audioPath = path.join(DIPCO_AUDIO_DIR, `${pin.meeting}_U01.CH1.wav`);
    const transcriptPath = path.join(DIPCO_REFERENCES_DIR, pin.meeting, "transcript.json");
    if (!fs.existsSync(audioPath) || !fs.existsSync(transcriptPath)) {
      throw new Error(
        `DiPCo data for ${pin.meeting} not found — run npm run eval:fetch-dipco first (needs network)`,
      );
    }
    return { caseId: pin.meeting, audioPath, gold: readTranscript(transcriptPath) };
  });
}

/**
 * Load a real-system hypothesis for a case, or null when not supplied.
 * Expected layout in the hypothesis dir: <caseId>.transcript.json using the
 * same gold schema (words + segments).
 *
 * @param {string | null} hypothesisDir
 * @param {string} caseId
 * @returns {{ words: Array<{word: string, start: number, end: number, speaker: string}>, segments: Array<{start: number, end: number, speaker: string}> } | null}
 */
function loadHypothesis(hypothesisDir, caseId) {
  if (!hypothesisDir) return null;
  const hypothesisPath = path.join(hypothesisDir, `${caseId}.transcript.json`);
  if (!fs.existsSync(hypothesisPath)) return null;
  return readTranscript(hypothesisPath);
}

/**
 * @param {object} gold
 * @param {{ words: Array<{ word: string, start: number, end: number, speaker: string }>, segments: Array<{ start: number, end: number, speaker: string }> } | null} hypothesis
 * @param {number} collarSec
 * @returns {{ wer: number | null, der: number, derBreakdown: object, refWords: number, hypWords: number, scoredSec: number }}
 */
function scoreCase(gold, hypothesis, collarSec) {
  const refText = gold.words.map((w) => w.word).join(" ");
  const refTurns = gold.segments;

  let hypText = refText;
  let hypTurns = refTurns;
  if (hypothesis) {
    hypText = hypothesis.words.map((w) => w.word).join(" ");
    hypTurns = hypothesis.segments;
  }

  const wer = computeWer(refText, hypText);
  const der = computeDer(refTurns, hypTurns, {
    collarSec,
    durationSec: gold.durationSec,
  });
  return {
    wer: wer.wer,
    der: der.der,
    derBreakdown: {
      confusionSec: round3(der.confusionSec),
      missedSec: round3(der.missedSec),
      falseAlarmSec: round3(der.falseAlarmSec),
      scoredSec: round3(der.scoredSec),
    },
    refWords: wer.refWords,
    hypWords: wer.hypWords,
    scoredSec: round3(der.scoredSec),
  };
}

/** @param {number} value */
function round3(value) {
  return Math.round(value * 1000) / 1000;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const suites = args.suite === "all" ? ["fixtures", "ami", "icsi", "dipco"] : [args.suite];
  /** @type {EvalCase[]} */
  let cases = [];
  try {
    for (const suite of suites) {
      if (suite === "fixtures") cases = cases.concat(loadFixtureCases());
      else if (suite === "ami") cases = cases.concat(loadAmiCases());
      else if (suite === "icsi") cases = cases.concat(loadIcsiCases());
      else if (suite === "dipco") cases = cases.concat(loadDipcoCases());
      else throw new Error(`unknown suite "${suite}" (fixtures | ami | icsi | dipco | all)`);
    }
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }

  /** @type {Array<object>} */
  const rows = [];
  for (const evalCase of cases) {
    const asrHypothesis = loadHypothesis(args.hypothesisDir, evalCase.caseId);
    const noise = buildNoiseHypothesis(evalCase.gold);

    const arms = {
      oracle: scoreCase(evalCase.gold, null, args.collarSec),
      noise: scoreCase(evalCase.gold, { words: noise.words, segments: noise.turns }, args.collarSec),
    };
    if (asrHypothesis) {
      arms.asr = scoreCase(evalCase.gold, asrHypothesis, args.collarSec);
    }

    for (const [arm, scores] of Object.entries(arms)) {
      rows.push({
        case: evalCase.caseId,
        arm,
        wer: scores.wer === null ? null : round3(scores.wer),
        der: round3(scores.der),
        derBreakdown: scores.derBreakdown,
        refWords: scores.refWords,
        hypWords: scores.hypWords,
        scoredSec: scores.scoredSec,
      });
    }
  }

  // Pretty table (scores are per arm; the oracle arm must always be 0/0).
  console.log(`collar=${args.collarSec}s frame=0.01s suites=[${suites.join(", ")}]${args.hypothesisDir ? ` hypothesisDir=${args.hypothesisDir}` : ""}`);
  console.log("");
  console.log("case".padEnd(24) + "arm".padEnd(8) + "WER".padEnd(10) + "DER".padEnd(10) + "conf/miss/FA (s)");
  for (const row of rows) {
    const werText = row.wer === null ? "n/a" : `${(row.wer * 100).toFixed(1)}%`;
    const breakdown = `${row.derBreakdown.confusionSec}/${row.derBreakdown.missedSec}/${row.derBreakdown.falseAlarmSec}`;
    console.log(
      row.case.padEnd(24) + row.arm.padEnd(8) + werText.padEnd(10) + `${(row.der * 100).toFixed(1)}%`.padEnd(10) + breakdown,
    );
  }

  if (args.out) {
    const report = {
      generatedAt: new Date().toISOString(),
      collarSec: args.collarSec,
      frameSec: 0.01,
      suites,
      cases: rows,
    };
    fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
    fs.writeFileSync(args.out, `${JSON.stringify(report, null, 2)}\n`);
    console.log(`\nreport written to ${args.out}`);
  }

  // Oracle arm must be exact zeros — the harness's own invariant.
  for (const row of rows.filter((r) => r.arm === "oracle")) {
    if (row.wer !== 0 || row.der !== 0) {
      console.error(`oracle arm for ${row.case} is not 0/0 — scoring implementations disagree with the reference`);
      process.exit(1);
    }
  }
}

main();

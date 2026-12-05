#!/usr/bin/env node
// Regenerate the committed synthetic fixtures in eval/fixtures/ (byte-identical).
//
//   node scripts/eval/generate-fixtures.js [--check]
//
// --check verifies that the committed files match a fresh regeneration
// (used in tests / CI); fails with a diff-style error if anything drifted.

const fs = require("node:fs");
const path = require("node:path");

const { FIXTURE_SPECS, buildFixture } = require("./lib/fixtures");
const { encodeWav, decodeWav } = require("./lib/wav");
const { validateTranscript } = require("./lib/gold");
const { serializeRttm } = require("./lib/rttm");

const FIXTURES_DIR = path.join(__dirname, "..", "..", "eval", "fixtures");

/**
 * @param {string} fixtureId
 * @returns {{ "audio.wav": Buffer, "transcript.json": Buffer, "reference.rttm": Buffer }}
 */
function renderFixtureFiles(fixtureId) {
  const spec = FIXTURE_SPECS[fixtureId];
  if (!spec) throw new Error(`unknown fixture "${fixtureId}"`);
  const { transcript, samples } = buildFixture(spec);
  validateTranscript(transcript, fixtureId);

  const audio = encodeWav(samples, transcript.sampleRate);
  // Round-trip check: the committed audio must decode back to what we synthesized.
  const decoded = decodeWav(audio);
  if (decoded.sampleRate !== transcript.sampleRate || decoded.samples.length !== samples.length) {
    throw new Error(`fixture "${fixtureId}": WAV round-trip mismatch`);
  }

  return {
    "audio.wav": audio,
    "transcript.json": Buffer.from(`${JSON.stringify(transcript, null, 2)}\n`, "utf8"),
    "reference.rttm": Buffer.from(`${serializeRttm(transcript.segments, fixtureId)}\n`, "utf8"),
  };
}

function main() {
  const check = process.argv.includes("--check");
  /** @type {string[]} */
  const problems = [];

  for (const fixtureId of Object.keys(FIXTURE_SPECS)) {
    const files = renderFixtureFiles(fixtureId);
    const dir = path.join(FIXTURES_DIR, fixtureId);
    for (const [name, buffer] of Object.entries(files)) {
      const target = path.join(dir, name);
      if (check) {
        if (!fs.existsSync(target) || !fs.readFileSync(target).equals(buffer)) {
          problems.push(target);
        }
        continue;
      }
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(target, buffer);
      console.log(`wrote ${path.relative(process.cwd(), target)} (${buffer.length} bytes)`);
    }
  }

  if (check) {
    if (problems.length > 0) {
      console.error(`fixtures are stale or missing; regenerate with npm run eval:generate-fixtures:\n  ${problems.join("\n  ")}`);
      process.exit(1);
    }
    console.log("fixtures are up to date");
    return;
  }
  console.log(`\nfixtures written to ${path.relative(process.cwd(), FIXTURES_DIR)}`);
}

main();

const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const path = require("node:path");

const { FIXTURE_SPECS, buildFixture } = require("../../scripts/eval/lib/fixtures");
const { validateTranscript } = require("../../scripts/eval/lib/gold");
const { encodeWav, decodeWav } = require("../../scripts/eval/lib/wav");
const { computeWer } = require("../../scripts/eval/lib/wer");
const { computeDer } = require("../../scripts/eval/lib/der");
const { buildNoiseHypothesis } = require("../../scripts/eval/lib/perturb");

test("fixtures are deterministic (same bytes on rebuild)", () => {
  for (const spec of Object.values(FIXTURE_SPECS)) {
    const first = buildFixture(spec);
    const second = buildFixture(spec);
    assert.deepEqual(first.transcript, second.transcript, spec.id);
    assert.deepEqual(Array.from(first.samples), Array.from(second.samples), spec.id);
  }
});

test("fixture transcripts validate and pair with decodable audio", () => {
  for (const spec of Object.values(FIXTURE_SPECS)) {
    const { transcript, samples } = buildFixture(spec);
    validateTranscript(transcript, spec.id);
    const decoded = decodeWav(encodeWav(samples, transcript.sampleRate));
    assert.equal(decoded.sampleRate, 16000);
    assert.equal(decoded.samples.length, samples.length, spec.id);
    // durationSec must match the audio length to within one sample.
    assert.ok(
      Math.abs(samples.length / 16000 - transcript.durationSec) < 1 / 16000 + 1e-9,
      spec.id
    );
  }
});

test("each fixture has the expected speaker count", () => {
  const speakerCounts = Object.fromEntries(
    Object.values(FIXTURE_SPECS).map((spec) => {
      const { transcript } = buildFixture(spec);
      return [spec.id, new Set(transcript.segments.map((s) => s.speaker)).size];
    })
  );
  assert.equal(speakerCounts["asr-single-speaker"], 1);
  assert.equal(speakerCounts["diar-two-speaker"], 2);
  assert.equal(speakerCounts["overlap-two-speaker"], 2);
  assert.equal(speakerCounts["household-three-speaker"], 3);
  assert.equal(speakerCounts["shared-room-four-speaker"], 4);
});

test("overlap fixture really overlaps two speakers in the reference", () => {
  const { transcript } = buildFixture(FIXTURE_SPECS["overlap-two-speaker"]);
  // Find a moment covered by two different speakers.
  const mid = transcript.segments
    .map((a) =>
      transcript.segments.filter(
        (b) => b !== a && b.speaker !== a.speaker && b.start < a.end && a.start < b.end
      )
    )
    .some((overlaps) => overlaps.length > 0);
  assert.ok(mid, "expected at least one cross-speaker overlap");
});

test("committed fixtures match regeneration (generate-fixtures --check)", () => {
  // __dirname is <root>/test/scripts — the repo root is two levels up.
  const repoRoot = path.join(__dirname, "..", "..");
  execFileSync(process.execPath, ["scripts/eval/generate-fixtures.js", "--check"], {
    cwd: repoRoot,
  });
});

test("oracle self-scoring is exactly zero on every fixture", () => {
  for (const spec of Object.values(FIXTURE_SPECS)) {
    const { transcript } = buildFixture(spec);
    const text = transcript.words.map((w) => w.word).join(" ");
    const wer = computeWer(text, text);
    assert.equal(wer.wer, 0, spec.id);
    const der = computeDer(transcript.segments, transcript.segments, {
      durationSec: transcript.durationSec,
    });
    assert.equal(der.der, 0, spec.id);
  }
});

test("noise hypothesis is deterministic and responds in both metrics", () => {
  for (const spec of Object.values(FIXTURE_SPECS)) {
    const { transcript } = buildFixture(spec);
    const a = buildNoiseHypothesis(transcript);
    const b = buildNoiseHypothesis(transcript);
    assert.deepEqual(a, b, spec.id);

    const goldText = transcript.words.map((w) => w.word).join(" ");
    const noiseText = a.words.map((w) => w.word).join(" ");
    const wer = computeWer(goldText, noiseText);
    assert.ok(wer.wer > 0, `${spec.id}: noise WER should be > 0`);

    const der = computeDer(transcript.segments, a.turns, { durationSec: transcript.durationSec });
    assert.ok(der.der > 0, `${spec.id}: noise DER should be > 0`);
  }
});

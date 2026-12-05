const test = require("node:test");
const assert = require("node:assert/strict");

const { computeDer, greedyMapping } = require("../../scripts/eval/lib/der");
const { parseRttm } = require("../../scripts/eval/lib/rttm");

test("identical reference and hypothesis gives DER 0", () => {
  const turns = [
    { start: 0, end: 2, speaker: "A" },
    { start: 3, end: 5, speaker: "B" },
  ];
  const result = computeDer(turns, turns, { durationSec: 6 });
  assert.equal(result.der, 0);
  // Each 2 s turn loses collar on both sides (0.25 s before its start, 0.25 s
  // after its end): 2 x (2 - 0.5) = 3 s of scored speaker-time.
  assert.ok(Math.abs(result.scoredSec - 3) < 0.01, `scoredSec ${result.scoredSec}`);
});

test("speaker labels are mapped optimally (reversed labels still score 0)", () => {
  const refTurns = [
    { start: 0, end: 2, speaker: "alice" },
    { start: 3, end: 5, speaker: "bob" },
  ];
  const hypTurns = [
    { start: 0, end: 2, speaker: "spk_1" },
    { start: 3, end: 5, speaker: "spk_2" },
  ];
  const result = computeDer(refTurns, hypTurns, { durationSec: 6 });
  assert.equal(result.der, 0);
});

test("collar absorbs small boundary shifts", () => {
  const refTurns = [{ start: 1, end: 3, speaker: "A" }];
  const hypTurns = [{ start: 1.05, end: 3.05, speaker: "A" }];
  const result = computeDer(refTurns, hypTurns, { durationSec: 4, collarSec: 0.25 });
  assert.equal(result.der, 0);
});

test("larger boundary shifts produce missed and false-alarm time", () => {
  const refTurns = [{ start: 1, end: 3, speaker: "A" }];
  const hypTurns = [{ start: 2, end: 4, speaker: "A" }];
  const result = computeDer(refTurns, hypTurns, { durationSec: 5, collarSec: 0 });
  assert.ok(result.der > 0);
  assert.ok(result.missedSec > 0);
  assert.ok(result.falseAlarmSec > 0);
});

test("a consistent label swap costs nothing under optimal mapping", () => {
  const refTurns = [
    { start: 0, end: 1, speaker: "A" },
    { start: 2, end: 3, speaker: "B" },
  ];
  const hypTurns = [
    { start: 0, end: 1, speaker: "B" },
    { start: 2, end: 3, speaker: "A" },
  ];
  const result = computeDer(refTurns, hypTurns, { durationSec: 4 });
  assert.equal(result.der, 0);
});

test("speaker confusion is counted when no consistent relabeling explains it", () => {
  // The hypothesis attributes both turns to the same speaker; one turn matches
  // a reference speaker, the other is confusion plus a missed reference turn.
  const refTurns = [
    { start: 0, end: 1, speaker: "A" },
    { start: 2, end: 3, speaker: "B" },
  ];
  const hypTurns = [
    { start: 0, end: 1, speaker: "A" },
    { start: 2, end: 3, speaker: "A" },
  ];
  const result = computeDer(refTurns, hypTurns, { durationSec: 4, collarSec: 0 });
  assert.ok(result.confusionSec > 0.9);
  assert.ok(result.missedSec > 0.9);
  assert.equal(result.der, (result.confusionSec + result.missedSec) / result.scoredSec);
});

test("hypothesis speech outside reference speech is false alarm, not confusion", () => {
  const refTurns = [{ start: 1, end: 2, speaker: "A" }];
  const hypTurns = [{ start: 1, end: 2, speaker: "A" }, { start: 3.5, end: 4.5, speaker: "A" }];
  const result = computeDer(refTurns, hypTurns, { durationSec: 5, collarSec: 0 });
  assert.ok(result.falseAlarmSec >= 0.9);
  assert.equal(result.confusionSec, 0);
});

test("overlapping reference speakers count once per speaker", () => {
  // A and B overlap for 1s; a hypothesis that captures only A misses B's time.
  const refTurns = [
    { start: 0, end: 2, speaker: "A" },
    { start: 1, end: 3, speaker: "B" },
  ];
  const hypTurns = [{ start: 0, end: 3, speaker: "A" }];
  const result = computeDer(refTurns, hypTurns, { durationSec: 3, collarSec: 0 });
  assert.ok(Math.abs(result.scoredSec - 4) < 0.01, `scoredSec ${result.scoredSec}`); // A: 2 s + B: 2 s
  assert.ok(result.missedSec >= 1); // B's overlap with A
});

test("greedyMapping assigns each hyp speaker at most once", () => {
  const mapping = greedyMapping(
    ["h1", "h2", "h3"],
    ["r1", "r2"],
    (hyp, ref) => (hyp === "h1" && ref === "r1") || (hyp === "h2" && ref === "r2") ? 10 : 0,
  );
  assert.equal(mapping.get("h1"), "r1");
  assert.equal(mapping.get("h2"), "r2");
  assert.ok(!mapping.has("h3") || mapping.get("h3") === undefined);
});

test("parseRttm tolerates comments and blank lines", () => {
  const turns = parseRttm("; a comment\n\nSPEAKER file 1 0.5 1.0 <NA> <NA> A <NA> <NA>\n");
  assert.equal(turns.length, 1);
  assert.equal(turns[0].end, 1.5);
});

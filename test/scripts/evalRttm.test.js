const test = require("node:test");
const assert = require("node:assert/strict");

const { parseRttm, serializeRttm, mergeAdjacentTurns } = require("../../scripts/eval/lib/rttm");

test("parseRttm handles a standard SPEAKER line", () => {
  const turns = parseRttm("SPEAKER ES2004a 1 12.5 3.25 <NA> <NA> SPEAKER_A <NA> <NA>");
  assert.equal(turns.length, 1);
  assert.deepEqual(turns[0], { start: 12.5, end: 15.75, speaker: "SPEAKER_A", file: "ES2004a" });
});

test("parseRttm rejects malformed times loudly", () => {
  assert.throws(() => parseRttm("SPEAKER f 1 abc 1 <NA> <NA> A <NA> <NA>"), /Invalid RTTM/);
});

test("serializeRttm round-trips through parseRttm", () => {
  const turns = [
    { start: 0, end: 1.5, speaker: "SPEAKER_A" },
    { start: 2, end: 3.75, speaker: "SPEAKER_B" },
  ];
  const parsed = parseRttm(serializeRttm(turns, "case"));
  assert.deepEqual(parsed.map((t) => ({ start: t.start, end: t.end, speaker: t.speaker })), turns);
});

test("mergeAdjacentTurns merges same-speaker overlaps and keeps others", () => {
  const merged = mergeAdjacentTurns([
    { start: 0, end: 2, speaker: "A" },
    { start: 1.5, end: 4, speaker: "A" },
    { start: 3, end: 5, speaker: "B" },
  ]);
  assert.equal(merged.length, 2);
  assert.deepEqual([merged[0].start, merged[0].end], [0, 4]);
  assert.equal(merged[1].speaker, "B");
});

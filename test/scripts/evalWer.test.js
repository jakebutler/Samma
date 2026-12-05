const test = require("node:test");
const assert = require("node:assert/strict");

const { normalizeToken, tokenize, levenshteinOps, computeWer } = require("../../scripts/eval/lib/wer");

test("normalizeToken lowercases and strips punctuation but keeps interior apostrophes", () => {
  assert.equal(normalizeToken("Hello"), "hello");
  assert.equal(normalizeToken("let's"), "let's");
  assert.equal(normalizeToken("'quoted'"), "quoted");
  assert.equal(normalizeToken("meeting,"), "meeting");
  assert.equal(normalizeToken("’twas"), "twas");
  assert.equal(normalizeToken("--"), "");
});

test("tokenize drops empty tokens", () => {
  assert.deepEqual(tokenize("  hello,  WORLD? "), ["hello", "world"]);
});

test("levenshteinOps counts substitutions, deletions and insertions", () => {
  // b→x substitution and d deletion = distance 2
  assert.deepEqual(levenshteinOps(["a", "b", "c", "d"], ["a", "x", "c"]), {
    distance: 2,
    substitutions: 1,
    deletions: 1,
    insertions: 0,
  });
  assert.deepEqual(levenshteinOps(["a", "b", "c"], ["a", "x", "c"]), {
    distance: 1,
    substitutions: 1,
    deletions: 0,
    insertions: 0,
  });
  assert.deepEqual(levenshteinOps(["a", "b"], ["a", "b", "c", "d"]), {
    distance: 2,
    substitutions: 0,
    deletions: 0,
    insertions: 2,
  });
  assert.deepEqual(levenshteinOps([], ["a"]), { distance: 1, substitutions: 0, deletions: 0, insertions: 1 });
});

test("computeWer is invariant to case and punctuation", () => {
  const result = computeWer("Good morning, everyone!", "good morning everyone");
  assert.equal(result.wer, 0);
  assert.equal(result.errors, 0);
});

test("computeWer divides by reference length", () => {
  const result = computeWer("the quick brown fox", "the quick brown");
  assert.equal(result.refWords, 4);
  assert.equal(result.deletions, 1);
  assert.equal(result.wer, 0.25);
});

test("computeWer returns null WER for an empty reference", () => {
  const result = computeWer("", "some words");
  assert.equal(result.wer, null);
  assert.equal(result.insertions, 2);
});

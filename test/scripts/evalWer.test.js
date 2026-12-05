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

test("levenshteinOps matches a naive full-matrix reference on randomized inputs", () => {
  // The production implementation keeps only two cost rows plus a direction
  // map (memory); this pins its error counts to the straightforward
  // four-array formulation it replaced. Same tie-breaking in both: sub, then
  // deletion, then insertion.
  const naive = (ref, hyp) => {
    const rows = ref.length + 1;
    const cols = hyp.length + 1;
    const cost = Array.from({ length: rows }, () => new Array(cols).fill(0));
    const subs = Array.from({ length: rows }, () => new Array(cols).fill(0));
    const dels = Array.from({ length: rows }, () => new Array(cols).fill(0));
    const ins = Array.from({ length: rows }, () => new Array(cols).fill(0));
    for (let r = 1; r < rows; r += 1) {
      cost[r][0] = r;
      dels[r][0] = r;
    }
    for (let c = 1; c < cols; c += 1) {
      cost[0][c] = c;
      ins[0][c] = c;
    }
    for (let r = 1; r < rows; r += 1) {
      for (let c = 1; c < cols; c += 1) {
        if (ref[r - 1] === hyp[c - 1]) {
          cost[r][c] = cost[r - 1][c - 1];
          subs[r][c] = subs[r - 1][c - 1];
          dels[r][c] = dels[r - 1][c - 1];
          ins[r][c] = ins[r - 1][c - 1];
          continue;
        }
        const sub = { cost: cost[r - 1][c - 1] + 1, subs: subs[r - 1][c - 1] + 1, dels: dels[r - 1][c - 1], ins: ins[r - 1][c - 1] };
        const del = { cost: cost[r - 1][c] + 1, subs: subs[r - 1][c], dels: dels[r - 1][c] + 1, ins: ins[r - 1][c] };
        const insOp = { cost: cost[r][c - 1] + 1, subs: subs[r][c - 1], dels: dels[r][c - 1], ins: ins[r][c - 1] + 1 };
        let best = sub;
        if (del.cost < best.cost) best = del;
        if (insOp.cost < best.cost) best = insOp;
        cost[r][c] = best.cost;
        subs[r][c] = best.subs;
        dels[r][c] = best.dels;
        ins[r][c] = best.ins;
      }
    }
    const r = rows - 1;
    const c = cols - 1;
    return { distance: cost[r][c], substitutions: subs[r][c], deletions: dels[r][c], insertions: ins[r][c] };
  };

  let seed = 42;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const alphabet = ["a", "b", "c", "d", "e"];
  for (let trial = 0; trial < 300; trial += 1) {
    const pick = (n) =>
      Array.from({ length: Math.floor(rand() * (n + 1)) }, () => alphabet[Math.floor(rand() * alphabet.length)]);
    const ref = pick(18);
    const hyp = pick(18);
    assert.deepEqual(levenshteinOps(ref, hyp), naive(ref, hyp), `mismatch on trial ${trial}`);
  }
});

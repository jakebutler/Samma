// Word Error Rate scoring (pure functions — no I/O).
//
// Conventions (documented in docs/eval-harness.md):
// - Tokens are compared after normalization: lowercase, strip punctuation
//   (anything other than [a-z0-9] and interior apostrophes), whitespace split.
// - Standard Levenshtein alignment with unit costs; a substitution counts as
//   one error (S), plus deletions (D) and insertions (I).
// - WER = (S + D + I) / reference token count.

/**
 * @param {string} token
 * @returns {string}
 */
function normalizeToken(token) {
  return token
    .toLowerCase()
    .replace(/’/g, "'")
    .replace(/[^a-z0-9']/g, "")
    .replace(/^'+|'+$/g, "");
}

/**
 * @param {string} text
 * @returns {string[]}
 */
function tokenize(text) {
  return String(text)
    .split(/\s+/)
    .map(normalizeToken)
    .filter((token) => token.length > 0);
}

/**
 * Levenshtein alignment returning error counts, not just distance.
 *
 * @param {string[]} ref
 * @param {string[]} hyp
 * @returns {{ distance: number, substitutions: number, deletions: number, insertions: number }}
 */
function levenshteinOps(ref, hyp) {
  const rows = ref.length + 1;
  const cols = hyp.length + 1;
  // cost[r][c] = edit distance; ops[r][c] = [subs, dels, ins]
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
}

/**
 * @param {string} refText
 * @param {string} hypText
 * @returns {{
 *   wer: number | null,
 *   substitutions: number,
 *   deletions: number,
 *   insertions: number,
 *   refWords: number,
 *   hypWords: number,
 *   errors: number,
 * }}
 */
function computeWer(refText, hypText) {
  const ref = tokenize(refText);
  const hyp = tokenize(hypText);
  if (ref.length === 0) {
    // WER is undefined with no reference words; report null rather than Infinity.
    return { wer: null, substitutions: 0, deletions: 0, insertions: hyp.length, refWords: 0, hypWords: hyp.length, errors: hyp.length };
  }
  const { distance, substitutions, deletions, insertions } = levenshteinOps(ref, hyp);
  return {
    wer: distance / ref.length,
    substitutions,
    deletions,
    insertions,
    refWords: ref.length,
    hypWords: hyp.length,
    errors: distance,
  };
}

module.exports = { normalizeToken, tokenize, levenshteinOps, computeWer };

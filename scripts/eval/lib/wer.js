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
 * Memory-efficient equivalent of the original four-coverage 2D number arrays:
 * only two Int32 cost rows are kept live; a per-cell direction byte records
 * which predecessor each cell chose (same unit costs, same tie-breaking:
 * substitution, then deletion, then insertion) and the error counts are
 * recovered by walking the alignment path backwards. Results are identical to
 * the full-array version — verified against the pre-expansion AMI baseline.
 *
 * @param {string[]} ref
 * @param {string[]} hyp
 * @returns {{ distance: number, substitutions: number, deletions: number, insertions: number }}
 */
function levenshteinOps(ref, hyp) {
  const rows = ref.length + 1;
  const cols = hyp.length + 1;
  // 0 = diagonal (match/substitution), 1 = up (deletion), 2 = left (insertion)
  const from = new Uint8Array(rows * cols);

  /** @type {Int32Array} previous and current cost rows */
  let prev = new Int32Array(cols);
  let curr = new Int32Array(cols);
  for (let c = 1; c < cols; c += 1) {
    prev[c] = c;
    from[c] = 2; // first row: every cell comes from the left
  }

  for (let r = 1; r < rows; r += 1) {
    curr[0] = r;
    from[r * cols] = 1; // first column: every cell comes from above
    const refToken = ref[r - 1];
    for (let c = 1; c < cols; c += 1) {
      const idx = r * cols + c;
      if (refToken === hyp[c - 1]) {
        curr[c] = prev[c - 1];
        from[idx] = 0;
        continue;
      }
      const subCost = prev[c - 1] + 1;
      const delCost = prev[c] + 1;
      const insCost = curr[c - 1] + 1;
      let bestCost = subCost;
      let dir = 0;
      if (delCost < bestCost) {
        bestCost = delCost;
        dir = 1;
      }
      if (insCost < bestCost) {
        bestCost = insCost;
        dir = 2;
      }
      curr[c] = bestCost;
      from[idx] = dir;
    }
    const swap = prev;
    prev = curr;
    curr = swap;
  }

  // Backtrace the chosen path, counting the ops it encodes.
  let substitutions = 0;
  let deletions = 0;
  let insertions = 0;
  let r = rows - 1;
  let c = cols - 1;
  while (r > 0 || c > 0) {
    const dir = from[r * cols + c];
    if (dir === 0) {
      if (r > 0 && c > 0 && ref[r - 1] !== hyp[c - 1]) substitutions += 1;
      r -= 1;
      c -= 1;
    } else if (dir === 1) {
      deletions += 1;
      r -= 1;
    } else {
      insertions += 1;
      c -= 1;
    }
  }
  return { distance: prev[cols - 1], substitutions, deletions, insertions };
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

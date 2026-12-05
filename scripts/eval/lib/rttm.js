// RTTM (Rich Transcription Time Marked) show-format parsing/serialization.
// Line shape: SPEAKER <file-id> <channel> <start> <dur> <NA> <NA> <speaker> <NA> <NA>

/**
 * @typedef {{ start: number, end: number, speaker: string, file?: string }} Turn
 */

/**
 * Parse RTTM text into speaker turns. Non-SPEAKER lines are ignored.
 *
 * @param {string} text
 * @returns {Turn[]}
 */
function parseRttm(text) {
  /** @type {Turn[]} */
  const turns = [];
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith(";")) continue;
    const fields = line.split(/\s+/);
    if (fields[0] !== "SPEAKER" || fields.length < 8) continue;
    const start = Number(fields[3]);
    const dur = Number(fields[4]);
    if (!Number.isFinite(start) || !Number.isFinite(dur) || dur < 0) {
      throw new Error(`Invalid RTTM SPEAKER line: "${line}"`);
    }
    turns.push({ start, end: start + dur, speaker: fields[7], file: fields[1] });
  }
  turns.sort((a, b) => a.start - b.start || a.end - b.end);
  return turns;
}

/**
 * Serialize turns to RTTM. `fileId` is used when a turn has no file of its own.
 *
 * @param {Turn[]} turns
 * @param {string} [fileId="unknown"]
 * @returns {string}
 */
function serializeRttm(turns, fileId = "unknown") {
  return turns
    .map(
      (turn) =>
        `SPEAKER ${turn.file ?? fileId} 1 ${turn.start.toFixed(3)} ${(turn.end - turn.start).toFixed(3)} <NA> <NA> ${turn.speaker} <NA> <NA>`,
    )
    .join("\n");
}

/**
 * Merge adjacent/overlapping turns of the same speaker (cosmetic cleanup used
 * when building reference RTTM from per-speaker segment files).
 *
 * @param {Turn[]} turns
 * @returns {Turn[]}
 */
function mergeAdjacentTurns(turns) {
  if (turns.length === 0) return [];
  const sorted = [...turns].sort((a, b) => a.start - b.start || a.end - b.end);
  /** @type {Turn[]} */
  const merged = [{ ...sorted[0] }];
  for (const turn of sorted.slice(1)) {
    const last = merged[merged.length - 1];
    if (turn.speaker === last.speaker && turn.start <= last.end) {
      last.end = Math.max(last.end, turn.end);
    } else {
      merged.push({ ...turn });
    }
  }
  return merged;
}

module.exports = { parseRttm, serializeRttm, mergeAdjacentTurns };

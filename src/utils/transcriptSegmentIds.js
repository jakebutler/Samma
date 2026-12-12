export const mintSegmentId = () => crypto.randomUUID();

// Legacy rows have no capture id. Hash [position, timestamp, text] with FNV-1a
// over UTF-16 code units so main and renderer agree synchronously. Speaker
// edits don't affect the hash. Once saved, the id travels with the row.
function legacySegmentId(segment, index) {
  const key = JSON.stringify([index, segment.timestamp, segment.text]);
  let hash = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    hash = Math.imul(hash ^ key.charCodeAt(i), 0x01000193);
  }
  return `legacy-${index}-${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

/**
 * Reserve the first occurrence of every valid id before repairing any row.
 * Even an explicit id equal to a later or earlier repair candidate wins.
 * @template T
 * @param {T[]} segments
 * @param {(segment: T, index: number) => string} [mint]
 * @returns {Array<T & { id: string }>}
 */
export function withTranscriptSegmentIds(segments, mint = legacySegmentId) {
  const owners = new Map();
  segments.forEach(({ id }, index) => {
    if (typeof id === "string" && id.length && id === id.trim() && !owners.has(id)) {
      owners.set(id, index);
    }
  });
  if (owners.size === segments.length) return segments;

  return segments.map((segment, index) => {
    if (owners.get(segment.id) === index) return segment;
    const base = mint(segment, index);
    let id = base;
    for (let suffix = 1; owners.has(id); suffix++) id = `${base}-${suffix}`;
    owners.set(id, index);
    return { ...segment, id };
  });
}

// ESM like speakerIdentity.js: the note editor imports it; main loads it via require(esm).

import { isPersonId } from "./speakerIdentity.js";

// The same weak hash the note summary uses to decide it is stale. A mismatch
// with enhanced_at_content_hash is the existing stale signal; there is no
// separate flag. Keep this identical to that comparison.
export function summaryContentHash(content) {
  const text = content ?? "";
  return String(text.length) + "-" + text.slice(0, 50);
}

/**
 * A speaker correction can rename someone past the first 50 characters without
 * changing the length, which this hash would miss. When the transcript changed
 * and the hash would still match a generated summary, return a different value
 * for the same column so the note offers regenerate.
 */
export function summaryHashIfHiddenChange({
  storedHash,
  enhancedContent,
  content,
  previousTranscript,
  nextTranscript,
  nextHash,
}) {
  if (nextHash !== undefined) return undefined;
  if (!enhancedContent || !storedHash) return undefined;
  if (nextTranscript === previousTranscript) return undefined;
  const current = summaryContentHash(`${content ?? ""}\n${nextTranscript ?? ""}`);
  if (current !== storedHash) return undefined;
  return `${storedHash}\nstale`;
}

export function parsePeoplePresent(raw) {
  let parsed = raw;
  if (typeof raw === "string") {
    if (!raw.trim()) return [];
    try {
      parsed = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(parsed)) return [];
  const seen = new Set();
  const people = [];
  for (const item of parsed) {
    const personId = item?.personId;
    const name = typeof item?.name === "string" ? item.name.trim() : "";
    if (!isPersonId(personId) || !name || seen.has(personId)) continue;
    seen.add(personId);
    people.push({ personId, name });
  }
  return people;
}

// Sync rejects a people_present value that is not a list of { personId, name }.
// Names are kept so another device can read the note before people sync (#82).
export function readPeoplePresentField(value) {
  if (value == null) return null;
  if (!Array.isArray(value)) throw new Error("invalid_note_fields");
  const seen = new Set();
  const people = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error("invalid_note_fields");
    }
    const name = typeof item.name === "string" ? item.name.trim() : "";
    if (!isPersonId(item.personId) || !name || seen.has(item.personId)) {
      throw new Error("invalid_note_fields");
    }
    seen.add(item.personId);
    people.push({ personId: item.personId, name });
  }
  return people;
}

/**
 * People named on the transcript by person id. Null when this transcript has
 * none, so a save that dropped ids (a peer that has not synced people) leaves
 * the names already stored on the note.
 */
export function peoplePresentFromTranscript(transcript, previousRaw) {
  let segments = transcript;
  if (typeof transcript === "string") {
    if (!transcript.trim()) return null;
    try {
      segments = JSON.parse(transcript);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(segments)) return null;
  const previous = new Map(
    parsePeoplePresent(previousRaw).map((person) => [person.personId, person.name])
  );
  const order = [];
  const names = new Map();
  for (const segment of segments) {
    if (!isPersonId(segment?.personId)) continue;
    const spoken = typeof segment.speakerName === "string" ? segment.speakerName.trim() : "";
    const name = spoken || previous.get(segment.personId) || "";
    if (!name) continue;
    if (!names.has(segment.personId)) order.push(segment.personId);
    names.set(segment.personId, name);
  }
  if (order.length === 0) return null;
  return JSON.stringify(order.map((personId) => ({ personId, name: names.get(personId) })));
}

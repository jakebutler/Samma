// ESM like eventAttendees.js: shared with the renderer; main loads it via require(esm).

import { NON_PERSON_CALENDAR_ADDRESS } from "./eventAttendees.js";

const PERSON_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isPersonId(value) {
  return typeof value === "string" && PERSON_ID.test(value);
}

function normalizeEmail(email) {
  if (typeof email !== "string") return "";
  const trimmed = email.trim().toLowerCase();
  return trimmed.includes("@") ? trimmed : "";
}

function asContact(contact) {
  if (typeof contact === "string") return { email: contact };
  return contact && typeof contact === "object" ? contact : {};
}

/**
 * A room is an invite contact, never a person. Calendar rows flagged `resource`
 * (or Microsoft `type: "resource"`) are rooms, as are known resource domains.
 * A manual participant is a room only when that flag is set.
 */
export function isRoomContact(contact) {
  if (contact == null || contact === "") return false;
  const record = asContact(contact);
  const manual = record.source === "manual" || record.manual === true;
  const flagged = record.resource === true || record.type === "resource";
  if (manual && !flagged) return false;
  if (flagged) return true;
  const email = normalizeEmail(record.email);
  return Boolean(email && NON_PERSON_CALENDAR_ADDRESS.test(email));
}

/**
 * People linked from a note's invite, split by how they are linked.
 * `strong` is a household (non-room) email, in first-seen order. `weak` is a
 * person linked only through a room email on that invite. A room may hold
 * links and is never itself a person id. A person on both stays strong.
 *
 * @param {Array<string | { email?: string, resource?: boolean, source?: string, manual?: boolean, type?: string }>} inviteContacts
 * @param {Array<{ personId?: string, email?: string }>} links
 * @returns {{ strong: string[], weak: string[] }}
 */
export function preferredPersonIdsForInvite(inviteContacts, links) {
  const nonRoomEmails = new Set();
  const roomEmails = new Set();
  for (const contact of inviteContacts || []) {
    const email = normalizeEmail(asContact(contact).email ?? contact);
    if (!email) continue;
    if (isRoomContact(contact)) roomEmails.add(email);
    else nonRoomEmails.add(email);
  }
  const strong = [];
  const strongSeen = new Set();
  const list = links || [];
  for (const link of list) {
    const email = normalizeEmail(link?.email);
    const personId = link?.personId;
    if (!email || !personId || !nonRoomEmails.has(email) || strongSeen.has(personId)) continue;
    strongSeen.add(personId);
    strong.push(personId);
  }
  const weak = [];
  const weakSeen = new Set();
  for (const link of list) {
    const email = normalizeEmail(link?.email);
    const personId = link?.personId;
    if (
      !email ||
      !personId ||
      !roomEmails.has(email) ||
      strongSeen.has(personId) ||
      weakSeen.has(personId)
    )
      continue;
    weakSeen.add(personId);
    weak.push(personId);
  }
  return { strong, weak };
}

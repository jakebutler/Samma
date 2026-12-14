const { parseEventTime } = require("../calendarAvailability");
const { isValidEmailAddress } = require("./emailCompose");

const { NON_PERSON_CALENDAR_ADDRESS } = require("../eventAttendees");

// Spoken names arrive without punctuation: "jean luc" for Jean-Luc, "obrien"
// or "o brien" for O'Brien, "gabe torres" for gabe.torres@.
function normalize(text) {
  return String(text || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[-_.\s]+/g, " ")
    .trim();
}

function parseAttendees(value) {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * The user's own addresses and the rooms stored events flag, lowercased: the
 * calendar accounts, Microsoft aliases and resources (excludedEmails), plus
 * every address a meeting marks as the user (self). find_contact and a note's
 * attendee list both leave these out.
 */
function excludedAddresses({ meetings = [], excludedEmails = [] }) {
  const excluded = new Set(excludedEmails.map((email) => String(email).toLowerCase()));
  for (const row of meetings) {
    for (const attendee of parseAttendees(row.attendees)) {
      if (attendee?.self && typeof attendee.email === "string") {
        excluded.add(attendee.email.toLowerCase());
      }
    }
  }
  return excluded;
}

function isPersonAddress(email) {
  return (
    typeof email === "string" && email.includes("@") && !NON_PERSON_CALENDAR_ADDRESS.test(email)
  );
}

// A display name is one line of plain text for the model's attendee list.
// Invisible format characters (bidi overrides, zero-width joiners) go, and
// so do angle brackets, their look-alikes and anything shaped like an
// address, so a name can't pass itself off as another "Name <address>".
const NAME_BREAKERS = /[\p{Cc}\s<>＜＞﹤﹥˂˃‹›«»〈〉《》⟨⟩]+/gu;
function attendeeName(value) {
  if (typeof value !== "string") return null;
  const name = value
    .replace(/\p{Cf}/gu, "")
    .replace(/\S*[@＠﹫]\S*/g, " ")
    .replace(NAME_BREAKERS, " ")
    .trim();
  return name || null;
}

/**
 * A note's attendees who are other people: never the user (flagged self, or
 * one of their addresses), a room or resource, a non-person calendar address
 * or anything that isn't a valid address. The meeting's organizer, when
 * known, comes last: Outlook and Apple calendars leave them out of the
 * attendees. De-duplicated case-insensitively, in the note's order.
 */
function personAttendees(sources, attendees, { organizerEmail = null } = {}) {
  const list = Array.isArray(attendees) ? attendees : [];
  const excluded = excludedAddresses(sources);
  // A participant flagged as the user excludes that address everywhere, so
  // it can't come back as an identified speaker or as the organizer.
  for (const attendee of list) {
    if (attendee?.self === true && typeof attendee.email === "string") {
      excluded.add(attendee.email.trim().toLowerCase());
    }
  }
  const seen = new Set();
  const people = [];
  const all = [...list, ...(organizerEmail ? [{ email: organizerEmail, displayName: null }] : [])];
  for (const attendee of all) {
    if (!attendee || attendee.self === true || attendee.resource === true) continue;
    const email = typeof attendee.email === "string" ? attendee.email.trim() : "";
    if (!isPersonAddress(email) || !isValidEmailAddress(email)) continue;
    const key = email.toLowerCase();
    if (excluded.has(key) || seen.has(key)) continue;
    seen.add(key);
    people.push({ name: attendeeName(attendee.displayName), email });
  }
  return people;
}

// Speakers named in the note. A profile with no address still counts when it
// is a person: Mom and Dad can share an invite address and stay two people.
function speakerRows(mappings, profiles) {
  const byId = new Map(profiles.map((profile) => [profile.id, profile]));
  const rows = [];
  for (const mapping of mappings) {
    const profile = byId.get(mapping.profile_id);
    if (!profile) continue;
    const email = typeof profile.email === "string" && profile.email !== "" ? profile.email : null;
    const name = attendeeName(profile.display_name) || attendeeName(mapping.display_name);
    const personId = typeof profile.personId === "string" ? profile.personId : null;
    if (!email && !personId) continue;
    if (!email && !name) continue;
    rows.push({ personId, name, email });
  }
  return rows;
}

function asShareCounts(value) {
  if (value instanceof Map) return value;
  if (!value || typeof value !== "object") return new Map();
  return new Map(Object.entries(value));
}

function countFor(counts, email) {
  if (!email) return 0;
  const raw = counts.get(email.toLowerCase());
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

function emailKey(email) {
  return typeof email === "string" ? email.trim().toLowerCase() : "";
}

// The transcript labels the recorder "You". people_present keeps that name
// and has no address, so the label is how that row is recognized.
function isRecorderLabel(name) {
  return attendeeName(name)?.toLowerCase() === "you";
}

// Person ids whose invite link or speaker address is one of the user's.
function personIdsForEmails(rows, excluded) {
  const ids = new Set();
  for (const row of rows) {
    const personId = row?.personId;
    const email = emailKey(row?.email);
    if (personId && email && excluded.has(email)) ids.add(personId);
  }
  return ids;
}

// personId → shared invite addresses that person is linked to.
function linksByPerson(inviteLinks) {
  const byPerson = new Map();
  for (const link of inviteLinks || []) {
    const personId = link?.personId;
    const email = emailKey(link?.email);
    if (!personId || !email) continue;
    let emails = byPerson.get(personId);
    if (!emails) {
      emails = new Set();
      byPerson.set(personId, emails);
    }
    emails.add(email);
  }
  return byPerson;
}

/**
 * Invite contacts stay addressable, and people who spoke stay separate even
 * when they share one address. A shared address is the invite contact for
 * mail, not that person's own inbox.
 */
function notePeople({
  invite = [],
  organizer = [],
  speakers = [],
  present = [],
  shareCounts,
  inviteLinks = [],
  excludePersonIds = new Set(),
} = {}) {
  const counts = asShareCounts(shareCounts);
  const byPerson = new Map();
  const order = [];
  const remember = (personId, name, email) => {
    if (!personId) return false;
    let row = byPerson.get(personId);
    if (!row) {
      row = { personId, name: name || null, email: null };
      byPerson.set(personId, row);
      order.push(personId);
    }
    if (!row.name && name) row.name = name;
    if (!row.email && email) row.email = email;
    return true;
  };
  // people_present names who spoke and carries no address. The recorder is
  // left out by person id (the same addresses that drop their speaker row)
  // and by the "You" label, so they are not added back as an attendee.
  for (const person of present) {
    if (!person || excludePersonIds.has(person.personId) || isRecorderLabel(person.name)) continue;
    remember(person.personId, attendeeName(person.name), null);
  }
  const loose = [];
  for (const speaker of speakers) {
    if (!remember(speaker.personId, speaker.name, speaker.email)) {
      if (speaker.email) loose.push(speaker);
    }
  }

  const owners = new Map();
  for (const id of order) {
    const email = byPerson.get(id).email;
    if (!email) continue;
    const key = email.toLowerCase();
    owners.set(key, (owners.get(key) || 0) + 1);
  }

  const used = new Set();
  const people = [];
  for (const id of order) {
    const row = byPerson.get(id);
    const key = row.email ? row.email.toLowerCase() : "";
    const shares = key ? Math.max(owners.get(key) || 0, countFor(counts, key)) : 0;
    if (key) used.add(key);
    const entry = { name: row.name, email: row.email };
    if (row.personId) entry.personId = row.personId;
    if (shares > 1) entry.sharedEmail = true;
    if (!entry.name && !entry.email) continue;
    people.push(entry);
  }

  // A shared invite address is attached only to people linked to it. Someone
  // else who was present does not inherit that household inbox.
  const linked = linksByPerson(inviteLinks);
  const sharedOnInvite = new Map();
  for (const attendee of invite) {
    const key = emailKey(attendee.email);
    if (key && countFor(counts, key) > 1) sharedOnInvite.set(key, attendee);
  }
  for (const person of people) {
    if (person.email || !person.personId) continue;
    const emails = linked.get(person.personId);
    if (!emails) continue;
    const matches = [];
    for (const key of emails) {
      const attendee = sharedOnInvite.get(key);
      if (attendee) matches.push(attendee);
    }
    if (matches.length !== 1) continue;
    person.email = matches[0].email;
    person.sharedEmail = true;
    used.add(emailKey(matches[0].email));
  }

  const pushAddress = (attendee, { sharedWhenCounted = false } = {}) => {
    const key = attendee.email.toLowerCase();
    if (used.has(key)) return;
    const shared = sharedWhenCounted && countFor(counts, key) > 1;
    people.push(shared ? { ...attendee, sharedEmail: true } : attendee);
    used.add(key);
  };
  for (const attendee of invite) pushAddress(attendee, { sharedWhenCounted: true });

  const looseByEmail = new Map();
  for (const speaker of loose) {
    const key = speaker.email.toLowerCase();
    if (!looseByEmail.has(key)) looseByEmail.set(key, []);
    looseByEmail.get(key).push(speaker);
  }
  for (const [key, rows] of looseByEmail) {
    if (used.has(key)) continue;
    const shares = Math.max(rows.length, countFor(counts, key));
    if (shares > 1) {
      for (const row of rows) {
        people.push({
          name: row.name,
          email: row.email,
          ...(row.personId ? { personId: row.personId } : {}),
          sharedEmail: true,
        });
      }
    } else {
      const row = rows[0];
      people.push({ name: row.name, email: row.email });
    }
    used.add(key);
  }
  for (const attendee of organizer) pushAddress(attendee, { sharedWhenCounted: true });
  return people;
}

/**
 * The note chat's attendee lookup (connector-note-attendees): the note's
 * participants, then the speakers identified in it, then its calendar
 * event's organizer. Besides the stored exclusions, the user's Samma
 * address and their Gmail login's address are theirs too, even when neither
 * is one of their calendar accounts.
 */
function createNoteAttendeesLookup({
  getContactLookupSources,
  getCalendarEventById,
  getSpeakerMappings,
  getSpeakerProfiles,
  getGmailAddress,
  getPeoplePresent,
  getEmailShareCounts,
  getPersonInviteLinks,
}) {
  return async ({ noteId, participants, calendarEventId, selfEmail }) => {
    const sources = getContactLookupSources();
    const gmailAddress = await getGmailAddress();
    // A participant flagged as the user excludes that address for speakers and
    // the organizer too, the same as when they were one list.
    const flaggedSelf = (Array.isArray(participants) ? participants : [])
      .filter((attendee) => attendee?.self === true && typeof attendee.email === "string")
      .map((attendee) => attendee.email);
    const excluded = {
      ...sources,
      excludedEmails: [
        ...(sources.excludedEmails ?? []),
        ...flaggedSelf,
        ...[selfEmail, gmailAddress].filter(Boolean),
      ],
    };
    const calendarEvent = calendarEventId ? getCalendarEventById(calendarEventId) : null;
    const organizerEmail = calendarEvent?.organizer_self ? null : calendarEvent?.organizer_email;
    const rawSpeakers = noteId ? speakerRows(getSpeakerMappings(noteId), getSpeakerProfiles()) : [];
    const inviteLinks = getPersonInviteLinks ? getPersonInviteLinks() : [];
    const selfPersonIds = personIdsForEmails(
      [...rawSpeakers, ...inviteLinks],
      excludedAddresses(excluded)
    );
    const speakers = rawSpeakers
      .map((speaker) => {
        if (selfPersonIds.has(speaker.personId)) return null;
        if (!speaker.email) return speaker;
        const [kept] = personAttendees(excluded, [
          { email: speaker.email, displayName: speaker.name },
        ]);
        return kept ? { ...speaker, name: speaker.name || kept.name, email: kept.email } : null;
      })
      .filter(Boolean);
    return notePeople({
      invite: personAttendees(excluded, participants),
      organizer: personAttendees(excluded, [], { organizerEmail }),
      speakers,
      present: noteId && getPeoplePresent ? getPeoplePresent(noteId) : [],
      shareCounts: getEmailShareCounts ? getEmailShareCounts() : undefined,
      inviteLinks,
      excludePersonIds: selfPersonIds,
    });
  };
}

function collectPeople({ meetings = [], contacts = [], excludedEmails = [] }, now) {
  const excluded = excludedAddresses({ meetings, excludedEmails });
  const people = new Map();

  const remember = (email, name, startTime, isAllDay) => {
    if (!isPersonAddress(email)) return;
    const key = email.toLowerCase();
    let person = people.get(key);
    if (!person) {
      person = { email, name: null, lastMet: null, lastMetTime: null, distance: Infinity };
      people.set(key, person);
    }
    if (!person.name && name) person.name = name;
    // All-day starts are local dates, not UTC midnight.
    const time = parseEventTime(startTime, isAllDay);
    if (time === null) return;
    person.distance = Math.min(person.distance, Math.abs(time - now));
    if (time <= now && (person.lastMetTime === null || time > person.lastMetTime)) {
      person.lastMet = startTime;
      person.lastMetTime = time;
    }
  };

  for (const row of meetings) {
    for (const attendee of parseAttendees(row.attendees)) {
      remember(attendee?.email, attendee?.displayName, row.start_time, row.is_all_day);
    }
    remember(row.organizer_email, null, row.start_time, row.is_all_day);
  }
  // Every sync adds its attendees here and only disconnecting their last
  // source prunes them, so people whose meetings aged out of the calendar
  // cache are still found. They come most recently synced first, which is how
  // ties between them are broken.
  for (const contact of contacts) remember(contact.email, contact.display_name, null);
  for (const email of excluded) people.delete(email);
  return [...people.values()];
}

function score(person, query, queryTokens, typedEmail) {
  if (person.email.toLowerCase() === typedEmail) return 5;
  const name = normalize(person.name);
  const localPart = normalize(person.email.split("@")[0]);
  if (name && name === query) return 4;
  const words = `${name} ${localPart}`.split(" ").filter(Boolean);
  if (queryTokens.every((token) => words.some((word) => word.startsWith(token)))) return 3;
  const compactQuery = query.replace(/ /g, "");
  const compactName = name.replace(/ /g, "");
  if (
    localPart.replace(/ /g, "").startsWith(compactQuery) ||
    compactName.startsWith(compactQuery)
  ) {
    return 2;
  }
  // The domain only counts once the query has an @, or "al" would match
  // everyone at alias.com.
  const address = query.includes("@") ? normalize(person.email) : localPart;
  if (compactName.includes(compactQuery) || address.includes(query)) return 1;
  return 0;
}

/**
 * People matching a name or address in the user's calendar meetings and
 * synced contacts. A typed address ranks its owner first. Ties go to whoever
 * the user meets closest to now, then to whoever was synced most recently;
 * lastMet is the most recent past meeting still on record, or null. hasMore
 * says the limit left matches out, so the model asks for a last name instead
 * of offering the wrong few.
 */
function searchContacts(sources, query, { limit = 5, now = Date.now() } = {}) {
  const normalizedQuery = normalize(query);
  // A query without a letter or digit ("@", "-") would match everyone.
  if (!/[\p{L}\p{N}]/u.test(normalizedQuery)) return { contacts: [], hasMore: false };
  const queryTokens = normalizedQuery.split(" ");
  const typedEmail = String(query).trim().toLowerCase();
  const matches = collectPeople(sources, now)
    .map((person) => ({
      person,
      score: score(person, normalizedQuery, queryTokens, typedEmail),
    }))
    .filter((match) => match.score > 0)
    .sort((a, b) => b.score - a.score || a.person.distance - b.person.distance);
  return {
    contacts: matches
      .slice(0, limit)
      .map(({ person }) => ({ name: person.name, email: person.email, lastMet: person.lastMet })),
    hasMore: matches.length > limit,
  };
}

module.exports = {
  searchContacts,
  excludedAddresses,
  personAttendees,
  notePeople,
  createNoteAttendeesLookup,
};

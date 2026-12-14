import { isPersonId } from "../helpers/speakerIdentity.js";

export interface MentionPerson {
  name: string;
  email: string | null;
  personId?: string | null;
  /** False when the address is a shared invite contact, not this person's inbox. */
  emailUnique?: boolean;
}

export const MENTION_HREF_PREFIX = "mention:";

const sanitizeLabel = (name: string) =>
  name
    .replace(/[[\]\n]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

// encodeURIComponent leaves ( and ) alone, which would end the markdown link early.
const encodeMentionId = (id: string) =>
  encodeURIComponent(id).replace(/[()]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

function mentionKey(person: MentionPerson, label: string): string {
  if (person.personId && isPersonId(person.personId)) return `person:${person.personId}`;
  if (person.email && person.emailUnique !== false) return person.email;
  return label;
}

/** A mention serializes as a plain markdown link, so exports and other markdown
 * consumers degrade to a readable `@Name` link instead of losing the tag.
 * The href is a person id when we have one, an email only when that address
 * belongs to this person alone, and otherwise the name. */
export function buildMentionMarkdown(person: MentionPerson): string {
  const label = sanitizeLabel(person.name);
  return `[@${label}](${MENTION_HREF_PREFIX}${encodeMentionId(mentionKey(person, label))})`;
}

export function mentionHref(person: MentionPerson): string {
  const label = sanitizeLabel(person.name);
  return `${MENTION_HREF_PREFIX}${encodeMentionId(mentionKey(person, label))}`;
}

function decodeMentionId(href: string | null): string | null {
  if (!href?.startsWith(MENTION_HREF_PREFIX)) return null;
  try {
    return decodeURIComponent(href.slice(MENTION_HREF_PREFIX.length));
  } catch {
    return null;
  }
}

export function parseMentionEmail(href: string | null): string | null {
  const id = decodeMentionId(href);
  return id?.includes("@") ? id : null;
}

export function parseMentionPersonId(href: string | null): string | null {
  const id = decodeMentionId(href);
  if (!id?.startsWith("person:")) return null;
  const personId = id.slice("person:".length);
  return isPersonId(personId) ? personId : null;
}

const TASK_OWNER_LINE = /^(\s*[-*]\s*\[[ xX]\]\s+\S.*?)(\s+[—–-]\s+)(\S.*?)\s*$/;
const OWNER_SPLIT = /\s*(?:,|&|\/|\band\b)\s*/i;

interface NameIndex {
  byFullName: Map<string, MentionPerson | null>;
  byFirstName: Map<string, MentionPerson | null>;
}

function buildNameIndex(people: MentionPerson[]): NameIndex {
  const byFullName = new Map<string, MentionPerson | null>();
  for (const person of people) {
    const name = sanitizeLabel(person.name).toLowerCase();
    if (!name) continue;
    if (!byFullName.has(name)) {
      byFullName.set(name, person);
      continue;
    }
    const existing = byFullName.get(name);
    if (!existing) continue;
    const samePerson =
      existing.personId && person.personId
        ? existing.personId === person.personId
        : (existing.email?.trim().toLowerCase() || "") ===
          (person.email?.trim().toLowerCase() || "");
    if (!samePerson) byFullName.set(name, null);
  }
  // First names resolve only when unambiguous across all known people.
  const byFirstName = new Map<string, MentionPerson | null>();
  for (const [fullName, person] of byFullName) {
    const first = fullName.split(" ")[0];
    byFirstName.set(first, byFirstName.has(first) ? null : person);
  }
  return { byFullName, byFirstName };
}

function matchOwner(raw: string, index: NameIndex): MentionPerson | null {
  const owner = raw.trim().replace(/^@/, "").replace(/[.:]$/, "").toLowerCase();
  if (!owner) return null;
  return (
    (index.byFullName.has(owner) ? index.byFullName.get(owner) : index.byFirstName.get(owner)) ??
    null
  );
}

/**
 * Converts the trailing owner of `- [ ] Action — Owner` checkbox lines into
 * mention links when the owner matches a known person, so generated action
 * items render as tagged owner chips in the editor. Lines with unknown or
 * ambiguous owners are left untouched.
 */
export function tagActionItemOwners(markdown: string, people: MentionPerson[]): string {
  if (!markdown || people.length === 0) return markdown;
  const index = buildNameIndex(people);
  if (index.byFullName.size === 0) return markdown;

  return markdown
    .split("\n")
    .map((line) => {
      if (line.includes(MENTION_HREF_PREFIX)) return line;
      const match = line.match(TASK_OWNER_LINE);
      if (!match) return line;
      const [, task, separator, ownerText] = match;
      const parts = ownerText.split(OWNER_SPLIT).filter(Boolean);
      if (parts.length === 0) return line;
      const owners = parts.map((part) => matchOwner(part, index));
      if (owners.some((owner) => owner == null)) return line;
      return `${task}${separator}${owners
        .map((owner) => buildMentionMarkdown(owner as MentionPerson))
        .join(", ")}`;
    })
    .join("\n");
}

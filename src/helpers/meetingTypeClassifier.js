// Which kind of meeting this is, worked out from its calendar title, so the
// after-action report comes from that type's template. Pure: the report
// trigger, the note editor and the tests all resolve the type the same way.
//
// The four report types are the spec's (build spec, section 04, draft template
// defaults). "general" is the default when nothing matches: generic notes
// only, no typed report.

export const MEETING_TYPES = [
  "standup_1on1",
  "tech_design_review",
  "sales_prospect",
  "discovery_support",
  "general",
];

export const REPORT_MEETING_TYPES = MEETING_TYPES.filter((type) => type !== "general");

// Scan order is the tie-break when a title matches two types: the earlier
// entries' words are the more specific markers. A "design review" must not
// fall to a broader list that shares one of its words.
const KEYWORD_LISTS = [
  {
    type: "standup_1on1",
    keywords: [
      "standup",
      "stand up",
      "stand-up",
      "scrum",
      "daily",
      "weekly",
      "checkin",
      "check in",
      "check-in",
      "1:1",
      "1-1",
      "1on1",
      "one on one",
      "one-on-one",
      "all-hands",
      "all hands",
      "allhands",
      "townhall",
      "town hall",
    ],
  },
  {
    type: "tech_design_review",
    keywords: [
      "review",
      "retrospective",
      "retro",
      "postmortem",
      "post-mortem",
      "architecture",
      "design",
      "tech",
      "technical",
      "rfc",
      "walkthrough",
      "spec",
    ],
  },
  {
    type: "discovery_support",
    keywords: [
      "discovery",
      "support",
      "customer",
      "interview",
      "user research",
      "feedback",
      "workshop",
    ],
  },
  {
    type: "sales_prospect",
    keywords: [
      "sales",
      "prospect",
      "demo",
      "pitch",
      "pricing",
      "proposal",
      "quote",
      "contract",
      "renewal",
      "upsell",
      "closing",
    ],
  },
];

// A keyword matches whole words ("review", not "interviewer"), so the match is
// a word boundary on either side. "1:1" keeps its punctuation: the boundaries
// sit around the digits.
function keywordPattern(keyword) {
  const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/ /g, "\\s+");
  return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "u");
}

const PATTERNS = KEYWORD_LISTS.map(({ type, keywords }) => ({
  type,
  patterns: keywords.map(keywordPattern),
}));

const normalizeTitle = (title) =>
  String(title ?? "")
    .normalize("NFC")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();

/**
 * The meeting type a calendar title suggests, or "general" when none does.
 * Case, whitespace and punctuation noise ("Stand-Up  1:1!") never change the
 * answer.
 */
export function classifyMeetingType(title) {
  const normalized = normalizeTitle(title);
  if (!normalized) return "general";
  for (const { type, patterns } of PATTERNS) {
    if (patterns.some((pattern) => pattern.test(normalized))) return type;
  }
  return "general";
}

/**
 * The note's meeting type: a manual override wins over the keyword result,
 * and an unknown override value falls through to classification rather than
 * poisoning the note. Pass the calendar event's title when the note has one;
 * the note title is the fallback the caller chooses.
 */
export function resolveMeetingType({ override, calendarTitle } = {}) {
  if (typeof override === "string" && REPORT_MEETING_TYPES.includes(override)) {
    return override;
  }
  return classifyMeetingType(calendarTitle);
}

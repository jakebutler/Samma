const { classifyMeetingType, resolveMeetingType, REPORT_MEETING_TYPES } = require("../../src/helpers/meetingTypeClassifier.js");
const { MEETING_TYPE_TEMPLATE_KEYS, BUILTIN_ACTIONS } = require("../../src/helpers/builtinActions.js");

const assert = require("node:assert/strict");
const { test, describe } = require("node:test");

describe("classifyMeetingType", () => {
  test("classifies standup and 1:1 titles, including all-hands", () => {
    assert.equal(classifyMeetingType("Daily Standup"), "standup_1on1");
    assert.equal(classifyMeetingType("Weekly scrum"), "standup_1on1");
    assert.equal(classifyMeetingType("1:1 with Sarah"), "standup_1on1");
    assert.equal(classifyMeetingType("One-on-one"), "standup_1on1");
    assert.equal(classifyMeetingType("Q4 All-Hands"), "standup_1on1");
    assert.equal(classifyMeetingType("Town hall"), "standup_1on1");
  });

  test("classifies technical and design reviews", () => {
    assert.equal(classifyMeetingType("Design review: onboarding"), "tech_design_review");
    assert.equal(classifyMeetingType("Architecture RFC"), "tech_design_review");
    assert.equal(classifyMeetingType("Sprint retrospective"), "tech_design_review");
    assert.equal(classifyMeetingType("API walkthrough"), "tech_design_review");
  });

  test("classifies sales and prospect calls", () => {
    assert.equal(classifyMeetingType("Acme demo"), "sales_prospect");
    assert.equal(classifyMeetingType("Pricing discussion with Acme"), "sales_prospect");
    assert.equal(classifyMeetingType("Contract negotiation"), "sales_prospect");
  });

  test("classifies discovery and support conversations", () => {
    assert.equal(classifyMeetingType("Customer discovery call"), "discovery_support");
    assert.equal(classifyMeetingType("Support escalation"), "discovery_support");
    assert.equal(classifyMeetingType("User interview #12"), "discovery_support");
  });

  test("defaults to general for unmatched and empty titles", () => {
    assert.equal(classifyMeetingType("Coffee chat"), "general");
    assert.equal(classifyMeetingType(""), "general");
    assert.equal(classifyMeetingType(null), "general");
    assert.equal(classifyMeetingType(undefined), "general");
  });

  test("is immune to case, whitespace and punctuation noise", () => {
    assert.equal(classifyMeetingType("  STAND-UP!  "), "standup_1on1");
    assert.equal(classifyMeetingType("design   Review."), "tech_design_review");
    assert.equal(classifyMeetingType("1:1"), "standup_1on1");
  });

  test("matches whole words only", () => {
    // "interviewer" must not hit the interview keyword.
    assert.equal(classifyMeetingType("Interviewer sync"), "general");
  });
});

describe("resolveMeetingType", () => {
  test("a manual override wins over the calendar title", () => {
    assert.equal(resolveMeetingType({ override: "sales_prospect", calendarTitle: "Daily standup" }), "sales_prospect");
    assert.equal(resolveMeetingType({ override: "discovery_support", calendarTitle: "Acme demo" }), "discovery_support");
  });

  test("falls back to the calendar title without an override", () => {
    assert.equal(resolveMeetingType({ override: null, calendarTitle: "Design review" }), "tech_design_review");
    assert.equal(resolveMeetingType({ calendarTitle: "Standup" }), "standup_1on1");
  });

  test("an unknown override value falls through to classification", () => {
    assert.equal(resolveMeetingType({ override: "board_meeting", calendarTitle: "Standup" }), "standup_1on1");
  });

  test("defaults to general with nothing to go on", () => {
    assert.equal(resolveMeetingType({}), "general");
    assert.equal(resolveMeetingType(), "general");
  });

  test("only report types can be overrides", () => {
    assert.deepEqual(REPORT_MEETING_TYPES, ["standup_1on1", "tech_design_review", "sales_prospect", "discovery_support"]);
  });
});

describe("meeting types to templates", () => {
  test("every report type maps to a registered built-in template", () => {
    const keys = new Set(BUILTIN_ACTIONS.map((action) => action.translationKey));
    for (const type of REPORT_MEETING_TYPES) {
      const templateKey = MEETING_TYPE_TEMPLATE_KEYS[type];
      assert.ok(templateKey, `${type} maps to a template key`);
      assert.ok(keys.has(templateKey), `${templateKey} is a registered built-in`);
    }
  });

  test("general has no template (generic notes only)", () => {
    assert.equal(MEETING_TYPE_TEMPLATE_KEYS.general, undefined);
  });
});

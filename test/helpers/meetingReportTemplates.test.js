const { MEETING_TYPE_TEMPLATE_KEYS, BUILTIN_ACTIONS } = require("../../src/helpers/builtinActions.js");
const { compileTemplatePrompt, buildNoteRunInput, normalizeSections } = require("../../src/helpers/templatePrompts.js");
const { classifyMeetingType } = require("../../src/helpers/meetingTypeClassifier.js");

const assert = require("node:assert/strict");
const { test, describe } = require("node:test");

// Each spec report type's template renders from the note's own material
// (notes, meeting context, transcript) through the existing action pipeline —
// the same compileTemplatePrompt the note editor uses.
const templateByKey = (key) => {
  const template = BUILTIN_ACTIONS.find(
    (action) => action.kind === "template" && action.translationKey === key
  );
  assert.ok(template, `${key} registered as a template`);
  return template;
};

const headingsOf = (template) =>
  normalizeSections(template.sections).map((s) => s.heading);

describe("typed after-action report templates (build spec section 04)", () => {
  const templateFor = (title) => {
    const type = classifyMeetingType(title);
    const template = templateByKey(MEETING_TYPE_TEMPLATE_KEYS[type]);
    return { type, template };
  };

  test("a standup compiles to the spec's standup/1:1 skeleton", () => {
    const { template } = templateFor("Daily standup");
    const headings = headingsOf(template);
    assert.ok(headings.some((h) => /Updates by Person/i.test(h)), "updates by person");
    assert.ok(headings.some((h) => /Blockers/i.test(h)), "blockers");
    assert.ok(headings.some((h) => /Decisions/i.test(h)), "decisions");
    assert.ok(headings.some((h) => /Action Items/i.test(h)), "action items");
    assert.ok(headings.some((h) => /Follow-ups for Next Time/i.test(h)), "follow-ups");
  });

  test("a design review compiles to proposal/decisions/concerns/action-items/open-questions", () => {
    const { template } = templateFor("Design review");
    const headings = headingsOf(template);
    assert.ok(headings.some((h) => /Proposal Reviewed/i.test(h)));
    assert.ok(headings.some((h) => /Decisions Made/i.test(h)));
    assert.ok(headings.some((h) => /Open Concerns/i.test(h)));
    assert.ok(headings.some((h) => /Action Items/i.test(h)));
    assert.ok(headings.some((h) => /Open Questions/i.test(h)));
  });

  test("a sales call compiles to asked/pains/objections/next-step/follow-up-email", () => {
    const { template } = templateFor("Acme demo");
    const headings = headingsOf(template);
    assert.ok(headings.some((h) => /Summary of What Was Asked/i.test(h)));
    assert.ok(headings.some((h) => /Pains Stated/i.test(h)));
    assert.ok(headings.some((h) => /Objections and Our Answers/i.test(h)));
    assert.ok(headings.some((h) => /Next Step and Owner/i.test(h)));
    assert.ok(headings.some((h) => /Follow-up Email Draft/i.test(h)));
  });

  test("a discovery call compiles to who/pains/workarounds/requests/touchpoint", () => {
    const { template } = templateFor("Customer discovery call");
    const headings = headingsOf(template);
    assert.ok(headings.some((h) => /Who They Are/i.test(h)));
    assert.ok(headings.some((h) => /^Pains$/i.test(h)));
    assert.ok(headings.some((h) => /Current Workarounds/i.test(h)));
    assert.ok(headings.some((h) => /Feature Requests Logged/i.test(h)));
    assert.ok(headings.some((h) => /Suggested Next Touchpoint/i.test(h)));
  });

  test("every template compiles into a prompt that carries its sections and material preambles", () => {
    for (const type of ["standup_1on1", "tech_design_review", "sales_prospect", "discovery_support"]) {
      const template = templateByKey(MEETING_TYPE_TEMPLATE_KEYS[type]);
      const prompt = compileTemplatePrompt(template, {
        isMeetingNote: true,
      });
      for (const { heading } of normalizeSections(template.sections)) {
        assert.ok(prompt.includes(`## ${heading}`), `${type}: "${heading}" in compiled prompt`);
      }
      assert.ok(prompt.includes("TEMPLATE INSTRUCTIONS"), `${type}: template context wired`);
      // Report generation feeds the note's own material: notes, meeting
      // context and transcript.
      const runInput = buildNoteRunInput(template, {
        notes: "Jake: shipping reports today",
        meetingContext: "## Meeting Context\nInvited participants: Sarah.",
        transcript: "Jake: shipping reports today\nSarah: looks good",
      });
      assert.ok(
        runInput.input.includes("shipping reports today") &&
          runInput.input.includes("Invited participants: Sarah."),
        `${type}: notes, context and transcript all reach the template`
      );
      assert.equal(runInput.fromSummary, false, `${type}: reports run from material, not a summary`);
    }
  });

  test("compiled prompts keep the shared source-fidelity rule", () => {
    const { template } = templateFor("Daily standup");
    const prompt = compileTemplatePrompt(template, { isMeetingNote: true });
    assert.ok(prompt.length > 0);
    assert.match(prompt, /SOURCE|fidelity|Do not invent|only what the material supports/i);
  });
});

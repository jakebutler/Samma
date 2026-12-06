const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

// Phase 4b: the note view's premium choice arms a recording; when a premium
// transcript replaces a note's transcript after its report was built, the
// report regenerates. The arm/consume contract is PR 4a's leaf module; the
// trigger's consumption happens inside its closure, so — like
// meetingStreamingWiring.test.js — the call site is pinned at source level.

const {
  premiumTranscriptReplacedNote,
  consumePremiumRegeneration,
} = require("../../src/stores/meetingPremiumRegeneration.ts");

test("an armed regeneration is consumed exactly once", () => {
  const noteId = 9001;
  premiumTranscriptReplacedNote(noteId);
  assert.equal(consumePremiumRegeneration(noteId), true, "first consume takes the arm");
  assert.equal(
    consumePremiumRegeneration(noteId),
    false,
    "a second consume finds nothing — one regeneration per swap"
  );
});

test("consuming an unarmed note is a no-op", () => {
  assert.equal(consumePremiumRegeneration(987654), false);
});

test("the report trigger consumes the arm before any early-return gate", () => {
  const source = fs.readFileSync(
    path.join(__dirname, "../../src/stores/meetingReportTrigger.ts"),
    "utf8"
  );
  const consumeAt = source.indexOf(
    "const premiumRegeneration = consumePremiumRegeneration(note.id)"
  );
  assert.ok(consumeAt > 0, "the trigger consumes the regeneration arm");
  // Every gate that could skip generation must come after the consume, or a
  // late premium transcript would silently keep a report built from the
  // local transcript.
  for (const gate of [
    "if (note.enhanced_content?.trim() || note.enhancement_template_id) {",
    "if (!transcript.trim() && !note.content?.trim()) return;",
    "if (generatedNoteIds.has(note.id) && !overrideChanged && !premiumRegeneration) return;",
  ]) {
    const gateAt = source.indexOf(gate);
    assert.ok(gateAt > consumeAt, `gate follows the consume: ${gate.slice(0, 50)}`);
  }
});

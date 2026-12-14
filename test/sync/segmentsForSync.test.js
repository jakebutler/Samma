const test = require("node:test");
const assert = require("node:assert/strict");

const {
  segmentsForSync,
  transcriptFormatDecision,
} = require("../../src/helpers/sync/adapters/transcriptEdition");

test("format 1 drops personId and format 2 keeps it, and both drop biometrics", () => {
  const mom = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const raw = JSON.stringify([
    {
      id: "s1",
      text: "hi",
      speaker: "speaker_0",
      speakerName: "Mom",
      personId: mom,
      suggestedProfileId: 4,
      embedding: [1, 2],
      evidenceId: "evidence-1",
      voice_evidence: { id: "evidence-1", embedding: [1, 2] },
      profile_id: 9,
    },
  ]);
  const format1 = segmentsForSync(raw, 1);
  const format2 = segmentsForSync(raw);
  assert.equal(format1.length, 1);
  assert.equal(Object.hasOwn(format1[0], "personId"), false);
  assert.equal(format2[0].personId, mom);
  assert.equal(format2[0].speakerName, "Mom");
  assert.equal(format2[0].text, "hi");
  for (const segments of [format1, format2]) {
    assert.equal(Object.hasOwn(segments[0], "suggestedProfileId"), false);
    assert.equal(Object.hasOwn(segments[0], "embedding"), false);
    assert.equal(Object.hasOwn(segments[0], "evidenceId"), false);
    assert.equal(Object.hasOwn(segments[0], "voice_evidence"), false);
    assert.equal(Object.hasOwn(segments[0], "profile_id"), false);
  }
  assert.equal(
    segmentsForSync(JSON.stringify([{ text: "hi", personId: "not-a-uuid" }]))[0].personId,
    undefined
  );
});

test("a reader that stops at format 1 parks format 2 without treating it as corrupt", () => {
  assert.equal(transcriptFormatDecision(1, 1), "apply");
  assert.equal(transcriptFormatDecision(2, 1), "park");
  assert.equal(transcriptFormatDecision(2, 2), "apply");
  assert.equal(transcriptFormatDecision(3, 2), "park");
  assert.equal(transcriptFormatDecision(0, 2), "invalid");
});

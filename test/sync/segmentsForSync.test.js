const test = require("node:test");
const assert = require("node:assert/strict");

const { segmentsForSync } = require("../../src/helpers/sync/adapters/transcriptEdition");

test("segmentsForSync drops personId while format 1 is what this build writes", () => {
  const mom = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const segments = segmentsForSync(
    JSON.stringify([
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
      },
    ])
  );
  assert.equal(segments.length, 1);
  assert.equal(Object.hasOwn(segments[0], "personId"), false);
  assert.equal(segments[0].speakerName, "Mom");
  assert.equal(segments[0].text, "hi");
  assert.equal(Object.hasOwn(segments[0], "suggestedProfileId"), false);
  assert.equal(Object.hasOwn(segments[0], "embedding"), false);
  assert.equal(Object.hasOwn(segments[0], "evidenceId"), false);
  assert.equal(Object.hasOwn(segments[0], "voice_evidence"), false);
});

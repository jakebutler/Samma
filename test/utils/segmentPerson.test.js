const test = require("node:test");
const assert = require("node:assert/strict");

const mom = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

const load = async (specifier) => {
  const loaded = await import(specifier);
  return loaded.default || loaded;
};

test("a segment personId names that person, and a missing person falls back to speakerName", async () => {
  const { normalizeTranscriptSegment, resolveSegmentDisplayName, serializeTranscriptSegments } =
    await load("../../src/utils/transcriptSpeakerState.ts");
  const { parseTranscriptSegments } = await load("../../src/utils/parseTranscriptSegments.ts");

  const named = normalizeTranscriptSegment({
    id: "s1",
    text: "hi",
    source: "system",
    speakerName: "Speaker 2",
    personId: mom,
  });
  assert.equal(named.personId, mom);
  assert.equal(resolveSegmentDisplayName(named, { [mom]: { displayName: "Mom" } }), "Mom");
  assert.equal(resolveSegmentDisplayName(named, {}), "Speaker 2");
  assert.equal(resolveSegmentDisplayName(named, { [mom]: { displayName: "  " } }), "Speaker 2");

  const dropped = normalizeTranscriptSegment({ ...named, personId: "not-a-uuid" });
  assert.equal(dropped.personId, undefined);
  assert.equal(resolveSegmentDisplayName(dropped, { [mom]: { displayName: "Mom" } }), "Speaker 2");

  const raw = serializeTranscriptSegments([named]);
  const [parsed] = parseTranscriptSegments(raw);
  assert.equal(parsed.personId, mom);
  assert.equal(parsed.speakerName, "Speaker 2");
  assert.equal(resolveSegmentDisplayName(parsed, {}), "Speaker 2");
});

test("relabeling a segment by name clears its personId", async () => {
  const {
    applyTranscriptSpeakerPatch,
    lockTranscriptSpeaker,
    mergeTranscriptSegments,
    resolveSegmentDisplayName,
  } = await load("../../src/utils/transcriptSpeakerState.ts");
  const segment = {
    id: "s1",
    text: "hi",
    source: "system",
    speaker: "speaker_0",
    speakerName: "Mom",
    personId: mom,
  };
  const people = { [mom]: { displayName: "Mom" } };

  const locked = lockTranscriptSpeaker(segment, { speakerName: "Dad" });
  assert.equal(locked.personId, undefined);
  assert.equal(locked.speakerName, "Dad");
  assert.equal(resolveSegmentDisplayName(locked, people), "Dad");

  const patched = applyTranscriptSpeakerPatch(segment, { speakerName: "Dad" });
  assert.equal(patched.personId, undefined);
  assert.equal(resolveSegmentDisplayName(patched, people), "Dad");

  const kept = lockTranscriptSpeaker(segment, { speakerName: "Mom" });
  assert.equal(kept.personId, mom);
  assert.equal(resolveSegmentDisplayName(kept, people), "Mom");

  const [merged] = mergeTranscriptSegments(
    [segment],
    [{ id: "s1", text: "hi", source: "system", speaker: "speaker_0", speakerName: "Dad" }]
  );
  assert.equal(merged.speakerName, "Dad");
  assert.equal(merged.personId, undefined);
  assert.equal(resolveSegmentDisplayName(merged, people), "Dad");
});

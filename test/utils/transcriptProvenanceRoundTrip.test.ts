const test = require("node:test");
const assert = require("node:assert/strict");

const load = () => import("../../src/utils/parseTranscriptSegments.ts");
const loadSpeakerState = () => import("../../src/utils/transcriptSpeakerState.ts");

// The provenance field must survive a full serialize → parse round trip.
// The parse map whitelists each field by hand, so a field added to the store
// interface but missed here (or in the serializer) drops silently on reload —
// the exact failure the Phase 4 findings doc flags as the top silent risk.

test("transcriptionSource survives serialize → parse unchanged", async () => {
  const { serializeTranscriptSegments } = await loadSpeakerState();
  const { parseTranscriptSegments } = await load();

  const segments = [
    {
      id: "a",
      text: "hello",
      source: "system",
      timestamp: 1_000,
      endTimestamp: 2_000,
      speaker: "A",
      transcriptionSource: "assemblyai",
    },
    {
      id: "b",
      text: "and the answer",
      source: "mic",
      timestamp: 2_500,
      transcriptionSource: "scribe",
    },
    // A pre-premium seed row: no provenance at all is valid and stays absent.
    { id: "c", text: "carried over", source: "system", timestamp: 500 },
  ];

  const parsed = parseTranscriptSegments(serializeTranscriptSegments(segments));

  assert.equal(parsed.length, 3);
  assert.equal(parsed[0].transcriptionSource, "assemblyai");
  assert.equal(parsed[1].transcriptionSource, "scribe");
  assert.equal(parsed[2].transcriptionSource, undefined);
});

test("provenance survives the parse → re-serialize round trip too", async () => {
  const { serializeTranscriptSegments } = await loadSpeakerState();
  const { parseTranscriptSegments } = await load();

  const stored = JSON.stringify([
    { text: "kept", source: "system", timestamp: 10, transcriptionSource: "local" },
  ]);

  const parsed = parseTranscriptSegments(stored);
  assert.equal(parsed[0].transcriptionSource, "local");

  const reparsed = parseTranscriptSegments(serializeTranscriptSegments(parsed));
  assert.equal(reparsed[0].transcriptionSource, "local");
});

test("an unknown provenance value does not crash the parser", async () => {
  const { parseTranscriptSegments } = await load();
  const stored = JSON.stringify([
    { text: "odd", source: "system", timestamp: 10, transcriptionSource: "openwhispr" },
  ]);
  const parsed = parseTranscriptSegments(stored);
  assert.equal(parsed[0].transcriptionSource, "openwhispr");
});

test("local fallback tagging keeps every other field intact", async () => {
  const { serializeTranscriptSegments } = await loadSpeakerState();
  const { parseTranscriptSegments } = await load();

  // The failover path maps untagged rows to "local" before persisting; the
  // round trip must not disturb speaker fields on the same rows.
  const segments = [
    {
      id: "s1",
      text: "who said this",
      source: "system",
      timestamp: 3_000,
      speaker: "B",
      speakerName: "Bo",
      transcriptionSource: "local",
    },
  ];

  const parsed = parseTranscriptSegments(serializeTranscriptSegments(segments));
  assert.equal(parsed[0].transcriptionSource, "local");
  assert.equal(parsed[0].speaker, "B");
  assert.equal(parsed[0].speakerName, "Bo");
});

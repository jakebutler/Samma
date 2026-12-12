const test = require("node:test");
const assert = require("node:assert/strict");
const {
  parseTranscriptSegments,
  parseSeedSegments,
} = require("../../src/utils/parseTranscriptSegments.ts");
const {
  applyTranscriptSpeakerPatch,
  lockTranscriptSpeaker,
  mergeTranscriptSegments,
  serializeTranscriptSegments,
} = require("../../src/utils/transcriptSpeakerState.ts");

const ids = (rows) => rows.map((row) => row.id);
const roundTrip = (rows) => parseTranscriptSegments(serializeTranscriptSegments(rows));

test("ids follow speech through renames, corrections, reordering and diarization", () => {
  const rows = roundTrip([
    { id: "a", source: "system", speaker: "speaker_0", text: "First" },
    { id: "b", source: "system", speaker: "speaker_0", text: "Second" },
  ]);
  assert.deepEqual(ids(rows), ["a", "b"]);
  const renamed = rows.map((row) => applyTranscriptSpeakerPatch(row, { speakerName: "Lou" }));
  const corrected = lockTranscriptSpeaker(renamed[1], { speakerName: "Alex" });
  const saved = roundTrip([corrected, renamed[0]]);
  assert.deepEqual(ids(saved), ["b", "a"]);
  const merged = roundTrip(
    mergeTranscriptSegments(saved, [
      { id: "provider-row", source: "system", text: "Second", speaker: "speaker_1" },
    ])
  );
  assert.deepEqual(ids(merged), ["b", "a"]);
  assert.equal(merged[0].speakerName, "Alex");
  assert.equal(merged[0].speakerLocked, true);
  assert.equal(merged[1].speakerName, "Lou");
});

test("legacy ids are deterministic until saved, then independent of text and position", () => {
  const row = { text: "Hello", timestamp: 10, source: "mic" };
  const raw = JSON.stringify([row, row]);
  const parsed = parseTranscriptSegments(raw);
  assert.equal(parsed[0].id, "legacy-0-5044e3be");
  assert.notEqual(parsed[1].id, parsed[0].id);
  assert.deepEqual(ids(parseSeedSegments(raw)), ids(parsed));
  assert.deepEqual(ids(parseTranscriptSegments(raw)), ids(parsed));
  const saved = serializeTranscriptSegments([{ ...parsed[1], text: "Hi" }, parsed[0]]);
  assert.deepEqual(ids(JSON.parse(saved)), ids(parsed).reverse());
  assert.deepEqual(ids(parseTranscriptSegments(saved)), ids(parsed).reverse());
});

test("repairs invalid and duplicate ids without stealing a later stored id", () => {
  const row = { text: "Hello", timestamp: 10, source: "mic" };
  const reserved = parseTranscriptSegments(JSON.stringify([row]))[0].id;
  const raw = JSON.stringify(
    [undefined, reserved, "ok", "ok", "", "   ", 7, null, {}].map((id) => ({ ...row, id }))
  );
  const parsed = parseTranscriptSegments(raw);
  assert.equal(parsed.length, 9);
  assert.equal(parsed[1].id, reserved);
  assert.equal(parsed[2].id, "ok");
  assert.ok(parsed.every(({ id }) => typeof id === "string" && id.trim()));
  assert.equal(new Set(ids(parsed)).size, parsed.length);
  assert.deepEqual(ids(parseTranscriptSegments(raw)), ids(parsed));
  assert.deepEqual(ids(roundTrip(parsed)), ids(parsed));
});

test("each plain-text conversion gets a fresh id that survives its first save", () => {
  const seed = parseSeedSegments("Plain words");
  assert.notEqual(seed[0].id, parseSeedSegments("Plain words")[0].id);
  assert.deepEqual(ids(roundTrip(seed)), ids(seed));
});

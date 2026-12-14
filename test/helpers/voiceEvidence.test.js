const test = require("node:test");
const assert = require("node:assert/strict");

const {
  evidenceForLine,
  recordsFromSegmentEmbeddings,
  captureRecordsFromVoices,
  stashUploadEvidence,
  dropStashedEvidence,
  claimStashedEvidence,
  evidenceSegmentsForProvider,
  MAX_EMBEDDING_BYTES,
} = require("../../src/helpers/voiceEvidence");
const { createMeetingCaptureClock } = require("../../src/helpers/meetingCaptureClock");

const embedding = new Float32Array([0.25, 0.5]);

test("a line takes evidence that covers at least half of it", () => {
  const line = { startMs: 0, endMs: 1000 };
  const rows = [
    { id: "half", startMs: 0, endMs: 500 },
    { id: "under", startMs: 0, endMs: 499 },
    { id: "covers", startMs: 100, endMs: 2000 },
    { id: "miss", startMs: 2000, endMs: 3000 },
  ];
  assert.deepEqual(
    evidenceForLine(line, rows).map((row) => row.id),
    ["half", "covers"]
  );
});

test("a line with no duration matches nothing", () => {
  assert.deepEqual(evidenceForLine({ startMs: 10, endMs: 10 }, [{ startMs: 0, endMs: 20 }]), []);
  assert.deepEqual(evidenceForLine(null, [{ startMs: 0, endMs: 20 }]), []);
});

test("evidence ids stay on the pre-fold segment, and the cluster id is only an attribute", () => {
  const voices = {
    segments: [{ speaker: "raw_b", start: 1, end: 3.5, embedding }],
  };
  const [captured] = captureRecordsFromVoices({
    noteId: 4,
    sessionId: "diar-1",
    voices,
    idFor: () => "evidence-1",
  });
  assert.equal(captured.id, "evidence-1");
  assert.equal(captured.clusterId, "raw_b");
  assert.equal(captured.startMs, 1000);
  assert.equal(captured.endMs, 3500);
  assert.equal(captured.anchorMs, null);
  assert.equal(captured.source, "upload");
  assert.equal(captured.embedding.length, embedding.byteLength);
  assert.ok(captured.embedding.length <= MAX_EMBEDDING_BYTES);

  const [relabeled] = recordsFromSegmentEmbeddings({
    noteId: 4,
    sessionId: "diar-1",
    segments: [{ id: "evidence-1", speaker: "folded_a", start: 1, end: 3.5, embedding }],
  });
  assert.equal(relabeled.id, "evidence-1");
  assert.equal(relabeled.clusterId, "folded_a");
});

test("meeting evidence is the embed window on the capture clock", () => {
  const anchor = 1_792_414_000_000;
  const clock = createMeetingCaptureClock();
  // One second of audio, then a pause, then more audio. File offsets stay
  // compact; elapsed time includes the pause.
  clock.append(Buffer.alloc(48000), anchor);
  clock.append(Buffer.alloc(48000 * 6), anchor + 60000);
  const [captured] = captureRecordsFromVoices({
    noteId: 4,
    sessionId: "diar-1",
    voices: { segments: [{ speaker: "a", start: 1, end: 4, embedding }] },
    idFor: () => "evidence-clock",
    source: "system",
    captureClock: clock,
  });
  assert.equal(captured.startMs, 60000);
  assert.equal(captured.endMs, 63000);
  assert.equal(captured.anchorMs, anchor);
  assert.equal(captured.source, "system");
});

test("an audio-sized blob is not evidence", () => {
  const records = recordsFromSegmentEmbeddings({
    noteId: 1,
    sessionId: "s",
    segments: [
      { speaker: "a", start: 0, end: 2, embedding: Buffer.alloc(MAX_EMBEDDING_BYTES + 4) },
    ],
  });
  assert.equal(records.length, 0);
});

test("a stash is claimed once onto the note and keeps the pre-fold cluster", () => {
  const db = {
    rows: [],
    replaceVoiceEvidence(noteId, sessionId, records) {
      this.rows.push({ noteId, sessionId, records });
      return { success: true, count: records.length };
    },
  };
  assert.equal(
    stashUploadEvidence("req-1", [{ speaker: "raw_b", start: 0, end: 2, embedding }]),
    true
  );
  const claimed = claimStashedEvidence(db, "req-1", 9);
  assert.equal(claimed.claimed, true);
  assert.equal(claimed.count, 1);
  assert.equal(db.rows[0].noteId, 9);
  assert.equal(db.rows[0].sessionId, "req-1");
  assert.equal(db.rows[0].records[0].clusterId, "raw_b");
  assert.equal(claimStashedEvidence(db, "req-1", 9).claimed, false);
});

test("dropping a stash leaves nothing to claim", () => {
  stashUploadEvidence("req-drop", [{ speaker: "a", start: 0, end: 2, embedding }]);
  assert.equal(dropStashedEvidence("req-drop"), true);
  assert.equal(claimStashedEvidence({ replaceVoiceEvidence() {} }, "req-drop", 1).claimed, false);
});

test("provider segments are evidence only when the local speaker model is present", async () => {
  let calls = 0;
  const extract = async () => {
    calls += 1;
    return { segments: [{ speaker: "A", start: 0, end: 2, embedding }] };
  };
  assert.deepEqual(
    await evidenceSegmentsForProvider({
      modelAvailable: false,
      segments: [{ speaker: "A" }],
      extract,
    }),
    []
  );
  assert.equal(calls, 0);
  const embedded = await evidenceSegmentsForProvider({
    modelAvailable: true,
    segments: [{ speaker: "A", start: 0, end: 2 }],
    extract,
  });
  assert.equal(calls, 1);
  assert.equal(embedded[0].speaker, "A");
});

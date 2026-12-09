// Synthetic summaries of independent recordings; no private media or model calls.
const startedAtMs = Date.UTC(2026, 11, 8, 10, 15);
const ready = {
  id: "11111111-1111-4111-8111-111111111111",
  title: "Tutorial",
  startedAtMs,
  stoppedAtMs: startedAtMs + 65000,
  durationMs: 65000,
  bytes: 1536,
  phase: "ready",
  failure: null,
  recordingInterrupted: false,
  hasTranscript: false,
  noteId: null,
  busy: false,
  actions: ["retry", "discard"],
};
const writerFailed = {
  ...ready,
  id: "22222222-2222-4222-8222-222222222222",
  startedAtMs: startedAtMs + 100000,
  phase: "writing",
  hasTranscript: true,
  failure: { stage: "write", code: "writer_model_missing" },
  actions: ["retry", "chooseWriter", "saveBasic", "discard"],
};
const exportPending = {
  ...ready,
  phase: "exporting",
  hasTranscript: true,
  noteId: 77,
  failure: { stage: "export", code: "export_failed" },
  actions: ["retry", "openNote", "discard"],
};
module.exports = { ready, writerFailed, exportPending };

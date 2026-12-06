const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

const originalLoad = Module._load;

Module._load = function loadWithElectronStub(request, parent, isMain) {
  if (request === "electron") {
    return { app: { isReady: () => false, getPath: () => "/tmp" } };
  }
  return originalLoad.call(this, request, parent, isMain);
};

let WhisperManager;
try {
  WhisperManager = require("../../src/helpers/whisper.js");
} finally {
  Module._load = originalLoad;
}

// The Phase 3 decision (findings doc, build-order step 2): whisper.cpp is the
// segment-timing source for tutorial alignment. These tests pin the parse —
// verbose_json server shape (segments in seconds) and CLI JSON shape
// (transcription[] offsets in milliseconds) both survive, and the flat json
// shape callers already consume keeps its exact behavior.

const manager = Object.create(WhisperManager.prototype);

test("verbose_json server segments arrive as milliseconds", () => {
  const result = manager.parseWhisperResult({
    text: " Hello world. Click export. ",
    segments: [
      { start: 0.0, end: 1.5, text: " Hello world." },
      { start: 2.25, end: 4.0, text: " Click export." },
    ],
  });
  assert.equal(result.success, true);
  assert.equal(result.text, "Hello world. Click export.");
  assert.deepEqual(result.segments, [
    { start: 0, end: 1500, text: "Hello world." },
    { start: 2250, end: 4000, text: "Click export." },
  ]);
});

test("CLI transcription[] offsets arrive as milliseconds too", () => {
  const result = manager.parseWhisperResult({
    transcription: [
      { text: " First words.", offsets: { from: 0, to: 1200 } },
      { text: " Second words.", offsets: { from: 1800, to: 3000 } },
    ],
  });
  assert.equal(result.success, true);
  assert.deepEqual(result.segments, [
    { start: 0, end: 1200, text: "First words." },
    { start: 1800, end: 3000, text: "Second words." },
  ]);
});

test("the flat json shape keeps its exact behavior, with no segments", () => {
  const result = manager.parseWhisperResult({ text: " plain dictation text " });
  assert.deepEqual(result, { success: true, text: "plain dictation text", segments: [] });
});

test("entries without both offsets and text are dropped, not guessed", () => {
  const result = manager.parseWhisperResult({
    text: "keep",
    segments: [
      { start: 1.0, end: 2.0, text: "keep" },
      { start: 2.0, end: 3.0 },
      { end: 4.0, text: "no start" },
    ],
  });
  assert.deepEqual(result.segments, [{ start: 1000, end: 2000, text: "keep" }]);
});

test("blank audio still reports silence, timing or not", () => {
  const result = manager.parseWhisperResult({
    text: "[blank_audio]",
    segments: [{ start: 0, end: 1, text: "[blank_audio]" }],
  });
  assert.equal(result.success, false);
});

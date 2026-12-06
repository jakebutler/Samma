const { randomUUID } = require("node:crypto");
const { collapseClickBursts } = require("./clickBursts.js");
const { TutorialAudioWriter } = require("./tutorialAudioWriter.js");

// Tutorial session scaffold (build-order step 1): the meeting session's
// skeleton, minus live STT. A session owns one monotonic clock pinned at
// recorder start (t0) — audio capture, click events and screenshot events all
// stamp on it — and writes its narration WAV through to disk as it records,
// so a crash never loses the session (build spec envelope: nothing
// accumulates in memory; the raw session is saved first).

/**
 * Creates a session record and opens its audio file.
 * @param {{ audioPath: string }} options
 * @returns {{ id: string, startedAt: number, audioPath: string }}
 */
function startTutorialSession({ audioPath }) {
  const startedAt = Date.now();
  const session = {
    id: randomUUID(),
    startedAt,
    audioPath,
    writer: new TutorialAudioWriter({ filePath: audioPath }),
  };
  session.writer.start();
  return session;
}

/**
 * Appends one chunk of 16 kHz mono PCM16 narration audio.
 */
function appendSessionAudio(session, pcmChunk) {
  session.writer.append(Buffer.from(pcmChunk));
}

/**
 * Stamps a capture event on the session clock and records it.
 * @param {{ startedAt: number, events: Array }} session
 * @param {{ screenshotPath: string, source: "click"|"manual", nearUniform?: boolean, at?: number }} event
 *   `at` is the capture's own epoch timestamp (a native click event carries
 *   one); without it, now is the stamp.
 */
function recordCaptureEvent(session, { screenshotPath, source, nearUniform, at }) {
  const epoch = Number.isFinite(at) ? at : Date.now();
  session.events.push({
    t: epoch - session.startedAt,
    screenshotPath,
    source,
    ...(nearUniform ? { nearUniform: true } : {}),
  });
}

/**
 * Applies the burst window to the click events recorded so far. Runs against
 * a copy — the raw event list is the crash-safe record; the collapsed view is
 * what the generator consumes.
 * @param {Array} events session events in record order
 */
function collapsedEvents(events) {
  return collapseClickBursts(events);
}

/**
 * Closes the audio file and hands back the finished session record.
 */
function finishSession(session) {
  session.writer.finalize();
  return {
    id: session.id,
    startedAt: session.startedAt,
    endedAt: Date.now(),
    audioPath: session.audioPath,
    events: session.events.slice(),
  };
}

module.exports = {
  startTutorialSession,
  appendSessionAudio,
  recordCaptureEvent,
  collapsedEvents,
  finishSession,
};

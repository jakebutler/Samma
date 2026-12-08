const { randomUUID } = require("node:crypto");
const path = require("node:path");
const { collapseClickBursts, compareCaptureOrder } = require("./clickBursts.js");
const { TutorialAudioWriter, SAMPLE_RATE } = require("./tutorialAudioWriter.js");

// Main owns the capture clock, filename sequence and stop barrier. Both click
// and manual captures enter here before starting asynchronous screenshot work.
function startTutorialSession({ audioPath, id = randomUUID() }) {
  const session = {
    id,
    startedAt: Date.now(),
    audioPath,
    events: [],
    audioIntervals: [],
    captureFailures: [],
    nextShot: 0,
    pendingCaptures: new Set(),
    state: "recording",
    writer: new TutorialAudioWriter({ filePath: audioPath }),
  };
  session.writer.start();
  return session;
}

const PCM_BYTES_PER_MS = (SAMPLE_RATE * Int16Array.BYTES_PER_ELEMENT) / 1000;
const isBinary = (value) => value instanceof ArrayBuffer || Buffer.isBuffer(value);

function isSessionAudio(chunk) {
  return (
    isBinary(chunk) ||
    (isBinary(chunk?.pcm) &&
      Number.isFinite(chunk.capturedAtMs) &&
      chunk.capturedAtMs >= 0 &&
      chunk.capturedAtMs <= Number.MAX_SAFE_INTEGER)
  );
}

function appendSessionAudio(session, chunk) {
  if (session.state !== "recording") throw new Error("Tutorial session is not recording");
  if (!isSessionAudio(chunk)) throw new Error("Invalid tutorial PCM chunk");
  const pcm = Buffer.from(chunk.pcm ?? chunk);
  const offset = session.writer.dataBytes / PCM_BYTES_PER_MS;
  // Older senders provide only PCM. For those, receipt is the best available
  // estimate of the end of the block. Worklet timestamps survive IPC backlog.
  const start =
    chunk.capturedAtMs ?? Math.max(session.startedAt, Date.now() - pcm.length / PCM_BYTES_PER_MS);
  try {
    session.writer.append(pcm);
  } finally {
    // The writer reserves failed whole blocks as silence in the final WAV.
    if (session.writer.dataBytes / PCM_BYTES_PER_MS > offset) {
      const previous = session.audioIntervals.at(-1);
      const expected = previous && previous.start + (offset - previous.offset);
      const tolerance = chunk.capturedAtMs === undefined ? 32 : 0;
      if (!previous || Math.abs(start - expected) > tolerance)
        session.audioIntervals.push({ start, offset });
    }
  }
}

// Each interval starts at a known WAV offset. Between intervals no samples
// were recorded. Resolve against the final intervals after draining, since a
// worklet tail or even an entire pre-sleep block can reach main after a shot.
function recordingOffset(session, epoch) {
  const intervals = session.audioIntervals;
  let end = session.writer.dataBytes / PCM_BYTES_PER_MS;
  for (let i = intervals.length - 1; i >= 0; i--) {
    const { start, offset } = intervals[i];
    if (epoch >= start) return Math.round(Math.min(end, offset + epoch - start));
    end = offset;
  }
  return 0;
}

function recordCaptureEvent(session, { screenshotPath, source, nearUniform, at, seq }) {
  const epoch = Number.isFinite(at) ? at : Date.now();
  session.events.push({
    ...(seq === undefined ? {} : { seq }),
    capturedAtMs: epoch,
    screenshotPath,
    source,
    ...(nearUniform ? { nearUniform: true } : {}),
  });
}

function captureSessionScreenshot(session, { source, at = Date.now(), targetBounds }, capture) {
  if (session.state !== "recording") {
    return Promise.resolve({ success: false, reason: "inactive" });
  }
  // An old native clock or a wall-clock adjustment must not make this
  // recording unsealable. Fall back to admission time for invalid epochs.
  if (!Number.isSafeInteger(at) || at < session.startedAt) {
    at = Math.max(Date.now(), session.startedAt);
  }
  const seq = ++session.nextShot;
  const filePath = path.join(
    path.dirname(session.audioPath),
    `shot-${String(seq).padStart(4, "0")}.png`
  );
  // Reserve the filename and time synchronously, even when captures complete
  // out of order. The pending set includes only admitted work, never retries.
  const pending = Promise.resolve().then(async () => {
    try {
      const shot = await capture({ filePath, targetBounds });
      if (!shot) throw new Error("capture_failed");
      recordCaptureEvent(session, {
        seq,
        at,
        screenshotPath: filePath,
        source,
        nearUniform: shot.nearUniform,
      });
      // The live receipt reports elapsed wall time. A final PCM position is
      // only available after pending worklet blocks have reached main.
      return { success: true, t: at - session.startedAt, seq };
    } catch {
      session.captureFailures.push({ seq, capturedAtMs: at, source });
      return { success: false, reason: "capture_failed" };
    } finally {
      session.pendingCaptures.delete(pending);
    }
  });
  session.pendingCaptures.add(pending);
  return pending;
}

function collapsedEvents(events) {
  return collapseClickBursts(events);
}

function finishSession(session, endedAt = Date.now()) {
  if (session.finishPromise) return session.finishPromise;
  if (session.state !== "recording" && session.state !== "stopping")
    return Promise.reject(new Error("Inactive tutorial session"));
  session.state = "stopping";
  session.endedAt ??= Math.max(session.startedAt, endedAt);
  session.finishPromise = (async () => {
    await Promise.all(session.pendingCaptures);
    session.writer.finalize();
    session.state = "stopped";
    return {
      id: session.id,
      startedAt: session.startedAt,
      endedAt: session.endedAt,
      audioPath: session.audioPath,
      events: session.events
        .map((e) => ({ ...e, t: recordingOffset(session, e.capturedAtMs) }))
        .sort((a, b) => a.t - b.t || compareCaptureOrder(a, b)),
      captureFailures: session.captureFailures
        .map((e) => ({ ...e, t: recordingOffset(session, e.capturedAtMs) }))
        .sort((a, b) => a.seq - b.seq),
    };
  })().catch((error) => {
    session.finishPromise = null;
    throw error;
  });
  return session.finishPromise;
}

// Only failed microphone startup may use this path. It never produces a
// stopped recording and cannot abort another session or one with narration.
async function abortSessionStart(session) {
  if (session.state !== "recording" || session.writer.dataBytes !== 0) {
    throw new Error("Tutorial session has already acquired audio");
  }
  session.state = "aborting";
  await Promise.all(session.pendingCaptures);
  session.writer.close();
  session.state = "aborted";
}

module.exports = {
  startTutorialSession,
  appendSessionAudio,
  isSessionAudio,
  recordCaptureEvent,
  captureSessionScreenshot,
  collapsedEvents,
  finishSession,
  abortSessionStart,
};

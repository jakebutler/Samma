const { randomUUID } = require("node:crypto");
const path = require("node:path");
const { collapseClickBursts } = require("./clickBursts.js");
const { TutorialAudioWriter } = require("./tutorialAudioWriter.js");

// Main owns the capture clock, filename sequence and stop barrier. Both click
// and manual captures enter here before starting asynchronous screenshot work.
function startTutorialSession({ audioPath, id = randomUUID() }) {
  const session = {
    id,
    startedAt: Date.now(),
    audioPath,
    events: [],
    captureFailures: [],
    nextShot: 0,
    pendingCaptures: new Set(),
    state: "recording",
    writer: new TutorialAudioWriter({ filePath: audioPath }),
  };
  session.writer.start();
  return session;
}

function appendSessionAudio(session, pcmChunk) {
  if (session.state !== "recording") throw new Error("Tutorial session is not recording");
  session.writer.append(Buffer.from(pcmChunk));
}

function recordCaptureEvent(session, { screenshotPath, source, nearUniform, at, seq }) {
  const epoch = Number.isFinite(at) ? at : Date.now();
  session.events.push({
    ...(seq === undefined ? {} : { seq }),
    t: epoch - session.startedAt,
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
      return { success: true, t: at - session.startedAt, seq };
    } catch {
      session.captureFailures.push({ seq, t: at - session.startedAt, source });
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
      events: session.events.slice().sort((a, b) => a.t - b.t || a.seq - b.seq),
      captureFailures: session.captureFailures.slice().sort((a, b) => a.seq - b.seq),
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
  recordCaptureEvent,
  captureSessionScreenshot,
  collapsedEvents,
  finishSession,
  abortSessionStart,
};

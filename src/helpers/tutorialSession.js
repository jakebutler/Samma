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
    legacyClockByEpoch: new Map(),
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

const isClock = (ms) => Number.isFinite(ms) && ms >= 0 && ms <= Number.MAX_SAFE_INTEGER;
const captureClockMs = () => Number(process.hrtime.bigint() / 1000000n);

function isSessionAudio(chunk) {
  return (
    isBinary(chunk) ||
    (isBinary(chunk?.pcm) &&
      isClock(chunk.capturedAtMs) &&
      (chunk.clockMs === undefined || isClock(chunk.clockMs)) &&
      (chunk.resumeDelayMs === undefined ||
        (isClock(chunk.clockMs) && isClock(chunk.resumeDelayMs))))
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
    chunk.clockMs ??
    chunk.capturedAtMs ??
    Math.max(session.startedAt, Date.now() - pcm.length / PCM_BYTES_PER_MS);
  try {
    session.writer.append(pcm);
  } finally {
    // The writer reserves failed whole blocks as silence in the final WAV.
    if (session.writer.dataBytes / PCM_BYTES_PER_MS > offset) {
      const previous = session.audioIntervals.at(-1);
      const expected = previous && previous.start + (offset - previous.offset);
      const tolerance = chunk.capturedAtMs === undefined ? 32 : 0;
      const monotonic = chunk.clockMs !== undefined;
      const { resumeDelayMs, capturedAtMs } = chunk;
      if (resumeDelayMs !== undefined) session.hasHiddenPause = true;
      if (
        !previous ||
        previous.monotonic !== monotonic ||
        Math.abs(start - expected) > tolerance ||
        previous.resumeDelayMs !== resumeDelayMs ||
        (monotonic && capturedAtMs - offset !== previous.wall - previous.offset)
      )
        session.audioIntervals.push({
          start,
          offset,
          monotonic,
          wall: capturedAtMs,
          resumeDelayMs,
        });
    }
  }
}

// A queued wake and a wall-clock edit can occur together. When the shot's
// wall epoch falls in just one recorded sample interval it identifies the WAV
// position directly. Repeated epochs still require the monotonic clock.
function uniqueWallOffset(intervals, duration, epoch) {
  let match;
  for (let i = 0; i < intervals.length; i++) {
    const interval = intervals[i];
    const elapsed = epoch - interval.wall;
    const span = (intervals[i + 1]?.offset ?? duration) - interval.offset;
    if (!interval.monotonic || elapsed < 0 || elapsed > span) continue;
    const offset = Math.round(interval.offset + elapsed);
    if (match !== undefined && match !== offset) return undefined;
    match = offset;
  }
  return match;
}

// Each interval starts at a known WAV offset. Between intervals no samples
// were recorded. Resolve against the final intervals after draining, since a
// worklet tail or even an entire pre-sleep block can reach main after a shot.
function recordingOffset(session, event) {
  const intervals = session.audioIntervals;
  const duration = session.writer.dataBytes / PCM_BYTES_PER_MS;
  let end = duration;
  let fallback;
  for (let i = intervals.length - 1; i >= 0; i--) {
    const { start, offset, monotonic, wall, resumeDelayMs } = intervals[i];
    const elapsed = (monotonic ? event.clockMs : event.capturedAtMs) - start;
    const span = end - offset;
    // Within each continuous run the wall and WAV advance together. Check
    // the shot's wall position against the possible monotonic time for that
    // frame when queued wakes leave part of a pause unaccounted for.
    if (resumeDelayMs !== undefined) {
      const wallElapsed = event.capturedAtMs - wall;
      const pauseBeforeShot = elapsed - wallElapsed;
      if (
        wallElapsed >= 0 &&
        wallElapsed <= span &&
        pauseBeforeShot >= -32 &&
        pauseBeforeShot <= resumeDelayMs + 32
      )
        return Math.round(offset + wallElapsed);
    }
    if (elapsed >= 0 && fallback === undefined) {
      fallback = Math.round(offset + Math.min(span, elapsed));
      if (!session.hasHiddenPause || (resumeDelayMs === undefined && elapsed <= span))
        return fallback;
    }
    end = offset;
  }
  // A wall advance during sleep can overstate the inferred monotonic gap.
  // Use a unique sample position only after checking the paired clocks.
  if (session.hasHiddenPause) {
    const match = uniqueWallOffset(intervals, duration, event.capturedAtMs);
    if (match !== undefined) return match;
  }
  return fallback ?? 0;
}

function recordCaptureEvent(session, { screenshotPath, source, nearUniform, at, clockMs, seq }) {
  const epoch = Number.isFinite(at) ? at : Date.now();
  session.events.push({
    ...(seq === undefined ? {} : { seq }),
    capturedAtMs: epoch,
    clockMs,
    screenshotPath,
    source,
    ...(nearUniform ? { nearUniform: true } : {}),
  });
}

function captureSessionScreenshot(session, { source, at, clockMs, targetBounds }, capture) {
  if (session.state !== "recording") {
    return Promise.resolve({ success: false, reason: "inactive" });
  }
  const now = Date.now();
  // A legacy listener supplies only a wall epoch. Current native releases
  // supply the original event clock even when its callback crosses a wake.
  if (at === undefined) {
    at = now;
    clockMs ??= captureClockMs();
  } else if (
    !Number.isSafeInteger(at) ||
    at < 0 ||
    (clockMs === undefined && at < session.startedAt)
  )
    at = Math.max(now, session.startedAt);
  if (clockMs === undefined) {
    // Wall-only events have no independent ordering within one epoch. Receipt
    // jitter must never move a later admission ahead of its tied predecessor.
    const estimate = captureClockMs() + at - now;
    clockMs = Math.max(session.legacyClockByEpoch.get(at) ?? 0, estimate);
    session.legacyClockByEpoch.set(at, clockMs);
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
        clockMs,
        screenshotPath: filePath,
        source,
        nearUniform: shot.nearUniform,
      });
      // The live receipt reports elapsed wall time. A final PCM position is
      // only available after pending worklet blocks have reached main.
      return { success: true, t: Math.max(0, at - session.startedAt), seq };
    } catch {
      session.captureFailures.push({ seq, capturedAtMs: at, clockMs, source });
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
        .map((e) => ({ ...e, t: recordingOffset(session, e) }))
        .sort((a, b) => a.t - b.t || compareCaptureOrder(a, b)),
      captureFailures: session.captureFailures
        .map((e) => ({ ...e, t: recordingOffset(session, e) }))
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

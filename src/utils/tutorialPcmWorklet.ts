// The audio thread and its AudioContext share a render-frame clock. A frame
// keeps its position through port/IPC backlog and repeated wall epochs. The
// renderer can also read the system monotonic clock, which includes Mac sleep.
export function createTutorialPcmClock(
  context: Pick<AudioContext, "currentTime">,
  now: () => number
) {
  function sample() {
    const start = performance.now();
    const firstFrame = context.currentTime * 1000;
    const clockMs = now();
    const lastFrame = context.currentTime * 1000;
    const duration = Math.max(performance.now() - start, lastFrame - firstFrame);
    const frameMs = (firstFrame + lastFrame) / 2;
    return { frameMs, wallMs: Date.now() - (lastFrame - frameMs), clockMs, duration };
  }
  function observe() {
    const first = sample();
    // Main samples somewhere inside the IPC round trip. If that bracket is
    // wide, take one more measurement and use the tighter one.
    if (first.duration <= 32) return first;
    const second = sample();
    return second.duration < first.duration ? second : first;
  }
  let previous: { frameMs: number; wallMs: number; clockMs: number } = observe();
  return (block: { pcm: ArrayBuffer; capturedAtMs: number; frameMs: number }) => {
    const current = observe();
    // The graph rendered the frames on each side of this block. Only time in
    // which the graph stopped can fall between these two projections. During
    // uninterrupted rendering they coincide, even if the wall clock changed.
    const before = previous.clockMs + (block.frameMs - previous.frameMs);
    const after = current.clockMs - (current.frameMs - block.frameMs);
    const wallAdvance = block.capturedAtMs - previous.wallMs;
    const frameAdvance = block.frameMs - previous.frameMs;
    const remainingWall = current.wallMs - block.capturedAtMs;
    const remainingFrames = current.frameMs - block.frameMs;
    // Drain in source order. A later clock edit may restore the same wall to
    // render-frame offset as a queued pre-sleep block. Keep a continuous run
    // together first; only assign a graph pause at a source discontinuity.
    const gap = Math.max(0, after - before);
    const discontinuity = wallAdvance - frameAdvance;
    const atDeliveryOrigin = Math.abs(remainingWall - remainingFrames) <= 32;
    // A later, tighter observation can correct an overestimated IPC anchor.
    let clockMs = Math.min(before, after);
    if (Math.abs(discontinuity) > 32 || gap <= 32) {
      clockMs += atDeliveryOrigin ? gap : Math.min(gap, Math.max(0, discontinuity));
    }
    previous = { frameMs: block.frameMs, wallMs: block.capturedAtMs, clockMs };
    // With several wakes queued, a wall edit can hide part of any pause.
    // Keep the unassigned time through each run until the delivery clock
    // accounts for it. A shot's own clock pair can then locate its frame.
    const resumeDelayMs = after - clockMs;
    return {
      pcm: block.pcm,
      capturedAtMs: block.capturedAtMs,
      clockMs,
      ...(resumeDelayMs > 32 && { resumeDelayMs }),
    };
  };
}

// Kept as source because AudioWorklet runs in its own JavaScript realm.
export const tutorialPcmWorkletSource = `
const BUFFER_SIZE = 4800; // 300 ms of 16 kHz
const SAMPLES_PER_MS = 16;
// Render quanta can run in small batches. Re-anchor only when the wall clock
// has diverged from the sample clock beyond ordinary scheduling jitter.
const CLOCK_TOLERANCE_MS = 32;
class TutorialPcmProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._buffer = new Int16Array(BUFFER_SIZE);
    this._offset = 0;
    this._blockStart = null;
    this._stopped = false;
    this.port.onmessage = (event) => {
      if (event.data?.type !== "stop") return;
      this._stopped = true;
      this._flush();
      // Messages on this port are ordered: all PCM precedes the ack.
      this.port.postMessage({ type: "flushed" });
    };
  }
  _flush() {
    if (!this._offset) return;
    const samples = this._offset === BUFFER_SIZE
      ? this._buffer
      : this._buffer.slice(0, this._offset);
    this.port.postMessage({ pcm: samples.buffer, capturedAtMs: this._blockStart, frameMs: this._frameStart }, [samples.buffer]);
    this._frameStart += this._offset / SAMPLES_PER_MS;
    this._blockStart += this._offset / SAMPLES_PER_MS;
    this._buffer = new Int16Array(BUFFER_SIZE);
    this._offset = 0;
  }
  process(inputs) {
    if (this._stopped) return false;
    const input = inputs[0]?.[0];
    if (!input?.length) return true;
    const now = Date.now();
    const frameMs = currentTime * 1000;
    const expected = this._blockStart + this._offset / SAMPLES_PER_MS;
    if (this._blockStart === null || Math.abs(now - expected) > CLOCK_TOLERANCE_MS ||
        Math.abs(frameMs - (this._frameStart + this._offset / SAMPLES_PER_MS)) > 0.01) {
      // A partial batch can straddle sleep. Send its pre-sleep samples with
      // their original epoch before admitting samples from the next interval.
      this._flush();
      this._blockStart = now;
      this._frameStart = frameMs;
    }
    for (let i = 0; i < input.length; i++) {
      const s = Math.max(-1, Math.min(1, input[i]));
      this._buffer[this._offset++] = s < 0 ? s * 0x8000 : s * 0x7fff;
      if (this._offset === BUFFER_SIZE) this._flush();
    }
    return true;
  }
}
registerProcessor("tutorial-pcm-processor", TutorialPcmProcessor);
`;

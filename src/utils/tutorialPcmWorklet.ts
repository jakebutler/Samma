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
    this.port.postMessage({ pcm: samples.buffer, capturedAtMs: this._blockStart }, [samples.buffer]);
    this._blockStart += this._offset / SAMPLES_PER_MS;
    this._buffer = new Int16Array(BUFFER_SIZE);
    this._offset = 0;
  }
  process(inputs) {
    if (this._stopped) return false;
    const input = inputs[0]?.[0];
    if (!input?.length) return true;
    const now = Date.now();
    const expected = this._blockStart + this._offset / SAMPLES_PER_MS;
    if (this._blockStart === null || Math.abs(now - expected) > CLOCK_TOLERANCE_MS) {
      // A partial batch can straddle sleep. Send its pre-sleep samples with
      // their original epoch before admitting samples from the next interval.
      this._flush();
      this._blockStart = now;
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

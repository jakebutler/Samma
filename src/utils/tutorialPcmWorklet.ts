// Kept as source because AudioWorklet runs in its own JavaScript realm.
export const tutorialPcmWorkletSource = `
const BUFFER_SIZE = 4800; // 300 ms of 16 kHz
class TutorialPcmProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._buffer = new Int16Array(BUFFER_SIZE);
    this._offset = 0;
    this._stopped = false;
    this.port.onmessage = (event) => {
      if (event.data?.type !== "stop") return;
      this._stopped = true;
      if (this._offset) {
        const tail = this._buffer.slice(0, this._offset);
        this.port.postMessage(tail.buffer, [tail.buffer]);
        this._offset = 0;
      }
      // Messages on this port are ordered: all PCM precedes the ack.
      this.port.postMessage({ type: "flushed" });
    };
  }
  process(inputs) {
    if (this._stopped) return false;
    const input = inputs[0]?.[0];
    if (!input) return true;
    for (let i = 0; i < input.length; i++) {
      const s = Math.max(-1, Math.min(1, input[i]));
      this._buffer[this._offset++] = s < 0 ? s * 0x8000 : s * 0x7fff;
      if (this._offset >= BUFFER_SIZE) {
        this.port.postMessage(this._buffer.buffer, [this._buffer.buffer]);
        this._buffer = new Int16Array(BUFFER_SIZE);
        this._offset = 0;
      }
    }
    return true;
  }
}
registerProcessor("tutorial-pcm-processor", TutorialPcmProcessor);
`;

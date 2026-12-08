// Write-through WAV capture for a tutorial session (build spec envelope:
// "screenshots write through to disk at capture time, nothing accumulates in
// memory" — the narration audio holds the same discipline). The renderer
// streams 16 kHz mono PCM16 frames over IPC; this writer appends them to one
// WAV whose header is patched at finalize. whisper.cpp decodes that file
// directly, so its segment offsets are session-relative with no clock math.
//
// The header is written once with placeholder sizes at start (the session
// length is unknown while recording) and corrected in place at finalize, so a
// crash mid-session leaves every appended frame on disk behind a wrong
// header — recoverable, and never a lost capture.

const fs = require("fs");

const SAMPLE_RATE = 16000;
const CHANNELS = 1;
const BITS_PER_SAMPLE = 16;
const WAV_HEADER_BYTES = 44;

// Canonical little-endian PCM WAV header (RIFF/WAVE/fmt /data).
function wavHeader(dataBytes, sampleRate) {
  const header = Buffer.alloc(WAV_HEADER_BYTES);
  const byteRate = (sampleRate * CHANNELS * BITS_PER_SAMPLE) / 8;
  const blockAlign = (CHANNELS * BITS_PER_SAMPLE) / 8;
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(CHANNELS, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(BITS_PER_SAMPLE, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(dataBytes, 40);
  return header;
}

class TutorialAudioWriter {
  constructor({ filePath, fsModule = fs, sampleRate = SAMPLE_RATE }) {
    this.filePath = filePath;
    this._fs = fsModule;
    this._sampleRate = sampleRate;
    this._fd = null;
    this._dataBytes = 0;
    this._partialBlockStart = null;
  }

  start() {
    this._fd = this._fs.openSync(this.filePath, "wx", 0o600);
    try {
      this._writeAll(wavHeader(0, this._sampleRate));
    } catch (error) {
      this.close();
      throw error;
    }
  }

  append(pcm) {
    if (this._fd === null) throw new Error("Tutorial audio writer not started");
    if (pcm.length % 2 !== 0) throw new Error("Tutorial PCM16 chunk must contain whole samples");
    const start = WAV_HEADER_BYTES + this._dataBytes;
    this._dataBytes += pcm.length;
    this._discardPartialBlock();
    try {
      this._writeAll(pcm, start);
    } catch (error) {
      // Reserve the failed block's time. After trimming its partial bytes,
      // the next positioned write (or final truncate) fills the gap with silence.
      this._partialBlockStart = start;
      throw error;
    }
  }

  _discardPartialBlock() {
    if (this._partialBlockStart === null) return;
    this._fs.ftruncateSync(this._fd, this._partialBlockStart);
    this._partialBlockStart = null;
  }

  get dataBytes() {
    return this._dataBytes;
  }

  _writeAll(buffer, position = null) {
    let offset = 0;
    while (offset < buffer.length) {
      const written = this._fs.writeSync(
        this._fd,
        buffer,
        offset,
        buffer.length - offset,
        position === null ? null : position + offset
      );
      if (written <= 0) throw new Error("Tutorial audio write made no progress");
      offset += written;
    }
  }

  finalize() {
    if (this._fd === null) return;
    this._discardPartialBlock();
    this._fs.ftruncateSync(this._fd, WAV_HEADER_BYTES + this._dataBytes);
    this._writeAll(wavHeader(this._dataBytes, this._sampleRate), 0);
    this._fs.fsyncSync(this._fd);
    this.close();
  }

  close() {
    if (this._fd === null) return;
    this._fs.closeSync(this._fd);
    this._fd = null;
  }
}

module.exports = { TutorialAudioWriter, wavHeader, SAMPLE_RATE, WAV_HEADER_BYTES };

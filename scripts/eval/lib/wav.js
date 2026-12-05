// Minimal WAV (RIFF) encode/decode for 16-bit PCM audio — the format of the
// AMI headset-mix files and of the synthetic fixtures. Pure functions.

const DEFAULT_SAMPLE_RATE = 16000;

/**
 * Encode mono float samples (range -1..1) to a 16-bit PCM WAV buffer.
 *
 * @param {Float32Array | number[]} samples
 * @param {number} [sampleRate=16000]
 * @returns {Buffer}
 */
function encodeWav(samples, sampleRate = DEFAULT_SAMPLE_RATE) {
  const dataBytes = samples.length * 2;
  const buffer = Buffer.alloc(44 + dataBytes);
  buffer.write("RIFF", 0, "ascii");
  buffer.writeUInt32LE(36 + dataBytes, 4);
  buffer.write("WAVE", 8, "ascii");
  buffer.write("fmt ", 12, "ascii");
  buffer.writeUInt32LE(16, 16); // fmt chunk size
  buffer.writeUInt16LE(1, 20); // PCM
  buffer.writeUInt16LE(1, 22); // mono
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28); // byte rate
  buffer.writeUInt16LE(2, 32); // block align
  buffer.writeUInt16LE(16, 34); // bits per sample
  buffer.write("data", 36, "ascii");
  buffer.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    buffer.writeInt16LE(Math.round(clamped * 32767), 44 + i * 2);
  }
  return buffer;
}

/**
 * @typedef {{ sampleRate: number, channels: number, samples: Int16Array }} DecodedWav
 */

/**
 * Decode a 16-bit PCM WAV buffer. Stereo/multi-channel files are downmixed to
 * mono by averaging channels.
 *
 * @param {Buffer} buffer
 * @returns {DecodedWav}
 */
function decodeWav(buffer) {
  if (buffer.length < 44 || buffer.toString("ascii", 0, 4) !== "RIFF" || buffer.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error("not a RIFF/WAVE file");
  }
  // Walk chunks (the fmt chunk is not always 16 bytes).
  let offset = 12;
  let sampleRate = 0;
  let channels = 0;
  let dataStart = -1;
  let dataLength = 0;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString("ascii", offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    if (id === "fmt ") {
      const audioFormat = buffer.readUInt16LE(offset + 8);
      if (audioFormat !== 1) throw new Error(`unsupported WAV audio format ${audioFormat} (PCM expected)`);
      channels = buffer.readUInt16LE(offset + 10);
      sampleRate = buffer.readUInt32LE(offset + 12);
      const bitsPerSample = buffer.readUInt16LE(offset + 22);
      if (bitsPerSample !== 16) throw new Error(`unsupported WAV bit depth ${bitsPerSample} (16 expected)`);
    } else if (id === "data") {
      dataStart = offset + 8;
      dataLength = size;
      break;
    }
    offset += 8 + size + (size % 2);
  }
  if (dataStart < 0 || channels === 0 || sampleRate === 0) {
    throw new Error("WAV file missing fmt or data chunk");
  }
  const frames = Math.floor(dataLength / (2 * channels));
  const samples = new Int16Array(frames);
  for (let i = 0; i < frames; i += 1) {
    let sum = 0;
    for (let ch = 0; ch < channels; ch += 1) {
      sum += buffer.readInt16LE(dataStart + (i * channels + ch) * 2);
    }
    samples[i] = Math.round(sum / channels);
  }
  return { sampleRate, channels, samples };
}

module.exports = { encodeWav, decodeWav, DEFAULT_SAMPLE_RATE };

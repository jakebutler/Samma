const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  TutorialAudioWriter,
  wavHeader,
  SAMPLE_RATE,
} = require("../../src/helpers/tutorialAudioWriter.js");

test("the WAV header describes 16 kHz mono PCM16", () => {
  const header = wavHeader(32000, SAMPLE_RATE);
  assert.equal(header.toString("ascii", 0, 4), "RIFF");
  assert.equal(header.readUInt32LE(4), 36 + 32000);
  assert.equal(header.toString("ascii", 8, 12), "WAVE");
  assert.equal(header.readUInt16LE(20), 1); // PCM
  assert.equal(header.readUInt16LE(22), 1); // mono
  assert.equal(header.readUInt32LE(24), 16000);
  assert.equal(header.readUInt16LE(34), 16);
  assert.equal(header.toString("ascii", 36, 40), "data");
  assert.equal(header.readUInt32LE(40), 32000);
});

test("appends land in the file and finalize patches the header in place", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tutorial-audio-"));
  const filePath = path.join(dir, "session.wav");
  const pcm = Buffer.alloc(4800, 7); // 300 ms of 16 kHz mono PCM16

  const writer = new TutorialAudioWriter({ filePath });
  writer.start();
  writer.append(pcm);
  writer.append(pcm);
  writer.finalize();

  const written = fs.readFileSync(filePath);
  assert.equal(written.length, 44 + 9600);
  assert.equal(written.readUInt32LE(40), 9600);
  assert.equal(written[44], 7);

  fs.rmSync(dir, { recursive: true, force: true });
});

test("finalize without appends still writes a valid empty WAV", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tutorial-audio-"));
  const filePath = path.join(dir, "empty.wav");

  const writer = new TutorialAudioWriter({ filePath });
  writer.start();
  writer.finalize();

  const written = fs.readFileSync(filePath);
  assert.equal(written.length, 44);
  assert.equal(written.readUInt32LE(40), 0);

  fs.rmSync(dir, { recursive: true, force: true });
});

test("appending after finalize is refused, not silently dropped", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tutorial-audio-"));
  const filePath = path.join(dir, "closed.wav");
  const writer = new TutorialAudioWriter({ filePath });
  writer.start();
  writer.finalize();
  assert.throws(() => writer.append(Buffer.alloc(10)));
  fs.rmSync(dir, { recursive: true, force: true });
});

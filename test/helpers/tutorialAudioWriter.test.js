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

test("short filesystem writes preserve every PCM byte and a finalize sync failure can be retried", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tutorial-audio-short-"));
  const filePath = path.join(dir, "narration.wav");
  let failSync = true;
  const writer = new TutorialAudioWriter({
    filePath,
    fsModule: {
      ...fs,
      writeSync: (fd, buffer, offset, length, position) =>
        fs.writeSync(fd, buffer, offset, Math.min(length, 7), position),
      fsyncSync: (fd) => {
        if (failSync) throw new Error("disk unavailable");
        fs.fsyncSync(fd);
      },
    },
  });
  try {
    writer.start();
    const pcm = Buffer.alloc(128, 19);
    writer.append(pcm);
    assert.throws(() => writer.finalize(), /disk unavailable/);
    failSync = false;
    writer.finalize();
    writer.finalize();
    const wav = fs.readFileSync(filePath);
    assert.equal(wav.length, 172);
    assert.equal(wav.readUInt32LE(40), 128);
    assert.deepEqual(wav.subarray(44), pcm);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a partial failed append cannot shift later PCM or leave undeclared WAV bytes", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tutorial-short-append-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, "narration.wav");
  let failAppend = false;
  const writer = new TutorialAudioWriter({
    filePath,
    fsModule: {
      ...fs,
      writeSync(fd, buffer, offset, length, position) {
        if (failAppend && offset) throw Error("ENOSPC");
        return fs.writeSync(
          fd,
          buffer,
          offset,
          failAppend ? Math.min(length, 5) : length,
          position
        );
      },
    },
  });
  writer.start();
  writer.append(Buffer.from([1, 2]));
  failAppend = true;
  assert.throws(() => writer.append(Buffer.alloc(10, 99)), /ENOSPC/);
  failAppend = false;
  writer.append(Buffer.from([3, 4]));
  failAppend = true;
  assert.throws(() => writer.append(Buffer.alloc(6, 88)), /ENOSPC/);
  failAppend = false;
  writer.finalize();
  const wav = fs.readFileSync(filePath);
  const timeline = Buffer.concat([
    Buffer.from([1, 2]),
    Buffer.alloc(10),
    Buffer.from([3, 4]),
    Buffer.alloc(6),
  ]);
  assert.equal(wav.readUInt32LE(40), timeline.length);
  assert.deepEqual(wav.subarray(44), timeline);
});

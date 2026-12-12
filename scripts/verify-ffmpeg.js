// Run against the actual sidecar, without Electron, npm install or a system FFmpeg.
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");
const { pcm16ToWav } = require("../src/utils/audioUtils");

const binary = path.resolve(process.argv[2]);
function run(...args) {
  return execFileSync(binary, ["-hide_banner", ...args], { encoding: "utf8" });
}

const version = run("-version");
const config = run("-buildconf");
const license = run("-L");
console.log(version, config, license);
// Upstream -version has no license field. Verify the build label and independently
// check the compiled license text below and the generated config.h before linking.
assert.match(version, /^ffmpeg version 8\.1\.4-LGPL-2\.1-or-later /);
assert.doesNotMatch(version + config + license, /--enable-(gpl|nonfree|version3|libfdk-aac)/);
assert.match(config, /--disable-network/);
assert.match(license, /GNU Lesser General Public\s+License/);
assert.match(license, /version 2\.1 of the License/);
assert.deepEqual(run("-protocols").trim().split(/\s+/), [
  "Supported",
  "file",
  "protocols:",
  "Input:",
  "file",
  "Output:",
  "file",
]);

async function smoke(dir) {
  // Exercise the packaged resolver and the real recording, chunk and recovery paths.
  process.resourcesPath = dir;
  const bundled = path.join(dir, "bin", "ffmpeg");
  fs.mkdirSync(path.dirname(bundled));
  const load = Module._load;
  Module._load = function (request, ...rest) {
    if (request === "electron") return { app: { isPackaged: true, isReady: () => false } };
    return load.call(this, request, ...rest);
  };
  const ffmpeg = require("../src/helpers/ffmpegUtils");
  Module._load = load;
  assert.equal(ffmpeg.getFFmpegPath(), null, "a missing bundled FFmpeg must fail closed");
  fs.copyFileSync(binary, bundled);
  assert.equal(ffmpeg.getFFmpegPath(), bundled);

  const input = path.join(dir, "tone.wav");
  const samples = new Int16Array(48000 * 2);
  for (let i = 0; i < 48000; i++) {
    samples[2 * i + 1] = Math.round(16000 * Math.sin((2 * Math.PI * 440 * i) / 48000));
  }
  fs.writeFileSync(input, pcm16ToWav(Buffer.from(samples.buffer), 48000, 2));
  const webm = path.join(dir, "tone.webm");
  const mp3 = path.join(dir, "tone.mp3");
  run("-loglevel", "error", "-i", input, "-c:a", "libopus", webm);
  await ffmpeg.convertToMp3(input, mp3, { minimumDurationSeconds: 1.25 });
  for (const file of [webm, mp3]) {
    const wav = file + ".wav";
    await ffmpeg.convertToWav(file, wav);
    const data = fs.readFileSync(wav);
    assert.ok(ffmpeg.isPcm16Mono16kWav(data));
    const audio = ffmpeg.wavToFloat32Samples(data);
    assert.ok(audio.length >= 15900 * 4 && ffmpeg.computeFloat32RMS(audio) > 0.05);
    console.log(path.basename(file), "converted to non-silent 16 kHz mono PCM16 WAV");
  }
  // yt-dlp's M4A and HLS fixups remux the download with `-c copy -f mp4` before
  // extracting audio, so YouTube AAC imports need the mp4 muxer.
  const remuxed = path.join(dir, "fixup.m4a");
  run(
    "-loglevel",
    "error",
    "-i",
    webm,
    "-map",
    "0",
    "-c",
    "copy",
    "-f",
    "mp4",
    "-movflags",
    "+faststart",
    remuxed
  );
  await ffmpeg.convertToWav(remuxed, remuxed + ".wav");
  assert.ok(ffmpeg.isPcm16Mono16kWav(fs.readFileSync(remuxed + ".wav")));
  console.log("yt-dlp style mp4 remux passed");
  const segment = { buffer: fs.readFileSync(webm) };
  const merged = path.join(dir, "merged.webm");
  fs.writeFileSync(merged, await ffmpeg.mergeAudioSegments([segment, segment]));
  const raw = path.join(dir, "merged.pcm");
  await ffmpeg.convertToPcm16(merged, raw);
  assert.ok(Math.abs(fs.statSync(raw).size - 64000) < 1000);
  const { chunkPaths } = await ffmpeg.splitAudioFile(merged, dir, { segmentDuration: 0.75 });
  assert.ok(chunkPaths.length >= 2);
  console.log("Recording recovery, raw PCM and MP3 segmentation passed");
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "samma-ffmpeg-"));
smoke(dir).finally(() => fs.rmSync(dir, { recursive: true, force: true }));

#!/usr/bin/env node
// Local engine benchmark driver (untracked): runs whisper.cpp / sherpa-onnx Parakeet
// / the shared diarizer over pinned AMI eval audio and emits harness-compatible
// hypothesis dirs. Scoring is done by the committed harness (--hypothesis-dir).
// NOTE: text-only ws engines (parakeet, moonshine) emit no timestamps, so their
// hypothesis words get evenly-spread synthetic timings and a placeholder
// speaker; WER is word-based and unaffected, but the DER arm for those
// hypotheses is not meaningful.
const fs = require("fs");
const path = require("path");
const http = require("http");
const { spawn } = require("child_process");

// Resolve the repo root by walking up to package.json so the driver works both
// from eval/bench/ and from a repo-root copy.
const ROOT = (() => {
  let d = __dirname;
  while (d !== path.parse(d).root && !fs.existsSync(path.join(d, "package.json"))) d = path.dirname(d);
  return d;
})();
// Machine-pinned defaults for the benchmark Mac; override via env on other hosts.
const BIN = process.env.BENCH_BIN || "/Users/jacobbutler/GransperBuild/resources/bin";
const MAIN_NODE_MODULES = process.env.BENCH_NODE_MODULES || "/Users/jacobbutler/GransperBuild/node_modules";
const WHISPER_MODEL = process.env.WHISPER_MODEL || path.join(process.env.HOME, ".cache/openwhispr/whisper-models/ggml-base.bin");
const PARAKEET_DIR = path.join(process.env.HOME, ".cache/openwhispr/parakeet-models/parakeet-unified-en-0.6b");
const DIAR_DIR = path.join(process.env.HOME, ".cache/openwhispr/diarization-models");
const MOONSHINE_DIR = path.join(ROOT, "eval/data/bench/models/sherpa-onnx-moonshine-base-en-quantized-2026-02-27");
const AUDIO = (m) => path.join(ROOT, "eval/data/ami/audio", `${m}.Mix-Headset.wav`);
const OUT = path.join(ROOT, "eval/data/bench");
const MEETINGS = ["IS1001a", "ES2004a"];

const { decodeWav } = require(path.join(ROOT, "scripts/eval/lib/wav.js"));

function sh(cmd, args, timeoutMs = 280000) {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    const timer = setTimeout(() => { proc.kill("SIGKILL"); reject(new Error(`timeout: ${cmd}`)); }, timeoutMs);
    proc.stdout.on("data", (d) => (stdout += d));
    proc.stderr.on("data", (d) => (stderr += d));
    proc.on("close", (code) => { clearTimeout(timer); code === 0 ? resolve(stdout) : reject(new Error(`${cmd} exited ${code}: ${stderr.slice(-500)}`)); });
    proc.on("error", (e) => { clearTimeout(timer); reject(e); });
  });
}

async function waitWhisper(port, timeoutMs = 60000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const ok = await new Promise((resolve) => {
      const req = http.request({ hostname: "127.0.0.1", port, path: "/", method: "GET", timeout: 2000 }, (res) => { res.resume(); resolve(true); });
      req.on("error", () => resolve(false)); req.on("timeout", () => { req.destroy(); resolve(false); }); req.end();
    });
    if (ok) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("whisper-server did not become ready");
}

function whisperInference(port, wavBuffer) {
  const boundary = `----Bench${Date.now()}`;
  const parts = [];
  parts.push(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="audio.wav"\r\nContent-Type: audio/wav\r\n\r\n`);
  parts.push(wavBuffer);
  parts.push(`\r\n--${boundary}\r\nContent-Disposition: form-data; name="language"\r\n\r\nen\r\n`);
  parts.push(`--${boundary}\r\nContent-Disposition: form-data; name="response_format"\r\n\r\nverbose_json\r\n`);
  parts.push(`--${boundary}--\r\n`);
  const body = Buffer.concat(parts.map((p) => (typeof p === "string" ? Buffer.from(p) : p)));
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, path: "/inference", method: "POST", headers: { "Content-Type": `multipart/form-data; boundary=${boundary}`, "Content-Length": body.length }, timeout: 280000 }, (res) => {
      let data = ""; res.on("data", (d) => (data += d)); res.on("end", () => { try { resolve(JSON.parse(data)); } catch (e) { reject(new Error(`bad response: ${data.slice(0, 300)}`)); } });
    });
    req.on("error", reject); req.on("timeout", () => { req.destroy(); reject(new Error("inference timeout")); }); req.write(body); req.end();
  });
}

// Per-model raw output dir so ggml base/small/medium runs never overwrite each
// other; emitHypothesis("whisper", ...) reads back the same dir.
function whisperRawDir() {
  const tag = path.basename(WHISPER_MODEL).replace(/^ggml-/, "").replace(/\.bin$/, "") || "base";
  return path.join(OUT, `whisper-${tag}`);
}

async function runWhisper(meeting) {
  const wav = fs.readFileSync(AUDIO(meeting));
  const port = 8177;
  const proc = spawn(path.join(BIN, "whisper-server-darwin-arm64"), ["--model", WHISPER_MODEL, "--host", "127.0.0.1", "--port", String(port), "--language", "en"], { stdio: ["ignore", "ignore", "pipe"] });
  let stderr = ""; proc.stderr.on("data", (d) => (stderr += d));
  try {
    await waitWhisper(port);
    const t0 = Date.now();
    const res = await whisperInference(port, wav);
    const elapsedMs = Date.now() - t0;
    if (!Array.isArray(res.segments)) throw new Error(`whisper returned no segments: ${JSON.stringify(res).slice(0, 300)}`);
    const segments = res.segments.map((seg) => ({
      start: seg.start, end: seg.end, text: (seg.text || "").trim(),
      words: (seg.words || []).map((w) => ({ word: (w.word || "").trim(), start: w.start, end: w.end })).filter((w) => w.word),
    })).filter((s) => s.text);
    const dir = whisperRawDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${meeting}.whisper.json`), JSON.stringify({ engine: `whisper.cpp ${path.basename(WHISPER_MODEL)}`, elapsedMs, segments }, null, 2));
    console.log(`whisper ${meeting}: ${segments.length} segments in ${(elapsedMs / 1000).toFixed(1)}s`);
  } catch (e) { console.error("whisper stderr tail:", stderr.slice(-800)); throw e; } finally { proc.kill("SIGTERM"); }
}

// Reject a spawned server process whose binary fails to start (e.g. ENOENT);
// without this the child 'error' event is unhandled and the hang hides the cause.
function childError(proc) { return new Promise((_, reject) => proc.once("error", reject)); }

function toFloat32(int16) { const f = new Float32Array(int16.length); for (let i = 0; i < int16.length; i++) f[i] = int16[i] / 32768; return f; }

function parakeetChunk(wsUrl, f32, sampleRate) {
  const bytes = Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);
  const msg = Buffer.alloc(8 + bytes.length);
  msg.writeInt32LE(sampleRate, 0); msg.writeInt32LE(bytes.length, 4); bytes.copy(msg, 8);
  return new Promise((resolve, reject) => {
    const WebSocket = require(path.join(MAIN_NODE_MODULES, "ws"));
    const ws = new WebSocket(wsUrl);
    let result = "", received = false;
    const timer = setTimeout(() => { try { ws.close(); } catch {} reject(new Error("chunk timeout")); }, 280000);
    ws.on("open", () => ws.send(msg));
    ws.on("message", (d) => { received = true; result += d.toString(); ws.send("Done"); });
    ws.on("close", () => {
      clearTimeout(timer);
      if (!received) { reject(new Error("chunk socket closed with no response")); return; }
      let text = result.trim();
      try { const p = JSON.parse(result); if (typeof p?.text === "string") text = p.text.trim(); } catch {}
      resolve(text);
    });
    ws.on("error", (e) => { clearTimeout(timer); reject(e); });
  });
}

async function runParakeet(meeting) {
  const { samples, sampleRate } = decodeWav(fs.readFileSync(AUDIO(meeting)));
  const f32 = toFloat32(samples);
  const port = 8178;
  const args = [
    `--tokens=${path.join(PARAKEET_DIR, "tokens.txt")}`,
    `--encoder=${path.join(PARAKEET_DIR, "encoder.int8.onnx")}`,
    `--decoder=${path.join(PARAKEET_DIR, "decoder.int8.onnx")}`,
    `--joiner=${path.join(PARAKEET_DIR, "joiner.int8.onnx")}`,
    `--port=${port}`, "--num-threads=4", "--num-work-threads=2",
  ];
  const proc = spawn(path.join(BIN, "sherpa-onnx-ws-darwin-arm64"), args, { stdio: ["ignore", "ignore", "pipe"] });
  let stderr = ""; proc.stderr.on("data", (d) => (stderr += d));
  try {
    const failed = childError(proc);
    // Wait for the websocket port to accept connections.
    const t0 = Date.now();
    for (;;) {
      const up = await Promise.race([
        new Promise((resolve) => {
          const WebSocket = require(path.join(MAIN_NODE_MODULES, "ws"));
          const ws = new WebSocket(`ws://127.0.0.1:${port}`);
          ws.on("open", () => { ws.close(); resolve(true); });
          ws.on("error", () => resolve(false));
        }),
        failed,
      ]);
      if (up) break;
      if (Date.now() - t0 > 60000) throw new Error("sherpa ws server did not start");
      await new Promise((r) => setTimeout(r, 500));
    }
    const chunkSec = Number(process.env.PARAKEET_CHUNK_SEC || 30);
    const chunkSamples = chunkSec * sampleRate;
    const started = Date.now();
    const texts = [];
    for (let off = 0; off < f32.length; off += chunkSamples) {
      const chunk = f32.subarray(off, Math.min(off + chunkSamples, f32.length));
      const t = await parakeetChunk(`ws://127.0.0.1:${port}`, chunk, sampleRate);
      if (t) texts.push(t);
    }
    const elapsedMs = Date.now() - started;
    const text = texts.join(" ").replace(/\s+/g, " ").trim();
    fs.writeFileSync(path.join(OUT, `${meeting}.parakeet.json`), JSON.stringify({ engine: "sherpa-onnx parakeet-unified-en-0.6b int8", elapsedMs, text }, null, 2));
    console.log(`parakeet ${meeting}: ${text.split(/\s+/).length} words in ${(elapsedMs / 1000).toFixed(1)}s`);
  } catch (e) { console.error("sherpa stderr tail:", stderr.slice(-800)); throw e; } finally { proc.kill("SIGTERM"); }
}

async function runMoonshine(meeting) {
  const { samples, sampleRate } = decodeWav(fs.readFileSync(AUDIO(meeting)));
  const f32 = toFloat32(samples);
  const port = 8179;
  const args = [
    `--moonshine-encoder=${path.join(MOONSHINE_DIR, "encoder_model.ort")}`,
    `--moonshine-merged-decoder=${path.join(MOONSHINE_DIR, "decoder_model_merged.ort")}`,
    `--tokens=${path.join(MOONSHINE_DIR, "tokens.txt")}`,
    `--port=${port}`, "--num-threads=4", "--num-work-threads=2",
  ];
  const proc = spawn(path.join(BIN, "sherpa-onnx-ws-darwin-arm64"), args, { stdio: ["ignore", "ignore", "pipe"] });
  let stderr = ""; proc.stderr.on("data", (d) => (stderr += d));
  try {
    const failed = childError(proc);
    const t0 = Date.now();
    for (;;) {
      const up = await Promise.race([
        new Promise((resolve) => {
          const WebSocket = require(path.join(MAIN_NODE_MODULES, "ws"));
          const ws = new WebSocket(`ws://127.0.0.1:${port}`);
          ws.on("open", () => { ws.close(); resolve(true); });
          ws.on("error", () => resolve(false));
        }),
        failed,
      ]);
      if (up) break;
      if (Date.now() - t0 > 60000) throw new Error(`sherpa moonshine ws server did not start; stderr: ${stderr.slice(-400)}`);
      await new Promise((r) => setTimeout(r, 500));
    }
    // Moonshine ONNX graphs hard-fail (empty output) on inputs beyond ~10s;
    // 9s is the largest verified working window. Emission path is unchanged.
    const chunkSec = Number(process.env.MOONSHINE_CHUNK_SEC || 9);
    if (!Number.isFinite(chunkSec) || chunkSec <= 0 || chunkSec > 9) {
      throw new Error(`MOONSHINE_CHUNK_SEC must be in (0, 9] (9s is the largest verified window), got: ${process.env.MOONSHINE_CHUNK_SEC}`);
    }
    const chunkSamples = chunkSec * sampleRate;
    const started = Date.now();
    const texts = [];
    for (let off = 0; off < f32.length; off += chunkSamples) {
      const chunk = f32.subarray(off, Math.min(off + chunkSamples, f32.length));
      const t = await parakeetChunk(`ws://127.0.0.1:${port}`, chunk, sampleRate);
      if (t) texts.push(t);
    }
    const elapsedMs = Date.now() - started;
    const text = texts.join(" ").replace(/\s+/g, " ").trim();
    fs.writeFileSync(path.join(OUT, `${meeting}.moonshine.json`), JSON.stringify({ engine: "sherpa-onnx moonshine-base-en-quantized v2 (closest available to moonshine-medium; no medium ONNX conversion exists)", elapsedMs, text }, null, 2));
    console.log(`moonshine ${meeting}: ${text.split(/\s+/).length} words in ${(elapsedMs / 1000).toFixed(1)}s`);
  } catch (e) { console.error("sherpa moonshine stderr tail:", stderr.slice(-800)); throw e; } finally { proc.kill("SIGTERM"); }
}

async function runDiarize(meeting) {
  const args = [
    `--segmentation.pyannote-model=${path.join(DIAR_DIR, "sherpa-onnx-pyannote-segmentation-3-0/model.onnx")}`,
    `--embedding.model=${path.join(DIAR_DIR, "3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx")}`,
    "--clustering.num-clusters=4", "--min-duration-on=0.2", "--min-duration-off=0.5",
    AUDIO(meeting),
  ];
  const stdout = await sh(path.join(BIN, "sherpa-onnx-diarize-darwin-arm64"), args);
  const turns = [];
  for (const line of stdout.split("\n")) {
    const m = line.match(/^([\d.]+)\s+--\s+([\d.]+)\s+(speaker_\d+)\s*$/);
    if (m) turns.push({ start: parseFloat(m[1]), end: parseFloat(m[2]), speaker: m[3] });
  }
  if (!turns.length) throw new Error(`diarizer produced no turns for ${meeting}; stdout head: ${stdout.slice(0, 300)}`);
  fs.writeFileSync(path.join(OUT, `${meeting}.diar.json`), JSON.stringify(turns, null, 2));
  console.log(`diarize ${meeting}: ${turns.length} turns`);
}

function nearestSpeaker(diar, seg) {
  let best = null, bestOverlap = 0;
  for (const t of diar) {
    const overlap = Math.min(seg.end, t.end) - Math.max(seg.start, t.start);
    if (overlap > bestOverlap) { bestOverlap = overlap; best = t.speaker; }
  }
  return best || "SPEAKER_0";
}

function emitHypothesis(engine, meeting) {
  const gold = JSON.parse(fs.readFileSync(path.join(ROOT, "eval/data/ami/references", meeting, "transcript.json"), "utf8"));
  const diar = JSON.parse(fs.readFileSync(path.join(OUT, `${meeting}.diar.json`), "utf8"));
  const eng = JSON.parse(fs.readFileSync(engine === "whisper" ? path.join(whisperRawDir(), `${meeting}.whisper.json`) : path.join(OUT, `${meeting}.${engine}.json`), "utf8"));
  const words = [];
  if (engine === "whisper") {
    for (const seg of eng.segments) {
      if (seg.words && seg.words.length) {
        for (const w of seg.words) {
          // whisper.cpp word timestamps can be non-monotonic; clamp to a valid span.
          const start = Math.max(0, Math.min(w.start, gold.durationSec - 0.01));
          const end = Math.min(gold.durationSec, Math.max(start + 0.01, w.end));
          words.push({ word: w.word, start, end, speaker: nearestSpeaker(diar, { start, end }) });
        }
      } else {
        const toks = seg.text.split(/\s+/).filter(Boolean);
        if (!toks.length) continue;
        const dur = Math.max(0.01, seg.end - seg.start);
        const spk = nearestSpeaker(diar, seg);
        toks.forEach((t, i) => words.push({ word: t, start: seg.start + (dur * i) / toks.length, end: seg.start + (dur * (i + 1)) / toks.length, speaker: spk }));
      }
    }
  } else {
    const toks = eng.text.split(/\s+/).filter(Boolean);
    const dur = gold.durationSec;
    toks.forEach((t, i) => words.push({ word: t, start: (dur * i) / toks.length, end: (dur * (i + 1)) / toks.length, speaker: "SPEAKER_0" }));
  }
  const hyp = { case: meeting, source: `bench-${engine}`, sampleRate: 16000, durationSec: gold.durationSec, words, segments: diar };
  const dir = path.join(OUT, `hypotheses-${engine}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${meeting}.transcript.json`), JSON.stringify(hyp, null, 2));
  console.log(`emitted ${engine}/${meeting}: ${words.length} words, ${diar.length} segments`);
}

async function main() {
  const [cmd, meeting] = process.argv.slice(2);
  fs.mkdirSync(OUT, { recursive: true });
  if (cmd === "whisper") return runWhisper(meeting);
  if (cmd === "parakeet") return runParakeet(meeting);
  if (cmd === "moonshine") return runMoonshine(meeting);
  if (cmd === "diarize") return runDiarize(meeting);
  if (cmd === "emit") return emitHypothesis(meeting, process.argv[4]);
  throw new Error(`unknown command ${cmd}`);
}
main().catch((e) => { console.error(e.message); process.exit(1); });

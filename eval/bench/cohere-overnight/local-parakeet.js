#!/usr/bin/env node
// Local Parakeet unified-en-0.6b via sherpa-onnx WS (same path as AMI bench).
//
//   node local-parakeet.js <wav> [--out=raw.json]
//
// Env:
//   PARAKEET_DIR   model dir (encoder/decoder/joiner/tokens)
//   PARAKEET_BIN   sherpa-onnx-ws binary
//   PARAKEET_PORT  default 8178
//   PARAKEET_CHUNK_SEC  default 30

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawn } = require("node:child_process");
const { decodeWav } = require("../../../scripts/eval/lib/wav.js");

const HOME = os.homedir();
const ROOT = (() => {
  let d = __dirname;
  while (d !== path.parse(d).root && !fs.existsSync(path.join(d, "package.json"))) d = path.dirname(d);
  return d;
})();

const DEFAULT_DIR = path.join(HOME, ".cache/samma/parakeet-models/parakeet-unified-en-0.6b");
const DEFAULT_BIN = path.join(ROOT, "resources/bin/sherpa-onnx-ws-darwin-arm64");

function resolveDir() {
  const dir = process.env.PARAKEET_DIR || DEFAULT_DIR;
  for (const f of ["tokens.txt", "encoder.int8.onnx", "decoder.int8.onnx", "joiner.int8.onnx"]) {
    if (!fs.existsSync(path.join(dir, f))) throw new Error(`Parakeet model missing ${f} under ${dir}`);
  }
  return dir;
}

function resolveBin() {
  const bin = process.env.PARAKEET_BIN || DEFAULT_BIN;
  if (!fs.existsSync(bin)) throw new Error(`sherpa-onnx-ws not found at ${bin}`);
  return bin;
}

function toFloat32(int16) {
  const f = new Float32Array(int16.length);
  for (let i = 0; i < int16.length; i++) f[i] = int16[i] / 32768;
  return f;
}

function childError(proc) {
  return new Promise((_, reject) => proc.once("error", reject));
}

/** True while the child has not exited (killed alone is not enough after a crash). */
function isProcAlive(proc) {
  return Boolean(proc) && proc.exitCode === null && proc.signalCode === null;
}

function killProc(proc) {
  if (!isProcAlive(proc)) return;
  try {
    proc.kill("SIGTERM");
  } catch {
    /* ignore */
  }
}

function parakeetChunk(wsUrl, f32, sampleRate) {
  const WebSocket = require("ws");
  const bytes = Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);
  const msg = Buffer.alloc(8 + bytes.length);
  msg.writeInt32LE(sampleRate, 0);
  msg.writeInt32LE(bytes.length, 4);
  bytes.copy(msg, 8);
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let result = "";
    let received = false;
    const timer = setTimeout(() => {
      try {
        ws.close();
      } catch {}
      reject(new Error("parakeet chunk timeout"));
    }, 120000);
    ws.on("open", () => ws.send(msg));
    ws.on("message", (d) => {
      received = true;
      result += d.toString();
      ws.send("Done");
    });
    ws.on("close", () => {
      clearTimeout(timer);
      if (!received) {
        reject(new Error("parakeet socket closed with no response"));
        return;
      }
      let text = result.trim();
      try {
        const p = JSON.parse(result);
        if (typeof p?.text === "string") text = p.text.trim();
      } catch {}
      resolve(text);
    });
    ws.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}

let shared = null; // { proc, port, dir }

async function ensureServer() {
  if (shared?.proc && isProcAlive(shared.proc)) return shared;
  shared = null;
  const dir = resolveDir();
  const bin = resolveBin();
  const port = Number(process.env.PARAKEET_PORT || 8178);
  const args = [
    `--tokens=${path.join(dir, "tokens.txt")}`,
    `--encoder=${path.join(dir, "encoder.int8.onnx")}`,
    `--decoder=${path.join(dir, "decoder.int8.onnx")}`,
    `--joiner=${path.join(dir, "joiner.int8.onnx")}`,
    `--port=${port}`,
    "--num-threads=4",
    "--num-work-threads=2",
  ];
  const proc = spawn(bin, args, { stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  proc.stderr.on("data", (d) => (stderr += d));
  const failed = childError(proc);
  const exited = new Promise((_, reject) => {
    proc.once("exit", (code, signal) => {
      reject(
        new Error(
          `parakeet ws exited during startup (code=${code}, signal=${signal}): ${stderr.slice(-400)}`
        )
      );
    });
  });
  const t0 = Date.now();
  try {
    for (;;) {
      const up = await Promise.race([
        new Promise((resolve) => {
          const WebSocket = require("ws");
          const ws = new WebSocket(`ws://127.0.0.1:${port}`);
          ws.on("open", () => {
            ws.close();
            resolve(true);
          });
          ws.on("error", () => resolve(false));
        }),
        failed.then(() => {
          throw new Error(`parakeet ws failed to start: ${stderr.slice(-400)}`);
        }),
        exited,
      ]);
      if (up) break;
      if (Date.now() - t0 > 60000) {
        killProc(proc);
        throw new Error(`parakeet ws timeout; stderr: ${stderr.slice(-400)}`);
      }
      await new Promise((r) => setTimeout(r, 300));
    }
  } catch (e) {
    killProc(proc);
    throw e;
  }
  shared = { proc, port, dir, stderr: () => stderr };
  return shared;
}

async function stopServer() {
  if (shared?.proc) killProc(shared.proc);
  shared = null;
}

async function transcribeParakeet({ wavPath }) {
  const { samples, sampleRate } = decodeWav(fs.readFileSync(wavPath));
  const f32 = toFloat32(samples);
  const durationSec = samples.length / sampleRate;
  const { port } = await ensureServer();
  const chunkSec = Number(process.env.PARAKEET_CHUNK_SEC || 30);
  const chunkSamples = Math.max(1, Math.floor(chunkSec * sampleRate));
  const started = Date.now();
  const texts = [];
  for (let off = 0; off < f32.length; off += chunkSamples) {
    const chunk = f32.subarray(off, Math.min(off + chunkSamples, f32.length));
    const t = await parakeetChunk(`ws://127.0.0.1:${port}`, chunk, sampleRate);
    if (t) texts.push(t);
  }
  const elapsedMs = Date.now() - started;
  const text = texts.join(" ").replace(/\s+/g, " ").trim();
  return {
    engine: "sherpa-onnx parakeet-unified-en-0.6b int8",
    wavPath,
    durationSec,
    elapsedMs,
    // duration / wall — speed factor (RTFx), not real-time fraction.
    speedFactor: durationSec / (elapsedMs / 1000),
    text,
  };
}

async function main() {
  const argv = process.argv.slice(2);
  if (!argv[0]) {
    console.error("Usage: node local-parakeet.js <wav> [--out=file.json]");
    process.exit(2);
  }
  const wavPath = argv[0];
  let out = null;
  for (const a of argv.slice(1)) {
    if (a.startsWith("--out=")) out = a.slice(6);
  }
  try {
    const result = await transcribeParakeet({ wavPath });
    if (out) {
      fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
      fs.writeFileSync(out, JSON.stringify(result, null, 2));
    }
    console.log(
      JSON.stringify(
        {
          engine: result.engine,
          durationSec: result.durationSec,
          elapsedMs: result.elapsedMs,
          speedFactor: result.speedFactor,
          words: result.text ? result.text.split(/\s+/).length : 0,
          textPreview: result.text.slice(0, 160),
        },
        null,
        2
      )
    );
  } finally {
    await stopServer();
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e.message || e);
    process.exit(1);
  });
}

module.exports = { transcribeParakeet, ensureServer, stopServer, resolveDir };

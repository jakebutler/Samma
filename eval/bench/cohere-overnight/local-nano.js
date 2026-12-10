#!/usr/bin/env node
// Local Cohere Transcribe 2 Nano via CrispASR CLI.
// Usage:
//   node local-nano.js <wavPath> [--out=raw.json] [--mode=verbatim|clean] [--language=en]
//
// Env:
//   CRISPASR_BIN   path to crispasr binary
//   NANO_GGUF     path to cohere-transcribe-2-nano-q8_0.gguf

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawn, spawnSync } = require("node:child_process");
const { decodeWav } = require("../../../scripts/eval/lib/wav.js");

const HOME = os.homedir();
const DEFAULT_GGUF = path.join(HOME, ".cache/samma/crispasr/cohere-transcribe-2-nano-q8_0.gguf");
const CANDIDATE_BINS = [
  process.env.CRISPASR_BIN,
  path.join(HOME, ".cache/samma/crispasr/bin/crispasr"),
  path.join(HOME, ".cache/samma/crispasr/bin/crispasr-macos-arm64/crispasr"),
  path.join(__dirname, "..", "..", "data", "bench", "CrispASR", "build", "bin", "crispasr"),
].filter(Boolean);

function resolveBin() {
  for (const bin of CANDIDATE_BINS) {
    if (fs.existsSync(bin)) return bin;
  }
  throw new Error(`crispasr not found; tried:\n${CANDIDATE_BINS.join("\n")}`);
}

function resolveGguf() {
  const gguf = process.env.NANO_GGUF || DEFAULT_GGUF;
  if (!fs.existsSync(gguf)) throw new Error(`Nano GGUF not found at ${gguf}`);
  return gguf;
}

function sampleRssMb(pid) {
  try {
    const out = spawnSync("/bin/ps", ["-o", "rss=", "-p", String(pid)], { encoding: "utf8" });
    const kb = Number((out.stdout || "").trim());
    return Number.isFinite(kb) ? kb / 1024 : null;
  } catch {
    return null;
  }
}

function textFromCrispasrJson(parsed) {
  if (!parsed || typeof parsed !== "object") return "";
  if (typeof parsed.text === "string" && parsed.text.trim()) return parsed.text.trim();
  if (Array.isArray(parsed.transcription)) {
    return parsed.transcription
      .map((t) => t.text || "")
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
  }
  if (Array.isArray(parsed.segments)) {
    return parsed.segments
      .map((s) => s.text || "")
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
  }
  return "";
}

/**
 * Run CrispASR once on a wav. -ojf writes <stem>.json beside the input file.
 *
 * Deliberately not using production `buildCrispAsrArgs` / `parseCrispAsrOutput`
 * (src/helpers/crispAsrArtifacts.js): production emits plain text on stdout with
 * `-np -nt` (no JSON, no timestamps) and hard-codes `--transcript-mode verbatim`.
 * This harness needs `-ojf` JSON for emit-hypothesis word timing, optional
 * `clean` mode, and peak-RSS sampling around the child. Shared flags still match
 * (`-m`, `-f`, `-l`, `-t=4`, `--transcript-mode`); the JSON vs stdout path is the
 * intentional eval divergence.
 */
function transcribeLocal({
  wavPath,
  mode = "verbatim",
  language = "en",
  timeoutMs = 30 * 60 * 1000,
}) {
  if (mode !== "verbatim" && mode !== "clean") {
    throw new Error(`--mode must be verbatim or clean (got ${JSON.stringify(mode)})`);
  }
  const bin = resolveBin();
  const gguf = resolveGguf();
  const { sampleRate, samples } = decodeWav(fs.readFileSync(wavPath));
  const durationSec = samples.length / sampleRate;

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "crispasr-nano-"));
  const workWav = path.join(workDir, "audio.wav");
  const workJson = path.join(workDir, "audio.json");
  fs.copyFileSync(wavPath, workWav);

  const args = ["-m", gguf, "-f", workWav, "-l", language, "-ojf", "-t", "4"];
  args.push("--transcript-mode", mode);

  return new Promise((resolve, reject) => {
    const proc = spawn(bin, args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    let peakRssMb = 0;
    const rssTimer = setInterval(() => {
      const rss = sampleRssMb(proc.pid);
      if (rss != null && rss > peakRssMb) peakRssMb = rss;
    }, 500);
    const timer = setTimeout(() => {
      proc.kill("SIGKILL");
      reject(new Error(`crispasr timeout after ${timeoutMs}ms`));
    }, timeoutMs);

    const t0 = Date.now();
    proc.stderr.on("data", (d) => (stderr += d));
    proc.on("error", (e) => {
      clearTimeout(timer);
      clearInterval(rssTimer);
      reject(e);
    });
    proc.on("close", (code) => {
      clearTimeout(timer);
      clearInterval(rssTimer);
      const elapsedMs = Date.now() - t0;
      try {
        if (code !== 0) {
          reject(new Error(`crispasr exited ${code}: ${stderr.slice(-800)}`));
          return;
        }
        if (!fs.existsSync(workJson)) {
          reject(new Error(`crispasr produced no JSON (${workJson}); stderr: ${stderr.slice(-500)}`));
          return;
        }
        const parsed = JSON.parse(fs.readFileSync(workJson, "utf8"));
        const text = textFromCrispasrJson(parsed);
        // Prefer /usr/bin/time peak if we captured it via stderr (not always).
        const m = stderr.match(/maximum resident set size\s+(\d+)/);
        if (m) peakRssMb = Math.max(peakRssMb, Number(m[1]) / 1024);
        resolve({
          engine: "crispasr-cohere-transcribe-2-nano-q8_0",
          mode,
          language,
          wavPath,
          durationSec,
          elapsedMs,
          peakRssMb,
          text,
          raw: parsed,
          stderrTail: stderr.slice(-800),
        });
      } catch (e) {
        reject(e);
      } finally {
        try {
          fs.rmSync(workDir, { recursive: true, force: true });
        } catch {
          /* ignore */
        }
      }
    });
  });
}

async function main() {
  const argv = process.argv.slice(2);
  if (!argv[0]) {
    console.error("Usage: node local-nano.js <wav> [--out=file.json] [--mode=verbatim|clean] [--language=en]");
    process.exit(2);
  }
  const wavPath = argv[0];
  let out = null;
  let mode = "verbatim";
  let language = "en";
  for (const a of argv.slice(1)) {
    if (a.startsWith("--out=")) out = a.slice(6);
    else if (a.startsWith("--mode=")) mode = a.slice(7);
    else if (a.startsWith("--language=")) language = a.slice(11);
  }
  if (mode !== "verbatim" && mode !== "clean") {
    console.error(`--mode must be verbatim or clean (got ${JSON.stringify(mode)})`);
    process.exit(2);
  }
  const result = await transcribeLocal({ wavPath, mode, language });
  if (out) {
    fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
    fs.writeFileSync(out, JSON.stringify(result, null, 2));
  }
  console.log(
    JSON.stringify(
      {
        engine: result.engine,
        mode: result.mode,
        durationSec: result.durationSec,
        elapsedMs: result.elapsedMs,
        // duration / wall — speed factor (RTFx), includes process start + model load.
        speedFactor: result.durationSec / (result.elapsedMs / 1000),
        peakRssMb: result.peakRssMb,
        words: result.text ? result.text.split(/\s+/).length : 0,
        textPreview: result.text.slice(0, 160),
      },
      null,
      2
    )
  );
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e.message || e);
    process.exit(1);
  });
}

module.exports = { transcribeLocal, resolveBin, resolveGguf };

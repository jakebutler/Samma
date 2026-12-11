#!/usr/bin/env node
// OpenRouter speech-to-text client with a hard overnight spend cap.
// Usage:
//   OPENROUTER_API_KEY=... node openrouter-stt.js <model> <wavPath> [--out=file.json]
//
// Models of interest:
//   cohere/transcribe-2-nano
//   cohere/transcribe-2
//   elevenlabs/scribe-v2
//   mistralai/voxtral-mini-transcribe-3-0

const fs = require("node:fs");
const path = require("node:path");
const { decodeWav } = require("../../../scripts/eval/lib/wav.js");

const ROOT = (() => {
  let d = __dirname;
  while (d !== path.parse(d).root && !fs.existsSync(path.join(d, "package.json"))) d = path.dirname(d);
  return d;
})();

const LEDGER = path.join(__dirname, "spend-ledger.json");

function parseSpendCap(envName, defaultUsd) {
  const raw = process.env[envName];
  if (raw == null || raw === "") return defaultUsd;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`${envName} must be a finite non-negative number (got ${JSON.stringify(raw)})`);
  }
  return n;
}

const SPEND_CAP_USD = parseSpendCap("OR_SPEND_CAP_USD", 8);

// Posted OpenRouter per-second rates (USD). Update if catalog changes.
const RATE_PER_SEC = {
  "cohere/transcribe-2-nano": 0.00000833,
  "cohere/transcribe-2": 0.000025,
  "elevenlabs/scribe-v2": 0.0000611111111111,
  "mistralai/voxtral-mini-transcribe-3-0": 0.0000583333,
  "nvidia/parakeet-tdt-0.6b-v3": 0.0000166667,
  "assemblyai/universal-3-6-pro": 0.0000833333,
  "meta/muse-voice-transcribe-1.0": 0.00005,
  "google/gemini-3.5-transcribe": 0.000002, // prompt; completion billed separately but tiny for STT
  "deepgram/nova-3": 0.0000716666666667,
  "openai/gpt-transcribe": 0.000075,
};

function toRepoRel(p) {
  if (!p || typeof p !== "string") return p;
  const abs = path.resolve(p);
  if (abs === ROOT || abs.startsWith(ROOT + path.sep)) return path.relative(ROOT, abs) || ".";
  return p;
}

function loadLedger() {
  if (!fs.existsSync(LEDGER)) return { spentUsd: 0, calls: [] };
  return JSON.parse(fs.readFileSync(LEDGER, "utf8"));
}

function saveLedger(ledger) {
  fs.writeFileSync(LEDGER, JSON.stringify(ledger, null, 2));
}

function audioDurationSec(audioPath) {
  const ext = path.extname(audioPath).toLowerCase();
  if (ext === ".wav") {
    const { sampleRate, samples } = decodeWav(fs.readFileSync(audioPath));
    return samples.length / sampleRate;
  }
  // Compressed uploads (mp3/…) — duration via ffprobe so budget math still works.
  const { spawnSync } = require("node:child_process");
  const out = spawnSync(
    "ffprobe",
    ["-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", audioPath],
    { encoding: "utf8" }
  );
  const sec = Number((out.stdout || "").trim());
  if (!Number.isFinite(sec) || sec <= 0) {
    const err = (out.error && out.error.message) || (out.stderr || "").trim() || "unknown";
    throw new Error(`ffprobe duration failed for ${audioPath}: ${err}`);
  }
  return sec;
}

function estimateCost(model, durationSec) {
  const rate = RATE_PER_SEC[model];
  if (rate == null) {
    // Unknown model: refuse rather than under-budget.
    throw new Error(`no rate table entry for ${model}; add RATE_PER_SEC before calling`);
  }
  return durationSec * rate;
}

async function transcribe({ model, wavPath, language = "en", extra = {} }) {
  const keyPath = process.env.OPENROUTER_API_KEY_FILE;
  const apiKey =
    process.env.OPENROUTER_API_KEY ||
    (keyPath && fs.existsSync(keyPath) ? fs.readFileSync(keyPath, "utf8").trim() : "");
  if (!apiKey) throw new Error("OPENROUTER_API_KEY or OPENROUTER_API_KEY_FILE required");

  const durationSec = audioDurationSec(wavPath);
  const cost = estimateCost(model, durationSec);
  const ledger = loadLedger();
  if (ledger.spentUsd + cost > SPEND_CAP_USD) {
    throw new Error(
      `budget guard: would spend ~$${cost.toFixed(4)} (audio ${durationSec.toFixed(1)}s) ` +
        `but ledger is $${ledger.spentUsd.toFixed(4)} / $${SPEND_CAP_USD}`
    );
  }

  const buf = fs.readFileSync(wavPath);
  const format = path.extname(wavPath).replace(".", "").toLowerCase() || "wav";
  const body = {
    model,
    input_audio: { data: buf.toString("base64"), format },
    language,
    ...extra,
  };

  const t0 = Date.now();
  const res = await fetch("https://openrouter.ai/api/v1/audio/transcriptions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      "HTTP-Referer": "https://github.com/jakebutler/Samma",
      "X-Title": "Samma Cohere overnight eval",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120_000),
  });
  const elapsedMs = Date.now() - t0;
  const textBody = await res.text();
  let json;
  try {
    json = JSON.parse(textBody);
  } catch {
    throw new Error(`OpenRouter non-JSON ${res.status}: ${textBody.slice(0, 400)}`);
  }
  if (!res.ok) {
    throw new Error(`OpenRouter ${res.status}: ${JSON.stringify(json).slice(0, 500)}`);
  }

  ledger.spentUsd += cost;
  ledger.calls.push({
    at: new Date().toISOString(),
    model,
    wavPath: toRepoRel(wavPath),
    durationSec,
    estimatedUsd: cost,
    elapsedMs,
    status: res.status,
  });
  saveLedger(ledger);

  return {
    model,
    wavPath: toRepoRel(wavPath),
    durationSec,
    estimatedUsd: cost,
    elapsedMs,
    spentUsdTotal: ledger.spentUsd,
    response: json,
    text: typeof json.text === "string" ? json.text : "",
  };
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.length < 2) {
    console.error("Usage: node openrouter-stt.js <model> <wav> [--out=file.json] [--language=en]");
    process.exit(2);
  }
  const model = argv[0];
  const wavPath = argv[1];
  let out = null;
  let language = "en";
  for (const a of argv.slice(2)) {
    if (a.startsWith("--out=")) out = a.slice(6);
    else if (a.startsWith("--language=")) language = a.slice(11);
  }
  const result = await transcribe({ model, wavPath, language });
  const payload = JSON.stringify(result, null, 2);
  if (out) fs.writeFileSync(out, payload);
  console.log(
    JSON.stringify(
      {
        model: result.model,
        durationSec: result.durationSec,
        estimatedUsd: result.estimatedUsd,
        spentUsdTotal: result.spentUsdTotal,
        elapsedMs: result.elapsedMs,
        textChars: result.text.length,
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

module.exports = { transcribe, estimateCost, audioDurationSec, loadLedger, SPEND_CAP_USD, RATE_PER_SEC };

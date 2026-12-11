#!/usr/bin/env node
// Deepgram Nova-3 via Deepgram's own API (not OpenRouter).
// Uses DEEPGRAM_API_KEY or DEEPGRAM_API_KEY_FILE.
//
//   node deepgram-direct.js <wav|mp3> [--out=raw.json] [--model=nova-3] [--language=en]
//
// Pre-recorded /listen endpoint. Bills against Deepgram account credits.

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const ROOT = (() => {
  let d = __dirname;
  while (d !== path.parse(d).root && !fs.existsSync(path.join(d, "package.json"))) d = path.dirname(d);
  return d;
})();

const LEDGER = path.join(__dirname, "deepgram-spend-ledger.json");
// PAYG Nova-3 monolingual pre-recorded ~$0.0043/min = $0.00007167/sec
const RATE_PER_SEC = {
  "nova-3": 0.0000716667,
  "nova-3-general": 0.0000716667,
};

function parseSpendCap(envName, defaultUsd) {
  const raw = process.env[envName];
  if (raw == null || raw === "") return defaultUsd;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`${envName} must be a finite non-negative number (got ${JSON.stringify(raw)})`);
  }
  return n;
}

// Match OpenRouter overnight default unless overridden.
const SPEND_CAP_USD = parseSpendCap("DEEPGRAM_SPEND_CAP_USD", 8);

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

function apiKey() {
  if (process.env.DEEPGRAM_API_KEY) return process.env.DEEPGRAM_API_KEY.trim();
  const f = process.env.DEEPGRAM_API_KEY_FILE;
  if (f && fs.existsSync(f)) return fs.readFileSync(f, "utf8").trim();
  throw new Error("DEEPGRAM_API_KEY or DEEPGRAM_API_KEY_FILE required");
}

function durationSec(audioPath) {
  const ext = path.extname(audioPath).toLowerCase();
  if (ext === ".wav") {
    const { decodeWav } = require("../../../scripts/eval/lib/wav.js");
    const { sampleRate, samples } = decodeWav(fs.readFileSync(audioPath));
    return samples.length / sampleRate;
  }
  const out = spawnSync(
    "ffprobe",
    ["-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", audioPath],
    { encoding: "utf8" }
  );
  const sec = Number((out.stdout || "").trim());
  if (!Number.isFinite(sec) || sec <= 0) {
    const err = (out.error && out.error.message) || (out.stderr || "").trim() || "unknown";
    throw new Error(`ffprobe failed for ${audioPath}: ${err}`);
  }
  return sec;
}

function mimeFor(audioPath) {
  const ext = path.extname(audioPath).toLowerCase();
  if (ext === ".wav") return "audio/wav";
  if (ext === ".mp3") return "audio/mpeg";
  if (ext === ".flac") return "audio/flac";
  if (ext === ".ogg") return "audio/ogg";
  return "application/octet-stream";
}

async function transcribeDeepgram({
  audioPath,
  model = "nova-3",
  language = "en",
  smartFormat = true,
  punctuate = true,
}) {
  const key = apiKey();
  const dur = durationSec(audioPath);
  if (!(model in RATE_PER_SEC)) {
    throw new Error(
      `no Deepgram rate table entry for model ${JSON.stringify(model)}; add RATE_PER_SEC before calling`
    );
  }
  const rate = RATE_PER_SEC[model];
  const cost = dur * rate;

  const ledger = loadLedger();
  if (ledger.spentUsd + cost > SPEND_CAP_USD) {
    throw new Error(
      `Deepgram budget guard: would spend ~$${cost.toFixed(4)} (audio ${dur.toFixed(1)}s) ` +
        `but ledger is $${ledger.spentUsd.toFixed(4)} / $${SPEND_CAP_USD}`
    );
  }

  // Send the requested model even with language=multi (do not silently rewrite).
  const params = new URLSearchParams({
    model,
    language,
    punctuate: String(punctuate),
    smart_format: String(smartFormat),
    utterances: "false",
  });

  const body = fs.readFileSync(audioPath);
  const t0 = Date.now();
  const res = await fetch(`https://api.deepgram.com/v1/listen?${params}`, {
    method: "POST",
    headers: {
      Authorization: `Token ${key}`,
      "Content-Type": mimeFor(audioPath),
    },
    body,
    signal: AbortSignal.timeout(120_000),
  });
  const elapsedMs = Date.now() - t0;
  const textBody = await res.text();
  let json;
  try {
    json = JSON.parse(textBody);
  } catch {
    throw new Error(`Deepgram non-JSON ${res.status}: ${textBody.slice(0, 400)}`);
  }
  if (!res.ok) {
    throw new Error(`Deepgram ${res.status}: ${JSON.stringify(json).slice(0, 500)}`);
  }

  const alt = json?.results?.channels?.[0]?.alternatives?.[0];
  const text = (alt?.transcript || "").trim();

  ledger.spentUsd += cost;
  ledger.calls.push({
    at: new Date().toISOString(),
    model,
    audioPath: toRepoRel(audioPath),
    durationSec: dur,
    estimatedUsd: cost,
    elapsedMs,
    status: res.status,
  });
  saveLedger(ledger);

  return {
    engine: "deepgram-direct",
    model,
    language,
    wavPath: toRepoRel(audioPath),
    durationSec: dur,
    estimatedUsd: cost,
    elapsedMs,
    spentUsdTotal: ledger.spentUsd,
    text,
    response: json,
  };
}

async function main() {
  const argv = process.argv.slice(2);
  if (!argv[0]) {
    console.error("Usage: node deepgram-direct.js <audio> [--out=f.json] [--model=nova-3] [--language=en]");
    process.exit(2);
  }
  const audioPath = argv[0];
  let out = null;
  let model = "nova-3";
  let language = "en";
  for (const a of argv.slice(1)) {
    if (a.startsWith("--out=")) out = a.slice(6);
    else if (a.startsWith("--model=")) model = a.slice(8);
    else if (a.startsWith("--language=")) language = a.slice(11);
  }
  const result = await transcribeDeepgram({ audioPath, model, language });
  if (out) {
    fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
    fs.writeFileSync(out, JSON.stringify(result, null, 2));
  }
  console.log(
    JSON.stringify(
      {
        engine: result.engine,
        model: result.model,
        durationSec: result.durationSec,
        estimatedUsd: result.estimatedUsd,
        spentUsdTotal: result.spentUsdTotal,
        elapsedMs: result.elapsedMs,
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

module.exports = { transcribeDeepgram, loadLedger, SPEND_CAP_USD, RATE_PER_SEC };

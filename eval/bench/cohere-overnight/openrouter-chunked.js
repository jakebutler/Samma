#!/usr/bin/env node
// Chunk long audio for OpenRouter models that refuse large inputs (Deepgram)
// or require WAV (Meta Muse). Emits a single combined raw JSON like openrouter-stt.js.
//
//   node openrouter-chunked.js <model> <audioPath> [--out=file.json] [--chunk-sec=240] [--format=wav|mp3]

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");
const { transcribe, audioDurationSec } = require("./openrouter-stt.js");

function ffprobeDuration(p) {
  return audioDurationSec(p);
}

function chop(src, dest, startSec, durSec, format) {
  const args =
    format === "wav"
      ? ["-y", "-ss", String(startSec), "-t", String(durSec), "-i", src, "-ac", "1", "-ar", "16000", dest]
      : [
          "-y",
          "-ss",
          String(startSec),
          "-t",
          String(durSec),
          "-i",
          src,
          "-ac",
          "1",
          "-ar",
          "16000",
          "-codec:a",
          "libmp3lame",
          "-q:a",
          "4",
          dest,
        ];
  const r = spawnSync("ffmpeg", args, { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`ffmpeg failed: ${(r.stderr || "").slice(-400)}`);
}

function chunkCacheKey({ audioPath, model, chunkSec, format, index, startSec, dur }) {
  let st;
  try {
    st = fs.statSync(audioPath);
  } catch {
    st = { size: 0, mtimeMs: 0 };
  }
  const material = [
    path.resolve(audioPath),
    st.size,
    Math.trunc(st.mtimeMs || 0),
    model,
    chunkSec,
    format,
    index,
    startSec,
    dur,
  ].join("|");
  return crypto.createHash("sha1").update(material).digest("hex");
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.length < 2) {
    console.error(
      "Usage: node openrouter-chunked.js <model> <audio> [--out=f.json] [--chunk-sec=240] [--format=wav|mp3]"
    );
    process.exit(2);
  }
  const model = argv[0];
  const audioPath = argv[1];
  let out = null;
  let chunkSec = 240;
  let format = model.startsWith("meta/") ? "wav" : "mp3";
  for (const a of argv.slice(2)) {
    if (a.startsWith("--out=")) out = a.slice(6);
    else if (a.startsWith("--chunk-sec=")) chunkSec = Number(a.slice(12));
    else if (a.startsWith("--format=")) format = a.slice(9).toLowerCase();
  }

  if (format !== "wav" && format !== "mp3") {
    throw new Error(`--format must be wav or mp3 (got ${JSON.stringify(format)})`);
  }
  if (!Number.isFinite(chunkSec) || chunkSec <= 0) {
    throw new Error(`--chunk-sec must be a positive finite number (got ${JSON.stringify(chunkSec)})`);
  }

  const durationSec = ffprobeDuration(audioPath);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "or-chunk-"));
  const cacheDir = path.join(os.tmpdir(), "or-chunk-cache");
  fs.mkdirSync(cacheDir, { recursive: true });
  const texts = [];
  const chunks = [];
  let estimatedUsd = 0;
  let elapsedMs = 0;
  try {
    for (let start = 0, i = 0; start < durationSec; start += chunkSec, i++) {
      const dur = Math.min(chunkSec, durationSec - start);
      const chunkPath = path.join(work, `chunk-${i}.${format}`);
      chop(audioPath, chunkPath, start, dur, format);
      const size = fs.statSync(chunkPath).size;
      console.error(`chunk ${i}: ${start.toFixed(1)}s +${dur.toFixed(1)}s (${(size / 1024 / 1024).toFixed(1)} MiB)`);

      const key = chunkCacheKey({
        audioPath,
        model,
        chunkSec,
        format,
        index: i,
        startSec: start,
        dur,
      });
      const cachePath = path.join(cacheDir, `${key}.json`);
      let r;
      if (fs.existsSync(cachePath)) {
        const cached = JSON.parse(fs.readFileSync(cachePath, "utf8"));
        if (cached && !cached.error && typeof cached.text === "string") {
          console.error(`  reuse cached chunk ${i}`);
          r = cached;
        }
      }
      if (!r) {
        r = await transcribe({ model, wavPath: chunkPath, language: "en" });
        fs.writeFileSync(
          cachePath,
          JSON.stringify(
            {
              text: r.text || "",
              estimatedUsd: r.estimatedUsd,
              elapsedMs: r.elapsedMs,
              model: r.model,
            },
            null,
            2
          )
        );
      }

      texts.push(r.text || "");
      estimatedUsd += r.estimatedUsd || 0;
      elapsedMs += r.elapsedMs || 0;
      chunks.push({
        index: i,
        startSec: start,
        durationSec: dur,
        textChars: (r.text || "").length,
        estimatedUsd: r.estimatedUsd,
        elapsedMs: r.elapsedMs,
        cacheKey: key,
      });
    }
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }

  const result = {
    model,
    wavPath: audioPath,
    durationSec,
    estimatedUsd,
    elapsedMs,
    chunked: true,
    chunkSec,
    format,
    chunks,
    text: texts.join(" ").replace(/\s+/g, " ").trim(),
    spentUsdTotal: require("./openrouter-stt.js").loadLedger().spentUsd,
  };
  if (out) {
    fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
    fs.writeFileSync(out, JSON.stringify(result, null, 2));
  }
  console.log(
    JSON.stringify(
      {
        model: result.model,
        durationSec: result.durationSec,
        chunks: chunks.length,
        estimatedUsd: result.estimatedUsd,
        spentUsdTotal: result.spentUsdTotal,
        textChars: result.text.length,
        textPreview: result.text.slice(0, 160),
      },
      null,
      2
    )
  );
}

main().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});

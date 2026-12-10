#!/usr/bin/env node
// Dictation-suite bake-off: Nano local vs Parakeet local vs Deepgram Nova-3 direct.
//
//   node run-dictation-bakeoff.js [--suites=tech,general,fragment] [--engines=nano,parakeet,deepgram]
//
// Reads manifests from eval/data/dictation/<suite>/manifest.json
// Writes eval/bench/results/cohere-overnight/dictation-bakeoff/

const fs = require("node:fs");
const path = require("node:path");
const { computeWer } = require("../../../scripts/eval/lib/wer.js");
const { transcribeLocal } = require("./local-nano.js");
const { transcribeParakeet, ensureServer, stopServer } = require("./local-parakeet.js");
const { transcribeDeepgram, loadLedger } = require("./deepgram-direct.js");

const ROOT = (() => {
  let d = __dirname;
  while (d !== path.parse(d).root && !fs.existsSync(path.join(d, "package.json"))) d = path.dirname(d);
  return d;
})();

const DATA = path.join(ROOT, "eval/data/dictation");
const OUT = path.join(ROOT, "eval/bench/results/cohere-overnight/dictation-bakeoff");

function parseArgs(argv) {
  const args = {
    suites: ["tech", "general", "fragment"],
    engines: ["nano", "parakeet", "deepgram"],
  };
  for (const a of argv) {
    if (a.startsWith("--suites=")) args.suites = a.slice(9).split(",").filter(Boolean);
    else if (a.startsWith("--engines=")) args.engines = a.slice(10).split(",").filter(Boolean);
  }
  return args;
}

function loadManifest(suite) {
  const p = path.join(DATA, suite, "manifest.json");
  if (!fs.existsSync(p)) throw new Error(`missing ${p} — run pull-dictation-sets.py first`);
  return JSON.parse(fs.readFileSync(p, "utf8"));
}

async function runEngine(engine, wavAbs) {
  if (engine === "nano") {
    const r = await transcribeLocal({ wavPath: wavAbs, mode: "verbatim", language: "en" });
    return { text: r.text || "", elapsedMs: r.elapsedMs, durationSec: r.durationSec, meta: r };
  }
  if (engine === "parakeet") {
    const r = await transcribeParakeet({ wavPath: wavAbs });
    return { text: r.text || "", elapsedMs: r.elapsedMs, durationSec: r.durationSec, meta: r };
  }
  if (engine === "deepgram") {
    const r = await transcribeDeepgram({
      audioPath: wavAbs,
      model: "nova-3",
      language: "en",
      smartFormat: true,
      punctuate: true,
    });
    return {
      text: r.text || "",
      elapsedMs: r.elapsedMs,
      durationSec: r.durationSec,
      estimatedUsd: r.estimatedUsd,
      meta: { ...r, response: undefined },
    };
  }
  throw new Error(`unknown engine ${engine}`);
}

function median(xs) {
  if (!xs.length) return null;
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

function summarize(rows) {
  const scored = rows.filter((r) => r.wer != null);
  if (!scored.length) return { n: 0, corpusWer: null, meanWer: null, meanElapsedMs: null, medianWer: null };
  const refWords = scored.reduce((s, r) => s + r.refWords, 0);
  const errors = scored.reduce((s, r) => s + r.errors, 0);
  const meanWer = scored.reduce((s, r) => s + r.wer, 0) / scored.length;
  const meanElapsedMs = scored.reduce((s, r) => s + r.elapsedMs, 0) / scored.length;
  const audioSec = scored.reduce((s, r) => s + (r.durationSec || 0), 0);
  return {
    n: scored.length,
    refWords,
    errors,
    corpusWer: refWords ? errors / refWords : null,
    meanWer,
    meanElapsedMs,
    totalAudioSec: audioSec,
    medianWer: median(scored.map((r) => r.wer)),
  };
}

function fmtPct(x) {
  return x == null ? "—" : `${(x * 100).toFixed(2)}%`;
}

function fmtMs(x) {
  return x == null ? "—" : `${x.toFixed(0)} ms`;
}

function fmtMsShort(x) {
  return x == null ? "—" : `${x.toFixed(0)}`;
}

function writeMarkdown(report) {
  const lines = [];
  lines.push("# Dictation bake-off — Nano vs Parakeet vs Deepgram Nova-3");
  lines.push("");
  lines.push(`Generated: ${report.generatedAt}`);
  lines.push("");
  lines.push("## Protocol");
  lines.push("");
  lines.push("- Suites: Tech-Sentences (HF test subsample), General-English-Sentences (HF test subsample), Fragment-Sentences (full train; no official test)");
  lines.push("- Engines: CrispASR Cohere Transcribe 2 Nano Q8_0 (local), sherpa-onnx Parakeet unified-en-0.6b int8 (local), Deepgram Nova-3 direct API");
  lines.push("- Scoring: same WER normalizer as AMI lab (`scripts/eval/lib/wer.js` — lowercase, strip punctuation)");
  lines.push("- Seed for subsamples: 47");
  lines.push("- See also `SHARE-PACK.md` for content-ready narrative + caveats");
  lines.push("");
  lines.push("## Headline (corpus WER = total edits / total ref words)");
  lines.push("");
  lines.push("| Suite | n | Nano | Parakeet | Deepgram Nova-3 |");
  lines.push("| --- | ---: | ---: | ---: | ---: |");
  for (const suite of report.suites) {
    const cells = [suite.name, String(suite.n)];
    for (const eng of ["nano", "parakeet", "deepgram"]) {
      const s = suite.engines[eng];
      cells.push(s?.corpusWer != null ? `${(s.corpusWer * 100).toFixed(1)}%` : "—");
    }
    lines.push(`| ${cells.join(" | ")} |`);
  }
  lines.push("");
  lines.push("### Overall (all suites pooled)");
  lines.push("");
  lines.push("| Engine | n | Corpus WER | Mean clip WER | Median clip WER | Mean latency |");
  lines.push("| --- | ---: | ---: | ---: | ---: | ---: |");
  for (const eng of ["nano", "parakeet", "deepgram"]) {
    const s = report.overall[eng];
    if (!s) continue;
    lines.push(
      `| ${eng} | ${s.n} | ${fmtPct(s.corpusWer)} | ${fmtPct(s.meanWer)} | ${fmtPct(s.medianWer)} | ${fmtMs(s.meanElapsedMs)} |`
    );
  }
  lines.push("");
  lines.push(
    "Latency caveat: mean ms is not like-for-like across engines — Nano cold-spawns CrispASR (process start + model load) per clip; Parakeet uses a warm WS server; Deepgram includes network RTT."
  );
  lines.push("");
  if (report.deepgramSpendUsd != null) {
    lines.push(`Deepgram ledger spend after this run: **$${report.deepgramSpendUsd.toFixed(4)}**`);
    lines.push("");
  }
  lines.push("## Per-suite detail");
  lines.push("");
  for (const suite of report.suites) {
    lines.push(`### ${suite.name}`);
    lines.push("");
    lines.push(`- HF: \`${suite.hf}\` split=\`${suite.split}\``);
    lines.push(`- Note: ${suite.note}`);
    lines.push(`- Audio hours in sample: ${(suite.totalDurationSec / 3600).toFixed(3)}`);
    lines.push("");
    lines.push("| Engine | Corpus WER | Mean WER | Median WER | Mean ms |");
    lines.push("| --- | ---: | ---: | ---: | ---: |");
    for (const eng of ["nano", "parakeet", "deepgram"]) {
      const s = suite.engines[eng];
      if (!s) continue;
      lines.push(
        `| ${eng} | ${fmtPct(s.corpusWer)} | ${fmtPct(s.meanWer)} | ${fmtPct(s.medianWer)} | ${fmtMsShort(s.meanElapsedMs)} |`
      );
    }
    lines.push("");
  }
  lines.push("## Artifacts");
  lines.push("");
  lines.push("- Manifests: `eval/data/dictation/<suite>/manifest.json` (local-only; gitignored under `eval/data/`)");
  lines.push(
    "- Per-clip raw: `eval/bench/results/cohere-overnight/dictation-bakeoff/raw/<engine>/<suite>/<id>.json` (local-only; not committed)"
  );
  lines.push("- Per-clip scores: `…/scores/<engine>/<suite>.jsonl` (tracked)");
  lines.push("- Machine report: `…/report.json` (tracked)");
  lines.push("");
  return lines.join("\n");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  fs.mkdirSync(OUT, { recursive: true });
  const report = {
    generatedAt: new Date().toISOString(),
    suites: [],
    overall: {},
    args,
  };
  const overallRows = { nano: [], parakeet: [], deepgram: [] };

  try {
    if (args.engines.includes("parakeet")) {
      await ensureServer();
    }

    for (const suiteName of args.suites) {
      const man = loadManifest(suiteName);
      console.error(`\n=== suite ${suiteName} n=${man.n} ===`);
      const suiteBlock = {
        name: suiteName,
        hf: man.hf,
        split: man.split,
        note: man.note,
        n: man.n,
        totalDurationSec: man.totalDurationSec,
        engines: {},
      };

      for (const engine of args.engines) {
        const rawDir = path.join(OUT, "raw", engine, suiteName);
        fs.mkdirSync(rawDir, { recursive: true });
        const scorePath = path.join(OUT, "scores", engine, `${suiteName}.jsonl`);
        fs.mkdirSync(path.dirname(scorePath), { recursive: true });
        const scoreFh = fs.createWriteStream(scorePath, { flags: "w" });
        const rows = [];

        for (let i = 0; i < man.items.length; i++) {
          const item = man.items[i];
          const wavAbs = path.join(ROOT, item.wav);
          const rawPath = path.join(rawDir, `${item.id}.json`);
          let result;
          if (fs.existsSync(rawPath)) {
            const prev = JSON.parse(fs.readFileSync(rawPath, "utf8"));
            if (prev.text != null && !prev.error) {
              result = {
                text: prev.text,
                elapsedMs: prev.elapsedMs,
                durationSec: prev.durationSec ?? item.durationSec,
                estimatedUsd: prev.estimatedUsd,
              };
              process.stderr.write(`  skip ${engine} ${suiteName} ${i + 1}/${man.items.length}\r`);
            }
          }
          if (!result) {
            process.stderr.write(`  run  ${engine} ${suiteName} ${i + 1}/${man.items.length}\r`);
            try {
              result = await runEngine(engine, wavAbs);
              fs.writeFileSync(
                rawPath,
                JSON.stringify(
                  {
                    id: item.id,
                    suite: suiteName,
                    engine,
                    ref: item.text,
                    text: result.text,
                    elapsedMs: result.elapsedMs,
                    durationSec: result.durationSec,
                    estimatedUsd: result.estimatedUsd,
                    meta: result.meta,
                  },
                  null,
                  2
                )
              );
            } catch (e) {
              fs.writeFileSync(
                rawPath,
                JSON.stringify({ id: item.id, suite: suiteName, engine, ref: item.text, error: String(e.message || e) }, null, 2)
              );
              console.error(`\n  FAIL ${engine} ${item.id}: ${e.message || e}`);
              continue;
            }
          }

          const wer = computeWer(item.text, result.text || "");
          const row = {
            id: item.id,
            suite: suiteName,
            engine,
            ref: item.text,
            hyp: result.text || "",
            durationSec: result.durationSec ?? item.durationSec,
            elapsedMs: result.elapsedMs,
            estimatedUsd: result.estimatedUsd,
            wer: wer.wer,
            errors: wer.errors,
            refWords: wer.refWords,
            hypWords: wer.hypWords,
            substitutions: wer.substitutions,
            deletions: wer.deletions,
            insertions: wer.insertions,
          };
          rows.push(row);
          overallRows[engine].push(row);
          scoreFh.write(JSON.stringify(row) + "\n");
        }
        scoreFh.end();
        process.stderr.write("\n");
        suiteBlock.engines[engine] = summarize(rows);
        const s = suiteBlock.engines[engine];
        console.error(
          `  ${engine}: corpusWER=${s.corpusWer != null ? (s.corpusWer * 100).toFixed(2) + "%" : "—"} mean=${s.meanWer != null ? (s.meanWer * 100).toFixed(2) + "%" : "—"} n=${s.n}`
        );
      }
      report.suites.push(suiteBlock);
    }
  } finally {
    if (args.engines.includes("parakeet")) await stopServer();
  }

  for (const eng of args.engines) {
    report.overall[eng] = summarize(overallRows[eng] || []);
  }
  try {
    report.deepgramSpendUsd = loadLedger().spentUsd;
  } catch {
    report.deepgramSpendUsd = null;
  }

  fs.writeFileSync(path.join(OUT, "report.json"), JSON.stringify(report, null, 2));
  fs.writeFileSync(path.join(OUT, "CONTENT-NOTES.md"), writeMarkdown(report));
  console.log("\n" + writeMarkdown(report));
  console.error(`\nWrote ${path.join(OUT, "report.json")}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

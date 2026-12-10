#!/usr/bin/env node
// Overnight Cohere Transcribe 2 eval orchestrator (issues #36–#44).
//
//   OPENROUTER_API_KEY_FILE=... node run-overnight.js
//   node run-overnight.js --phase=smoke|fitness|ami|openrouter|dictation|all
//
// English-only. Local Nano vs Parakeet is the primary gate; OpenRouter compares
// Nano / Transcribe 2 / Scribe v2 (product-available on OR; Scribe v3 not listed).

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { AMI_MEETINGS } = require("../../../scripts/eval/lib/ami-pins.js");
const { ICSI_MEETINGS } = require("../../../scripts/eval/lib/icsi-pins.js");
const { DIPCO_SESSIONS } = require("../../../scripts/eval/lib/dipco-pins.js");
const { transcribeLocal, resolveBin, resolveGguf } = require("./local-nano.js");
const { transcribe: openRouterTranscribe, loadLedger, SPEND_CAP_USD } = require("./openrouter-stt.js");
const { emit } = require("./emit-hypothesis.js");

const ROOT = path.join(__dirname, "..", "..", "..");
const OUT_ROOT = path.join(ROOT, "eval", "bench", "results", "cohere-overnight");
const LOG = path.join(OUT_ROOT, "progress.log");
const SUMMARY = path.join(OUT_ROOT, "summary.json");

const AMI_AUDIO = (m) => path.join(ROOT, "eval/data/ami/audio", `${m}.Mix-Headset.wav`);
const AMI_GOLD = (m) => path.join(ROOT, "eval/data/ami/references", m, "transcript.json");
const ICSI_AUDIO = (m) => path.join(ROOT, "eval/data/icsi/audio", `${m}.interaction.wav`);
const ICSI_GOLD = (m) => path.join(ROOT, "eval/data/icsi/references", m, "transcript.json");
const DIPCO_AUDIO = (m) => path.join(ROOT, "eval/data/dipco/audio", `${m}_U01.CH1.wav`);
const DIPCO_GOLD = (m) => path.join(ROOT, "eval/data/dipco/references", m, "transcript.json");

const PRIMARY_AMI = ["IS1001a", "ES2004a"]; // headline meetings from #3
const VALID_PHASES = new Set(["all", "smoke", "fitness", "ami", "dictation", "openrouter", "memo"]);
// Full pinned AMI for product bake-off vs Scribe (well under $8 at posted OR rates).
const OR_COMPARE_MODELS = [
  "cohere/transcribe-2-nano",
  "cohere/transcribe-2",
  "elevenlabs/scribe-v2",
  "mistralai/voxtral-mini-transcribe-3-0",
];

function toRepoRel(p) {
  if (!p || typeof p !== "string") return p;
  const abs = path.resolve(p);
  if (abs === ROOT || abs.startsWith(ROOT + path.sep)) return path.relative(ROOT, abs) || ".";
  return p;
}

function round4(n) {
  return typeof n === "number" && Number.isFinite(n) ? Math.round(n * 1e4) / 1e4 : n;
}

function openRouterMeetings() {
  // Return whatever audio exists; never invent PRIMARY_AMI placeholders that
  // would bypass the missing-audio guard and cache failures.
  return AMI_MEETINGS.map((p) => p.meeting).filter(
    (m) => fs.existsSync(AMI_AUDIO(m)) && fs.existsSync(AMI_GOLD(m))
  );
}

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  fs.mkdirSync(OUT_ROOT, { recursive: true });
  fs.appendFileSync(LOG, line + "\n");
}

function sh(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    ...opts,
  });
  if (res.status !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} failed: ${(res.stderr || res.stdout || "").slice(-800)}`);
  }
  return res.stdout;
}

function loadSummary() {
  if (!fs.existsSync(SUMMARY)) return { phases: {}, startedAt: new Date().toISOString() };
  return JSON.parse(fs.readFileSync(SUMMARY, "utf8"));
}

function saveSummary(summary) {
  summary.updatedAt = new Date().toISOString();
  fs.writeFileSync(SUMMARY, JSON.stringify(summary, null, 2));
}

function ensureAudio(paths) {
  const missing = paths.filter((p) => !fs.existsSync(p));
  if (missing.length) throw new Error(`missing audio/refs:\n${missing.slice(0, 10).join("\n")}`);
}

function scoreHypothesisDir(suite, hypDir, outJson, provenance = {}) {
  const out = path.resolve(outJson);
  sh("npm", ["run", "eval:transcription", "--", `--suite=${suite}`, `--hypothesis-dir=${hypDir}`, `--out=${out}`], {
    cwd: ROOT,
  });
  const report = JSON.parse(fs.readFileSync(out, "utf8"));
  const withProv = {
    ...report,
    provenance: {
      hypothesisDir: toRepoRel(hypDir),
      scorer: "scripts/eval/run-transcription-eval.js",
      suite,
      ...provenance,
    },
  };
  fs.writeFileSync(out, JSON.stringify(withProv, null, 2));
  return withProv;
}

function extractAsrWerTable(report) {
  // Harness --out shape: { cases: [{ case, arm, wer, hypWords, refWords }, ...] }
  return (report.cases || [])
    .filter((row) => row.arm === "asr")
    .map((row) => ({
      caseId: row.case,
      wer: row.wer,
      hypWords: row.hypWords,
      refWords: row.refWords,
    }));
}

function relativizeSpend(spend) {
  if (!spend || typeof spend !== "object") return spend;
  const calls = Array.isArray(spend.calls)
    ? spend.calls.map((c) => ({
        ...c,
        wavPath: c.wavPath ? toRepoRel(c.wavPath) : c.wavPath,
        audioPath: c.audioPath ? toRepoRel(c.audioPath) : c.audioPath,
      }))
    : spend.calls;
  return { ...spend, calls };
}

async function phaseSmoke(summary) {
  log("phase smoke: CrispASR fixture + OpenRouter short fixture");
  resolveBin();
  resolveGguf();
  const fixture = path.join(ROOT, "eval/fixtures/asr-single-speaker/audio.wav");
  const local = await transcribeLocal({ wavPath: fixture, mode: "verbatim", language: "en" });
  const smokeDir = path.join(OUT_ROOT, "smoke");
  fs.mkdirSync(smokeDir, { recursive: true });
  fs.writeFileSync(path.join(smokeDir, "local-fixture.json"), JSON.stringify(local, null, 2));
  summary.phases.smoke = {
    localOk: Boolean(local.text),
    localElapsedMs: local.elapsedMs,
    localPeakRssMb: local.peakRssMb,
    localPreview: local.text.slice(0, 120),
  };

  if (process.env.OPENROUTER_API_KEY || process.env.OPENROUTER_API_KEY_FILE) {
    const orResults = [];
    for (const model of ["cohere/transcribe-2-nano", "cohere/transcribe-2", "elevenlabs/scribe-v2"]) {
      try {
        const r = await openRouterTranscribe({ model, wavPath: fixture, language: "en" });
        fs.writeFileSync(path.join(smokeDir, `${model.replace(/\//g, "_")}.json`), JSON.stringify(r, null, 2));
        orResults.push({ model, ok: true, preview: r.text.slice(0, 80), usd: r.estimatedUsd });
      } catch (e) {
        orResults.push({ model, ok: false, error: String(e.message || e) });
      }
    }
    summary.phases.smoke.openRouter = orResults;
  } else {
    summary.phases.smoke.openRouter = "skipped: no key";
  }
  saveSummary(summary);
  log("phase smoke done");
}

async function phaseFitness(summary) {
  log("phase fitness: Nano RSS/RTFx on IS1001a (or fixture fallback)");
  const meeting = "IS1001a";
  const wav = AMI_AUDIO(meeting);
  const target = fs.existsSync(wav) ? wav : path.join(ROOT, "eval/fixtures/asr-single-speaker/audio.wav");
  const label = fs.existsSync(wav) ? meeting : "fixture";
  const result = await transcribeLocal({ wavPath: target, mode: "verbatim", language: "en" });
  const fitnessDir = path.join(OUT_ROOT, "fitness");
  fs.mkdirSync(fitnessDir, { recursive: true });
  fs.writeFileSync(path.join(fitnessDir, `${label}.nano.json`), JSON.stringify(result, null, 2));
  // duration / wall clock — higher means faster than real time (RTFx / speed factor).
  const speedFactor = result.durationSec / (result.elapsedMs / 1000);
  summary.phases.fitness = {
    label,
    durationSec: result.durationSec,
    elapsedMs: result.elapsedMs,
    speedFactor,
    peakRssMb: result.peakRssMb,
    words: result.text.split(/\s+/).filter(Boolean).length,
    memoryGatePass: result.peakRssMb > 0 ? result.peakRssMb <= 2500 : null,
    latencyNote: "speedFactor includes CrispASR process start and model load (cold spawn per call).",
    // Speed gate vs Parakeet needs a live Parakeet timing; filled later if available.
  };
  saveSummary(summary);
  log(
    `fitness ${label}: speedFactor ${speedFactor.toFixed(1)}x (audio/wall; higher=faster), peak RSS ${result.peakRssMb?.toFixed?.(0) ?? "?"} MB`
  );
}

async function runLocalNanoCorpus(meetings, audioFn, goldFn, tag) {
  const rawDir = path.join(OUT_ROOT, "raw", tag);
  const hypDir = path.join(OUT_ROOT, "hypotheses", tag);
  fs.mkdirSync(rawDir, { recursive: true });
  fs.mkdirSync(hypDir, { recursive: true });
  const timings = [];
  for (const m of meetings) {
    const wav = audioFn(m);
    const gold = goldFn(m);
    if (!fs.existsSync(wav) || !fs.existsSync(gold)) {
      log(`skip ${tag}/${m}: missing wav or gold`);
      continue;
    }
    log(`local nano ${tag}/${m}…`);
    try {
      const raw = await transcribeLocal({ wavPath: wav, mode: "verbatim", language: "en" });
      const rawPath = path.join(rawDir, `${m}.json`);
      fs.writeFileSync(rawPath, JSON.stringify(raw, null, 2));
      emit({
        goldPath: gold,
        rawPath,
        source: "bench-cohere-nano-local",
        outPath: path.join(hypDir, `${m}.transcript.json`),
      });
      timings.push({
        meeting: m,
        durationSec: raw.durationSec,
        elapsedMs: raw.elapsedMs,
        peakRssMb: raw.peakRssMb,
        words: raw.text.split(/\s+/).filter(Boolean).length,
      });
    } catch (e) {
      log(`FAIL local nano ${tag}/${m}: ${e.message || e}`);
      fs.writeFileSync(
        path.join(rawDir, `${m}.json`),
        JSON.stringify({ error: String(e.message || e), meeting: m }, null, 2)
      );
    }
  }
  return { hypDir, timings };
}

async function phaseAmi(summary) {
  log("phase ami: local Nano on full pinned AMI + ICSI");
  const amiIds = AMI_MEETINGS.map((p) => p.meeting);
  const icsiIds = ICSI_MEETINGS.map((p) => p.meeting);
  ensureAudio([...amiIds.map(AMI_AUDIO), ...amiIds.map(AMI_GOLD)]);

  const ami = await runLocalNanoCorpus(amiIds, AMI_AUDIO, AMI_GOLD, "nano-local-ami");
  const amiReportPath = path.join(OUT_ROOT, "scores-nano-local-ami.json");
  const amiReport = scoreHypothesisDir("ami", ami.hypDir, amiReportPath, {
    engine: "crispasr-cohere-transcribe-2-nano-q8_0",
    model: "cohere-transcribe-2-nano-q8_0",
  });

  // Score committed Parakeet hypotheses for the same suite (relative ordering).
  const parakeetHypDir = path.join(ROOT, "eval/bench/results/parakeet");
  const parakeetReportPath = path.join(OUT_ROOT, "scores-parakeet-committed-ami.json");
  let parakeetReport = null;
  try {
    parakeetReport = scoreHypothesisDir("ami", parakeetHypDir, parakeetReportPath, {
      engine: "sherpa-onnx parakeet-unified-en-0.6b int8",
      model: "parakeet-unified-en-0.6b",
      source: "bench-parakeet",
    });
  } catch (e) {
    log(`parakeet committed score failed: ${e.message}`);
  }

  let icsi = null;
  if (icsiIds.every((m) => fs.existsSync(ICSI_AUDIO(m)) && fs.existsSync(ICSI_GOLD(m)))) {
    icsi = await runLocalNanoCorpus(icsiIds, ICSI_AUDIO, ICSI_GOLD, "nano-local-icsi");
    scoreHypothesisDir("icsi", icsi.hypDir, path.join(OUT_ROOT, "scores-nano-local-icsi.json"), {
      engine: "crispasr-cohere-transcribe-2-nano-q8_0",
    });
  } else {
    log("ICSI audio incomplete; skipping ICSI Nano run");
  }

  // Optional DiPCo
  const dipcoIds = DIPCO_SESSIONS.map((p) => p.meeting);
  if (dipcoIds.every((m) => fs.existsSync(DIPCO_AUDIO(m)) && fs.existsSync(DIPCO_GOLD(m)))) {
    const dipco = await runLocalNanoCorpus(dipcoIds, DIPCO_AUDIO, DIPCO_GOLD, "nano-local-dipco");
    try {
      scoreHypothesisDir("dipco", dipco.hypDir, path.join(OUT_ROOT, "scores-nano-local-dipco.json"), {
        engine: "crispasr-cohere-transcribe-2-nano-q8_0",
      });
    } catch (e) {
      log(`dipco score failed: ${e.message}`);
    }
  } else {
    log("DiPCo incomplete; deferring far-field");
  }

  const nanoRows = extractAsrWerTable(amiReport);
  const paraRows = parakeetReport ? extractAsrWerTable(parakeetReport) : [];

  // wer field may be object or number depending on harness version — normalize
  const normWer = (r) => (typeof r.wer === "number" ? r.wer : r.wer?.wer ?? r.wer?.score ?? null);
  const nanoMean = nanoRows.length
    ? nanoRows.reduce((s, r) => s + (normWer(r) ?? 0), 0) / nanoRows.length
    : null;
  const paraMean = paraRows.length
    ? paraRows.reduce((s, r) => s + (normWer(r) ?? 0), 0) / paraRows.length
    : null;

  summary.phases.ami = {
    nanoTimings: ami.timings,
    nanoWerRows: nanoRows.map((r) => ({ ...r, wer: normWer(r) })),
    parakeetWerRows: paraRows.map((r) => ({ ...r, wer: normWer(r) })),
    nanoMeanWer: nanoMean,
    parakeetMeanWer: paraMean,
    scoredCases: nanoRows.map((r) => r.caseId),
    accuracyGatePass:
      nanoMean != null && paraMean != null ? nanoMean <= paraMean + 0.01 : null, // +1.0 pt if wer is fraction
    icsiTimings: icsi?.timings || null,
    note:
      "WER scale follows harness (fraction 0–1). Gate: Nano mean ≤ Parakeet mean + 0.01. " +
      "ASR-arm DER on emit-hypothesis outputs is not engine-comparable (ASR-only, no diarization).",
  };
  saveSummary(summary);
  log(
    `AMI mean WER nano=${nanoMean?.toFixed?.(4)} parakeet=${paraMean?.toFixed?.(4)} gate=${summary.phases.ami.accuracyGatePass}`
  );
}

function chopWav(srcWav, destWav, startSec, durSec) {
  // Use ffmpeg for reliable PCM chops.
  sh("ffmpeg", [
    "-y",
    "-ss",
    String(startSec),
    "-t",
    String(durSec),
    "-i",
    srcWav,
    "-ac",
    "1",
    "-ar",
    "16000",
    destWav,
  ]);
}

async function phaseDictation(summary) {
  log("phase dictation: short-clip latency Nano (includes process start + model load)");
  const src = AMI_AUDIO("IS1001a");
  if (!fs.existsSync(src)) {
    summary.phases.dictation = { skipped: "no IS1001a audio" };
    saveSummary(summary);
    return;
  }
  const clipDir = path.join(OUT_ROOT, "dictation-clips");
  fs.mkdirSync(clipDir, { recursive: true });
  const lengths = [5, 15, 30];
  const rows = [];
  // Priming call only checks the binary path; each timed sample still cold-spawns
  // CrispASR and reloads the GGUF, so medians/p95 include process start + model load.
  await transcribeLocal({ wavPath: path.join(ROOT, "eval/fixtures/asr-single-speaker/audio.wav") });
  for (const sec of lengths) {
    const clip = path.join(clipDir, `is1001a_${sec}s.wav`);
    chopWav(src, clip, 60, sec); // skip first minute of silence/setup
    const samples = [];
    for (let i = 0; i < 3; i++) {
      const r = await transcribeLocal({ wavPath: clip, mode: "verbatim", language: "en" });
      samples.push(r.elapsedMs);
    }
    samples.sort((a, b) => a - b);
    rows.push({
      seconds: sec,
      medianMs: samples[1],
      p95Ms: samples[samples.length - 1],
      samples,
      latencyIncludes: "process_start_and_model_load",
    });
    log(`dictation ${sec}s median=${samples[1]}ms (includes spawn+load)`);
  }
  summary.phases.dictation = {
    nano: rows,
    latencyNote:
      "Each sample cold-spawns CrispASR; medians/p95 include process start and model load, not resident-model decode only.",
  };
  saveSummary(summary);
}

async function phaseOpenRouter(summary) {
  log("phase openrouter: Nano / 2B / Scribe v2 / Voxtral on primary AMI meetings");
  if (!(process.env.OPENROUTER_API_KEY || process.env.OPENROUTER_API_KEY_FILE)) {
    summary.phases.openrouter = { skipped: "no key" };
    saveSummary(summary);
    return;
  }

  const meetings = openRouterMeetings();
  if (!meetings.length) throw new Error("no AMI audio for OpenRouter phase");
  log(`OpenRouter meetings (${meetings.length}): ${meetings.join(", ")}`);

  const hypByModel = {};
  for (const model of OR_COMPARE_MODELS) {
    hypByModel[model] = path.join(OUT_ROOT, "hypotheses", `or-${model.replace(/\//g, "_")}`);
    fs.mkdirSync(hypByModel[model], { recursive: true });
  }
  const rawDir = path.join(OUT_ROOT, "raw", "openrouter");
  fs.mkdirSync(rawDir, { recursive: true });

  for (const meeting of meetings) {
    for (const model of OR_COMPARE_MODELS) {
      const outRaw = path.join(rawDir, `${meeting}__${model.replace(/\//g, "_")}.json`);
      let reuse = false;
      if (fs.existsSync(outRaw)) {
        const prev = JSON.parse(fs.readFileSync(outRaw, "utf8"));
        if (!prev.error && prev.text) {
          log(`reuse cached ${model} ${meeting}`);
          reuse = true;
        } else {
          log(`ignore failed cache for ${model} ${meeting}; retrying`);
        }
      }
      if (!reuse) {
        log(`OpenRouter ${model} ${meeting} (ledger $${loadLedger().spentUsd.toFixed(3)} / $${SPEND_CAP_USD})`);
        try {
          const r = await openRouterTranscribe({ model, wavPath: AMI_AUDIO(meeting), language: "en" });
          fs.writeFileSync(outRaw, JSON.stringify(r, null, 2));
        } catch (e) {
          log(`FAIL ${model} ${meeting}: ${e.message}`);
          fs.writeFileSync(outRaw, JSON.stringify({ error: String(e.message || e) }, null, 2));
          continue;
        }
      }
      const raw = JSON.parse(fs.readFileSync(outRaw, "utf8"));
      if (raw.error || !raw.text) continue;
      emit({
        goldPath: AMI_GOLD(meeting),
        rawPath: outRaw,
        source: `bench-or-${model}`,
        outPath: path.join(hypByModel[model], `${meeting}.transcript.json`),
      });
    }
  }

  const scores = {};
  for (const model of OR_COMPARE_MODELS) {
    const hypDir = hypByModel[model];
    const files = fs.readdirSync(hypDir).filter((f) => f.endsWith(".transcript.json"));
    if (!files.length) {
      scores[model] = { error: "no hypotheses" };
      continue;
    }
    const out = path.join(OUT_ROOT, `scores-or-${model.replace(/\//g, "_")}.json`);
    try {
      // Score only the meetings we have by pointing suite=ami; missing cases skip asr arm
      const report = scoreHypothesisDir("ami", hypDir, out, { engine: `openrouter:${model}` });
      const rows = extractAsrWerTable(report).filter((r) => meetings.includes(r.caseId));
      const normWer = (r) => (typeof r.wer === "number" ? r.wer : r.wer?.wer ?? null);
      const caseIds = rows.map((r) => r.caseId);
      const mean =
        rows.length > 0 ? rows.reduce((s, r) => s + (normWer(r) ?? 0), 0) / rows.length : null;
      const primaryRows = rows.filter((r) => PRIMARY_AMI.includes(r.caseId));
      const primaryMean =
        primaryRows.length > 0
          ? primaryRows.reduce((s, r) => s + (normWer(r) ?? 0), 0) / primaryRows.length
          : null;
      scores[model] = {
        rows: rows.map((r) => ({ ...r, wer: normWer(r) })),
        cases: caseIds,
        meanWer: mean,
        meanWerCases: caseIds,
        primaryMeanWer: primaryMean,
        primaryMeanWerCases: primaryRows.map((r) => r.caseId),
      };
    } catch (e) {
      scores[model] = { error: e.message };
    }
  }

  // Intersection of cases present for every successful model — like-with-like mean.
  const okModels = Object.entries(scores).filter(([, s]) => Array.isArray(s.cases) && s.cases.length);
  let commonCases = null;
  for (const [, s] of okModels) {
    const set = new Set(s.cases);
    commonCases = commonCases == null ? [...set] : commonCases.filter((c) => set.has(c));
  }
  if (commonCases) {
    for (const [, s] of okModels) {
      const normWer = (r) => (typeof r.wer === "number" ? r.wer : r.wer?.wer ?? null);
      const commonRows = (s.rows || []).filter((r) => commonCases.includes(r.caseId));
      s.commonCasesMeanWer =
        commonRows.length > 0
          ? commonRows.reduce((acc, r) => acc + (normWer(r) ?? 0), 0) / commonRows.length
          : null;
      s.commonCases = commonCases;
      if (commonRows.length < (s.rows || []).length) {
        s.meanCoverageNote = `overall meanWer uses ${s.cases.length} case(s); common-set mean uses ${commonCases.length}`;
      }
    }
  }

  summary.phases.openrouter = {
    meetings,
    spend: relativizeSpend(loadLedger()),
    scores,
    commonCases: commonCases || [],
    scribeNote:
      "Compared against elevenlabs/scribe-v2 (OpenRouter product path). Scribe v3 is not on OpenRouter as of this run.",
    derNote:
      "ASR-arm DER from emit-hypothesis ASR-only hyps is not comparable across engines; use WER for ranking.",
  };
  saveSummary(summary);
  log(`OpenRouter phase done; spent $${loadLedger().spentUsd.toFixed(4)}`);
}

function formatWer(n) {
  if (n == null || !Number.isFinite(n)) return "n/a";
  return round4(n).toFixed(4);
}

function phaseMemo(summary) {
  log("phase memo: writing decision draft");
  const ami = summary.phases.ami || {};
  const fitness = summary.phases.fitness || {};
  const or = summary.phases.openrouter || {};
  const dictation = summary.phases.dictation || {};
  const amiCases = ami.scoredCases || (ami.nanoWerRows || []).map((r) => r.caseId);
  const amiLabel = amiCases.length ? amiCases.join(", ") : "n/a";
  const lines = [];
  lines.push("# Cohere Transcribe 2 overnight decision draft");
  lines.push("");
  lines.push(`Generated: ${new Date().toISOString()}`);
  lines.push("");
  lines.push(`## Local Nano vs Parakeet (primary; cases: ${amiLabel})`);
  lines.push(`- Nano mean AMI WER: ${formatWer(ami.nanoMeanWer)}`);
  lines.push(`- Parakeet mean AMI WER (committed hyps): ${formatWer(ami.parakeetMeanWer)}`);
  lines.push(`- Accuracy gate (≤ Parakeet + 1pt): ${ami.accuracyGatePass}`);
  lines.push(
    `- Fitness peak RSS MB: ${fitness.peakRssMb != null ? round4(fitness.peakRssMb) : "n/a"} (gate ≤2500: ${fitness.memoryGatePass})`
  );
  const speed = fitness.speedFactor ?? fitness.rtf;
  lines.push(
    `- Fitness speed factor (RTFx = audio_duration / wall_time; higher = faster than real time) on ${fitness.label}: ${
      speed != null ? round4(speed) : "n/a"
    }`
  );
  lines.push(
    `- Fitness latency note: ${fitness.latencyNote || "speedFactor includes CrispASR process start and model load."}`
  );
  if (dictation.latencyNote) {
    lines.push(`- Dictation clip latency note: ${dictation.latencyNote}`);
  }
  lines.push("");
  const orMeetings = or.meetings || [];
  lines.push(
    `## OpenRouter product bake-off (English; meetings attempted: ${orMeetings.length ? orMeetings.join(", ") : "n/a"})`
  );
  lines.push("");
  lines.push(
    "Each model mean is only over cases that model produced. Prefer `commonCasesMeanWer` when comparing engines."
  );
  lines.push(
    "ASR-arm DER on these hypotheses is not engine-comparable (ASR-only emit-hypothesis segments)."
  );
  lines.push("");
  if (or.scores) {
    for (const [model, s] of Object.entries(or.scores)) {
      if (s.error) {
        lines.push(`- ${model}: error ${s.error}`);
        continue;
      }
      const cases = s.meanWerCases || s.cases || (s.rows || []).map((r) => r.caseId);
      const caseLabel = cases.length ? cases.join(", ") : "none";
      lines.push(
        `- ${model}: mean WER ${formatWer(s.meanWer)} over [${caseLabel}]` +
          (s.commonCasesMeanWer != null
            ? `; common-set mean ${formatWer(s.commonCasesMeanWer)} over [${(s.commonCases || []).join(", ")}]`
            : "")
      );
    }
  } else {
    lines.push(`- ${JSON.stringify(or)}`);
  }
  lines.push("");
  const spent = or.spend?.spentUsd ?? loadLedger().spentUsd;
  lines.push(`Spend ledger USD: ${round4(spent)}`);
  lines.push("");
  lines.push("## Notes");
  lines.push("- English only (per product scope).");
  lines.push("- Scribe comparison uses OpenRouter `elevenlabs/scribe-v2` (v3 not available there).");
  lines.push("- Local 2B parked; cloud 2B included in OpenRouter arm.");
  lines.push(
    "- Separate `scores-or-all-*` / `scores-or-mp3-*` files are from other OpenRouter runs (chunked/full-AMI or MP3); do not mix their WER with this phase's means without matching case sets."
  );
  const memoPath = path.join(OUT_ROOT, "DECISION-DRAFT.md");
  fs.writeFileSync(memoPath, lines.join("\n") + "\n");
  summary.phases.memo = { path: toRepoRel(memoPath) };
  saveSummary(summary);
  log(`memo written to ${toRepoRel(memoPath)}`);
}

async function main() {
  const phaseArg = process.argv.find((a) => a.startsWith("--phase="));
  const phase = phaseArg ? phaseArg.slice(8) : "all";
  if (!VALID_PHASES.has(phase)) {
    console.error(`Unknown --phase=${phase}; choose one of: ${[...VALID_PHASES].join(", ")}`);
    process.exit(2);
  }
  fs.mkdirSync(OUT_ROOT, { recursive: true });
  const summary = loadSummary();
  log(`start phase=${phase} spendCap=$${SPEND_CAP_USD}`);

  const run = async (name, fn) => {
    if (phase !== "all" && phase !== name) return;
    await fn(summary);
  };

  await run("smoke", phaseSmoke);
  await run("fitness", phaseFitness);
  await run("ami", phaseAmi);
  await run("dictation", phaseDictation);
  await run("openrouter", phaseOpenRouter);
  await run("memo", phaseMemo);

  log("overnight runner finished");
  console.log(JSON.stringify(summary.phases, null, 2));
}

main().catch((e) => {
  log(`FATAL: ${e.message || e}`);
  console.error(e);
  process.exit(1);
});

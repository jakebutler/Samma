#!/usr/bin/env node
// Convert engine raw output + gold reference into a harness-compatible hypothesis.
// Usage:
//   node emit-hypothesis.js --gold=<ref/transcript.json> --text=<plain> --out=<case.transcript.json>
//   node emit-hypothesis.js --gold=... --raw=<engine.json> --out=...
//
// Prefer word timestamps from CrispASR/OpenRouter verbose JSON when present;
// otherwise evenly spread tokens across gold.durationSec (same as prior Parakeet bench).

const fs = require("node:fs");
const { readTranscript } = require("../../../scripts/eval/lib/gold.js");

function wordsFromText(text, durationSec) {
  const toks = String(text || "")
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean);
  if (!toks.length) return [];
  const dur = Math.max(durationSec, 0.01);
  return toks.map((word, i) => ({
    word,
    start: (dur * i) / toks.length,
    end: (dur * (i + 1)) / toks.length,
    speaker: "SPEAKER_0",
  }));
}

function wordsFromRaw(raw, durationSec) {
  if (!raw || typeof raw !== "object") return null;

  // CrispASR / OpenAI verbose_json style
  const segments = raw.segments || raw.response?.segments;
  if (Array.isArray(segments) && segments.some((s) => Array.isArray(s.words) && s.words.length)) {
    const words = [];
    for (const seg of segments) {
      for (const w of seg.words || []) {
        const word = String(w.word || w.text || "").trim();
        if (!word) continue;
        const start = Math.max(0, Number(w.start) || 0);
        const end = Math.max(start + 0.01, Number(w.end) || start + 0.01);
        words.push({ word, start, end, speaker: "SPEAKER_0" });
      }
    }
    if (words.length) return words;
  }

  // Flat words array
  if (Array.isArray(raw.words) && raw.words.length) {
    return raw.words
      .map((w) => {
        const word = String(w.word || w.text || "").trim();
        if (!word) return null;
        const start = Math.max(0, Number(w.start) || 0);
        const end = Math.max(start + 0.01, Number(w.end) || start + 0.01);
        return { word, start, end, speaker: "SPEAKER_0" };
      })
      .filter(Boolean);
  }

  const text =
    (typeof raw.text === "string" && raw.text) ||
    (typeof raw.response?.text === "string" && raw.response.text) ||
    "";
  if (text) return wordsFromText(text, durationSec);
  return null;
}

function emit({ goldPath, text, rawPath, source, outPath }) {
  const gold = readTranscript(goldPath);
  let words = null;
  if (rawPath) {
    const raw = JSON.parse(fs.readFileSync(rawPath, "utf8"));
    words = wordsFromRaw(raw.raw || raw.response || raw, gold.durationSec);
    if (!words && typeof raw.text === "string") words = wordsFromText(raw.text, gold.durationSec);
  }
  if (!words) words = wordsFromText(text || "", gold.durationSec);

  // ASR-only engines have no diarization. Do NOT copy gold turn windows with
  // SPEAKER_0 — that makes DER follow gold structure (often falseAlarmSec=0)
  // rather than the hypothesis. Emit a single SPEAKER_0 span from hyp words so
  // the scorer still gets segments, and treat asr-arm DER as non-comparable.
  const segments =
    words.length > 0
      ? [
          {
            start: Math.max(0, Number(words[0].start) || 0),
            end: Math.max(
              Number(words[words.length - 1].end) || 0,
              (Number(words[0].start) || 0) + 0.01
            ),
            speaker: "SPEAKER_0",
          },
        ]
      : [{ start: 0, end: Math.max(gold.durationSec || 0, 0.01), speaker: "SPEAKER_0" }];

  const hyp = {
    case: gold.case,
    source: source || "bench-cohere",
    sampleRate: gold.sampleRate || 16000,
    durationSec: gold.durationSec,
    words,
    segments,
    asrOnly: true,
  };
  fs.mkdirSync(require("node:path").dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(hyp, null, 2));
  return hyp;
}

function main() {
  const args = {};
  for (const a of process.argv.slice(2)) {
    const i = a.indexOf("=");
    if (i === -1) continue;
    args[a.slice(2, i)] = a.slice(i + 1);
  }
  if (!args.gold || !args.out) {
    console.error(
      "Usage: node emit-hypothesis.js --gold=ref.json --out=case.transcript.json [--text=...] [--raw=engine.json] [--source=bench-nano]"
    );
    process.exit(2);
  }
  const hyp = emit({
    goldPath: args.gold,
    text: args.text,
    rawPath: args.raw,
    source: args.source,
    outPath: args.out,
  });
  console.log(`emitted ${args.out}: ${hyp.words.length} words`);
}

if (require.main === module) main();

module.exports = { emit, wordsFromText, wordsFromRaw };

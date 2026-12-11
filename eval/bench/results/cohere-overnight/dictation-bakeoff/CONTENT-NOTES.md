# Dictation bake-off — Nano vs Parakeet vs Deepgram Nova-3

Generated: 2026-12-10T08:31:49.944Z

## Protocol

- Suites: Tech-Sentences (HF test streaming prefix n=150), General-English-Sentences (HF test streaming prefix n=150), Fragment-Sentences (full train n=90; no official test)
- Engines: CrispASR Cohere Transcribe 2 Nano Q8_0 (local), sherpa-onnx Parakeet unified-en-0.6b int8 (local), Deepgram Nova-3 direct API
- Scoring: same WER normalizer as AMI lab (`scripts/eval/lib/wer.js` — lowercase, strip punctuation)
- See also `SHARE-PACK.md` for content-ready narrative + caveats

## Headline (corpus WER = total edits / total ref words)

| Suite | n | Nano | Parakeet | Deepgram Nova-3 |
| --- | ---: | ---: | ---: | ---: |
| fragment | 90 | 2.7% | 4.9% | 5.3% |
| general | 150 | 6.1% | 7.5% | 7.9% |
| tech | 150 | 6.9% | 7.0% | 9.3% |

### Overall (all suites pooled)

| Engine | n | Corpus WER | Mean clip WER | Median clip WER | Mean latency |
| --- | ---: | ---: | ---: | ---: | ---: |
| nano | 390 | 6.27% | 5.63% | 0.00% | 375 ms |
| parakeet | 390 | 7.12% | 6.90% | 0.00% | 202 ms |
| deepgram | 390 | 8.41% | 8.18% | 0.00% | 154 ms |

Latency caveat: mean ms is not like-for-like across engines — Nano cold-spawns CrispASR (process start + model load) per clip; Parakeet uses a warm WS server; Deepgram includes network RTT.

Deepgram ledger spend after this run: **$1.2567**

## Per-suite detail

### fragment

- HF: `Hebrish/Fragment-Sentences` split=`train`
- Note: 1–6 word fragments; HF has no test split — using full train (n≈90)
- Audio hours in sample: 0.062

| Engine | Corpus WER | Mean WER | Median WER | Mean ms |
| --- | ---: | ---: | ---: | ---: |
| nano | 2.66% | 1.96% | 0.00% | 391 |
| parakeet | 4.94% | 4.41% | 0.00% | 138 |
| deepgram | 5.32% | 4.74% | 0.00% | 162 |

### general

- HF: `danielrosehill/General-English-Sentences` split=`test`
- Note: Everyday email/message dictation; first 150 of HF test via streaming (deterministic prefix)
- Audio hours in sample: 0.188

| Engine | Corpus WER | Mean WER | Median WER | Mean ms |
| --- | ---: | ---: | ---: | ---: |
| nano | 6.14% | 6.22% | 0.00% | 367 |
| parakeet | 7.55% | 8.18% | 5.69% | 183 |
| deepgram | 7.94% | 8.85% | 6.90% | 148 |

### tech

- HF: `danielrosehill/Tech-Sentences` split=`test`
- Note: Tech vocabulary dictation; first 150 of HF test via streaming (deterministic prefix)
- Audio hours in sample: 0.197

| Engine | Corpus WER | Mean WER | Median WER | Mean ms |
| --- | ---: | ---: | ---: | ---: |
| nano | 6.92% | 7.23% | 2.78% | 374 |
| parakeet | 7.03% | 7.13% | 5.88% | 261 |
| deepgram | 9.30% | 9.58% | 7.14% | 155 |

## Artifacts

- Manifests: `eval/data/dictation/<suite>/manifest.json` (local-only; gitignored under `eval/data/`)
- Per-clip raw: `eval/bench/results/cohere-overnight/dictation-bakeoff/raw/<engine>/<suite>/<id>.json` (local-only; not committed)
- Per-clip scores: `…/scores/<engine>/<suite>.jsonl` (tracked)
- Machine report: `…/report.json` (tracked)

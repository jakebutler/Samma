# Dictation bake-off — content / share pack

**Date:** 2026-12-10  
**Decision context:** Validate Cohere Transcribe 2 Nano (local) + Deepgram Nova-3 (direct API) vs Parakeet for Gransper English dictation.  
**Companion:** AMI meeting stress test in [#47](https://github.com/jakebutler/Samma/issues/47) (Nano 19.4% / Parakeet 21.3% / DG 21.8% on Mix-Headset).

## One-liner

On **390 real phone-dictation clips** (short fragments + everyday sentences + tech vocab), **local Cohere Nano leads corpus WER** (6.3%), Parakeet is close (7.1%), Deepgram Nova-3 direct is slightly behind (8.4%) but fastest (~154 ms mean). This lands in the “pretty good / industry folklore” band — unlike AMI meetings (~20%).

## Protocol (cite this)

| | |
| --- | --- |
| Suites | `Hebrish/Fragment-Sentences` train (n=90, all); `danielrosehill/General-English-Sentences` test prefix n=150; `danielrosehill/Tech-Sentences` test prefix n=150 |
| Audio | Phone near-field read-aloud (Irish-accent EN, one speaker); resampled 16 kHz mono WAV |
| Engines | CrispASR Nano Q8_0 Metal; sherpa-onnx Parakeet unified-en-0.6b int8; Deepgram `nova-3` `language=en` direct `/v1/listen` |
| Metric | Corpus WER = Σ edits / Σ ref words; same normalizer as AMI lab (lowercase, strip punctuation) |
| Hours | ~0.45 h audio total; DG spend this run ≈ **$0.12** incremental (ledger ~$1.26 cumulative with AMI) |

**Caveats for honesty:** single speaker; read-aloud not spontaneous push-to-talk; tech/general are first-150 streaming prefixes (not random); number/casing disagreements (e.g. `Q2U` → `Q to U`, `AT2020` → `AT twenty twenty`) inflate WER without blocking comprehension. Clips in this bake-off were pulled with the older linear resampler (pre anti-alias fix in `pull-dictation-sets.py`).

## Headline table

| Suite | n | Nano | Parakeet | Deepgram Nova-3 |
| --- | ---: | ---: | ---: | ---: |
| Fragments (1–6 words) | 90 | **2.7%** | 4.9% | 5.3% |
| General email/message | 150 | **6.1%** | 7.5% | 7.9% |
| Tech / DevOps / AI vocab | 150 | **6.9%** | 7.0% | 9.3% |
| **Pooled** | **390** | **6.3%** | **7.1%** | **8.4%** |

### Latency (mean wall ms / clip)

| Engine | Mean ms | Notes |
| --- | ---: | --- |
| Deepgram Nova-3 | **154** | Network RTT; cold API |
| Parakeet local | 202 | Warm WS server |
| Nano local | 375 | Per-clip CrispASR spawn (process start + model load; not resident) |

Mean latency is **not like-for-like** across engines for the reasons above.

Median clip WER (even-n average of the two middle values, from `report.json`):

| Suite | Nano | Parakeet | Deepgram |
| --- | ---: | ---: | ---: |
| Fragments | 0% | 0% | 0% |
| General | 0% | 5.69% | 6.90% |
| Tech | 2.78% | 5.88% | 7.14% |

Fragments are mostly exact after normalization; general is **not** 0% for Parakeet/Deepgram.

## Story angles

1. **AMI looked “bad” (~20%); dictation looks “good” (~6%).** Same engines, same scorer — difficulty of the audio, not broken models.
2. **Nano leads corpus WER on dictation-shaped data**, with tech vocab a near-tie vs Parakeet (6.9% vs 7.0% corpus WER) — not by itself a mandate to replace Parakeet.
3. **Deepgram still earns the cloud seat:** competitive accuracy, best latency here, BYOK credits, streaming/cleanup path — not because it wins raw WER on this set.
4. **Errors that matter for builders:** brand/model tokens (`Qwen3`, `Q2U`, `CAMEL-AI`, `busylight`) — dictionary / keyterms / cleanup still matter even at 6% WER.

## Example error pairs (tech suite)

| Ref | Nano hyp | Why it scores |
| --- | --- | --- |
| Compare the Q2U with the AT2020 for dictation. | Compare the Q to U with the AT twenty twenty for dictation. | Spoken letters/years vs compact product spelling |
| The docs for CAMEL-AI walk through a simple two-agent role play. | … Camel AI … roleplay. | Hyphen / compound normalization |
| A working busylight saves me from constant taps on the shoulder. | … busy light saved … | Compound + tense |

Deepgram struggled more on `Qwen3` → `Quen three` / `QUEN three` in this sample.

## Artifact map (for writers / reproducibility)

```
eval/data/dictation/                         # local-only (gitignored)
  pull-summary.json
  fragment|general|tech/manifest.json
  …/audio/*.wav
  …/refs/*.txt

eval/bench/results/cohere-overnight/dictation-bakeoff/
  CONTENT-NOTES.md          # auto tables (tracked)
  SHARE-PACK.md             # this file (tracked)
  report.json               # machine-readable (tracked)
  scores/<engine>/<suite>.jsonl  # tracked
  raw/<engine>/<suite>/<id>.json # local-only (not committed)

eval/bench/cohere-overnight/
  pull-dictation-sets.py
  run-dictation-bakeoff.js
  local-nano.js / local-parakeet.js / deepgram-direct.js
```

## Product takeaway

| Layer | Pick | Evidence |
| --- | --- | --- |
| Local default | **Cohere Nano** (candidate) | Best corpus WER on these dictation suites + AMI win vs Parakeet; tech vocab near-tie |
| Cloud / API | **Deepgram Nova-3 direct** | Close enough on dictation; faster; credits; meeting/cleanup path |
| Keep measuring | Private user dictation + dictionary hit-rate | Public sets still one-speaker / read-aloud |

## Related

- Lab notebook + AMI + OR bake-off: https://github.com/jakebutler/Samma/issues/47  
- Epic: https://github.com/jakebutler/Samma/issues/36  

# Round 3 — 15-meeting benchmark results (10 new AMI + 3 ICSI)

Engines: parakeet (unified-en-0.6b int8, 30s chunks), moonshine base v2 quant
(sherpa-onnx, 9s chunks), whisper base/small/medium + distil-large-v3
(whisper.cpp). Scoring: scripts/eval/run-transcription-eval.js, unchanged
scoring/normalization; whisper.cpp word timestamps clamped non-monotonic as in
rounds 1-2. IS1001a/ES2004a are not re-published here (round-1 results stand;
rescoring their archived hypotheses reproduced them exactly).

Raw outputs: eval/bench/results/<engine>/<meeting>.{transcript,engine}.json
Scores: eval/bench/scores-r3/<engine>.{ami,icsi}.json
Driver: eval/bench/bench-r3.js, eval/bench/bench-r3-run.sh

## Per-meeting ASR WER, hyp words / gold words (13 new meetings)

AMI (headset):

| meeting | parakeet | moonshine | base | small | medium | distil-large-v3 |
|---|---|---|---|---|---|---|
| ES2002a | 21.0% (2277/2600) | 35.0% (2385/2600) | 128.5% (3757/2600) | 41.2% (2229/2600) | 42.1% (2426/2600) | 45.7% (2631/2600) |
| ES2003a | 13.7% (1870/2038) | 34.6% (1910/2038) | 39.5% (1890/2038) | 36.8% (1840/2038) | 38.9% (1860/2038) | 37.9% (2076/2038) |
| ES2005a | 28.5% (662/747) | 34.4% (687/747) | 44.8% (731/747) | 45.0% (678/747) | 38.7% (714/747) | 49.3% (817/747) |
| ES2006a | 13.2% (2468/2776) | 22.9% (2555/2776) | 41.2% (2243/2776) | 29.5% (2452/2776) | 30.1% (2409/2776) | 32.7% (2757/2776) |
| IS1002b | 16.8% (7003/7607) | 29.3% (7384/7607) | 36.2% (7124/7607) | 36.4% (6852/7607) | 34.6% (6998/7607) | 35.2% (7290/7607) |
| IS1003b | 19.3% (3216/3760) | 34.7% (3568/3760) | 49.8% (2466/3760) | 39.9% (2923/3760) | 33.6% (3221/3760) | 34.5% (3519/3760) |
| IS1004b | 16.3% (5464/6300) | 23.2% (5873/6300) | 29.8% (5503/6300) | 28.0% (5530/6300) | 29.8% (5325/6300) | 27.1% (5735/6300) |
| IS1005a | 19.0% (1418/1661) | 38.3% (1517/1661) | 39.1% (1531/1661) | 36.0% (1325/1661) | 40.2% (1318/1661) | 37.9% (1579/1661) |
| TS3005a | 24.0% (2389/3007) | 37.3% (2828/3007) | 68.1% (2893/3007) | 34.8% (2480/3007) | 66.0% (2829/3007) | 40.2% (2785/3007) |
| TS3006a | 35.2% (1844/2725) | 34.3% (2195/2725) | 51.2% (2219/2725) | 42.0% (2462/2725) | 100.0% (122/2725) | 36.7% (2394/2725) |

ICSI (interactional, far-field):

| meeting | parakeet | moonshine | base | small | medium | distil-large-v3 |
|---|---|---|---|---|---|---|
| Bdb001 | 29.2% (7661/9151) | 31.1% (8754/9151) | 36.1% (8743/9151) | 34.0% (8927/9151) | 34.2% (8966/9151) | 35.6% (9201/9151) |
| Bmr001 | 34.8% (5908/6406) | 46.1% (6284/6406) | 53.6% (6701/6406) | 44.2% (6646/6406) | 41.0% (6406/6406) | 42.9% (6704/6406) |
| Bed002 | 29.2% (9384/10494) | 35.0% (10103/10494) | 38.9% (10137/10494) | 80.9% (13712/10494) | 35.6% (10094/10494) | 37.5% (10867/10494) |

## Aggregates (micro WER, word-weighted; macro in parens; hyp/gold word ratio)

| engine | AMI (10 new) | ICSI (3) |
|---|---|---|
| parakeet | 19.4% (20.7%) ratio 0.861 | 30.6% (31.1%) ratio 0.881 |
| moonshine | 30.7% (32.4%) ratio 0.930 | 36.4% (37.4%) ratio 0.965 |
| base | 48.8% (52.8%) ratio 0.914 | 41.5% (42.9%) ratio 0.982 |
| small | 35.5% (37.0%) ratio 0.866 | 55.4% (53.0%) ratio 1.124 |
| medium | 42.6% (45.4%) ratio 0.819 | 36.4% (36.9%) ratio 0.978 |
| distil-large-v3 | 35.4% (37.7%) ratio 0.951 | 38.2% (38.7%) ratio 1.028 |

## Findings

- Round-1 ordering (parakeet < moonshine < distil ≈ small ≈ medium < base)
  holds on the 10 new AMI meetings: 19.4 < 30.7 < 35.4 ≈ 35.5 < 42.6 < 48.8.
- Two ICSI inversions: whisper small collapses to 55.4% (Bed002 hallucination:
  13,712 hyp words vs 10,494 gold, 80.9% WER) dropping it below base; and
  moonshine ties whisper medium (36.4% both).
- Per-meeting inversion: TS3006a is the only meeting where parakeet (35.2%)
  loses to moonshine (34.3%).
- Whisper medium on TS3006a emitted 122 hyp words vs 2,725 gold (generation
  collapse on that meeting; 100.0% WER). Whisper base on ES2002a
  over-transcribed (3,757 vs 2,600 gold, 128.5% WER).
- Under-transcription caveat check: parakeet 0.861/0.881 and moonshine
  0.930/0.965 hyp/gold ratios on the new meetings — milder than round 1's
  ~0.78 on IS1001a but still present.
- Reproduction: rescoring IS1001a/ES2004a from archived hypotheses reproduced
  round-1 WERs exactly for all six engines.

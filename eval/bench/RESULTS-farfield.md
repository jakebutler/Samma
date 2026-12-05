# Round 4 — far-field benchmark (DiPCo S01/S07/S08) + TagSpeech-AMI feasibility

Question this round answers: do the headset-corpus engine rankings survive
contact with far-field audio? Gransper's system-audio tap lives in that regime.
Audio: DiPCo U01 array channel 1 (single distant mic), 3 sessions (47.4, 26.3,
15.8 min). Engines: parakeet (unified-en-0.6b int8, 30s chunks), whisper.cpp
ggml-medium, moonshine base v2 quant, all sharing the sherpa diarizer. Scoring
via scripts/eval/run-transcription-eval.js, unchanged; DiPCo suite added as a
pinned set (lib/dipco-pins.js, SHA-256 verified, CDLA-Permissive 1.0).

**CAVEAT — treat WERs as indicative, ordering as the signal.** DiPCo's released
transcripts are not hand-verified: word timings are interpolated within
transcript groups, and the reference text is imperfect (disfluencies,
incomplete speech). Absolute WER is inflated far beyond the ~26.5% noise-arm
baseline seen on AMI/ICSI; the meaningful comparison is engine ordering.

## Per-meeting ASR WER (DiPCo, far-field U01.CH1)

| session | parakeet | whisper medium | moonshine |
|---|---|---|---|
| S01 (47.4 min) | **87.4%** (4898/8509) | 90.2% (3041/8509) | 91.8% (7126/8509) |
| S07 (26.3 min) | **83.0%** (2994/4852) | 85.1% (3792/4852) | 87.1% (3920/4852) |
| S08 (15.8 min) | **87.3%** (1300/2559) | 92.3% (921/2559) | 92.1% (1955/2559) |

Verdict: **parakeet keeps the lead outside headset conditions** — lowest WER on
every session, same ordering as rounds 1–3 on headset audio. whisper-medium
under-transcribes badly on far-field audio (hyp/gold word ratio 0.36–0.78 —
on S01 it emitted barely a third of the reference volume), consistent with its
known chunk-boundary/silence behavior getting worse on noisy distant-mic
input. TagSpeech-AMI could not be run (see below).

## TagSpeech-AMI: measured-infeasible on the M1 benchmark Mac

Every int4 runtime path was tried and timed on a 0.5B proxy before
extrapolating to the 7B backbone (full evidence + numbers:
results/tagspeech-ami/INFEASIBLE-ON-M1.md):

- quanto int4 + MPS: extension needed a C++20 flag patch; its Metal unpack
  kernel then crashes (SIGTRAP) at the first quantized matmul.
- quanto int4 + MPS with CPU-unpack override: 1.53 tok/s on 0.5B → ~0.11 tok/s
  at 7B ⇒ ~35 h per ICSI meeting.
- torchao int4 + MPS: requires mslk ≥ 1.0; PyPI's "mslk" is a 0.0.0 stub
  (name-squatter), the real library is not installable.
- quanto int4 CPU: 2.89 tok/s on 0.5B → ~0.21 tok/s at 7B ⇒ ~65 h per meeting.

The bf16 checkpoint (16.66 GB) does not fit 16 GB unified memory, and no
llama.cpp/MLX implementation of the TagSpeech architecture exists. **Verdict:
TagSpeech-AMI scoring needs a CUDA-class GPU; the ICSI held-out test and the
DiPCo arm are unrunnable on this hardware.** Recorded as measured-infeasible,
not skipped.

## Contamination evidence (issue #3)

AudenAI/TagSpeech-AMI model card lists `edinburghcstr/ami` as its dataset and
states fine-tuning on ~65 h of AMI meeting speech only. It was therefore not
scored on any AMI meeting here (and could not be scored at all — see above);
its intended held-out tests were ICSI (headset) and DiPCo (far-field).

Raw outputs: eval/bench/results/{parakeet,whisper-medium,moonshine-medium}/S0{1,7,8}.transcript.json
Scores: eval/bench/scores-r4-farfield/<engine>.dipco.{json,log}
Driver: eval/bench/bench-ff.js (whisper inference timeout raised 280s→1800s:
47-min single-pass far-field files exceed the old limit — S01's first whisper
attempt died on it)

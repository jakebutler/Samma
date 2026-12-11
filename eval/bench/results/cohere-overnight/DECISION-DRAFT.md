# Cohere Transcribe 2 overnight decision draft

Generated: 2026-12-10T22:00:46.684Z

## Local Nano vs Parakeet (primary; cases: IS1001a, ES2004a, ES2002a, ES2003a, ES2005a, ES2006a, IS1002b, IS1003b, IS1004b, IS1005a, TS3005a, TS3006a)
- Nano mean AMI WER: 0.1939
- Parakeet mean AMI WER (committed hyps): 0.2129
- Accuracy gate (≤ Parakeet + 1pt): true
- Fitness peak RSS MB: 1089.6094 (gate ≤2500: true)
- Fitness speed factor (RTFx = audio_duration / wall_time; higher = faster than real time) on IS1001a: 57.6849
- Fitness latency note: speedFactor includes CrispASR process start and model load (cold spawn per call).
- Dictation clip latency note: Each sample cold-spawns CrispASR; medians/p95 include process start and model load, not resident-model decode only.

## OpenRouter product bake-off (English; meetings attempted: IS1001a, ES2004a, ES2002a, ES2003a, ES2005a, ES2006a, IS1002b, IS1003b, IS1004b, IS1005a, TS3005a, TS3006a)

Each model mean is only over cases that model produced. Prefer `commonCasesMeanWer` when comparing engines.
ASR-arm DER on these hypotheses is not engine-comparable (ASR-only emit-hypothesis segments).

- cohere/transcribe-2-nano: mean WER 0.2520 over [ES2005a]
- cohere/transcribe-2: mean WER 0.2700 over [ES2005a]
- elevenlabs/scribe-v2: mean WER 0.1984 over [IS1001a, ES2004a, ES2003a, ES2005a, IS1005a]
- mistralai/voxtral-mini-transcribe-3-0: mean WER 0.1930 over [ES2003a, IS1005a]

Spend ledger USD: 0.5658

## Notes
- English only (per product scope).
- Scribe comparison uses OpenRouter `elevenlabs/scribe-v2` (v3 not available there).
- Local 2B parked; cloud 2B included in OpenRouter arm.
- Separate `scores-or-all-*` / `scores-or-mp3-*` files are from other OpenRouter runs (chunked/full-AMI or MP3); do not mix their WER with this phase's means without matching case sets.

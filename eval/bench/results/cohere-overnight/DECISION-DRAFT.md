# Cohere Transcribe 2 overnight decision draft

Generated: 2026-12-10T06:54:36.541Z

## Local Nano vs Parakeet (primary)
- Nano mean AMI WER: 0.19391666666666665
- Parakeet mean AMI WER (committed hyps): 0.21291666666666667
- Accuracy gate (≤ Parakeet + 1pt): true
- Fitness peak RSS MB: 1089.609375 (gate ≤2500: true)
- Fitness RTF on IS1001a: 57.684878482137194

## OpenRouter product bake-off (English, IS1001a + ES2004a)
- cohere/transcribe-2-nano: mean WER 0.252
- cohere/transcribe-2: mean WER 0.27
- elevenlabs/scribe-v2: mean WER 0.1984
- mistralai/voxtral-mini-transcribe-3-0: mean WER 0.193

Spend ledger USD: 0.5658011332746959

## Notes
- English only (per product scope).
- Scribe comparison uses OpenRouter `elevenlabs/scribe-v2` (v3 not available there).
- Local 2B parked; cloud 2B included in OpenRouter arm.
# Round 2: Moonshine base-en v2 quantized (sherpa-onnx), substituted for Moonshine Medium

DIRECTORY NAME IS A MISNOMER: results live under `moonshine-medium/` for round-2
bookkeeping, but the model is Moonshine base-en v2 quantized. Do not read these
numbers as Moonshine Medium.

NOTE — substitution: no Moonshine Medium ONNX conversion exists (sherpa-onnx
upstream ships only tiny/base; moonshine-ai/moonshine-streaming-medium on HF is
safetensors-only, and the local sherpa-onnx 1.13.8 ws binary supports offline
v1/v2 only, no streaming). Closest available: moonshine-base-en v2 quantized
(sherpa-onnx official release asset sherpa-onnx-moonshine-base-en-quantized-2026-02-27.tar.bz2).
```
# tarball SHA-256
43232c1d13013d37317163baec3135bd771a186a4356f28c889bab453bb0e891
# encoder_model.ort
7c66495948d0d08ec1af454cd4b5514862ae6511e94712a60e6d83eaec8dc8cf
# decoder_model_merged.ort
d9d7b333af34bc552580576ddcf248a1c6c839e0d3b43b09afb9376ed009899d
# tokens.txt
2870d843e14c1e187bf1913a521562a63b53933814bd7f2145120468f494a049
```
Models live untracked in eval/data/bench/models/.

Chunking deviation: Moonshine's ONNX graphs return empty output for inputs
beyond ~10s (verified 10-30s fail, 5-9s work), so it ran with 9s chunks instead
of Parakeet's 30s. Emission path (whole-meeting word spreading + shared diarizer
segments) is unchanged from round 1.

Files here: <meeting>.moonshine.json = raw engine output,
<meeting>.transcript.json = hypothesis fed to the harness.

Rescore (after `npm run eval:fetch-datasets`, which populates eval/data/ami): npm run eval:transcription -- --suite=ami --hypothesis-dir=eval/bench/results/moonshine-medium

# Round 2: distil-whisper large-v3 (whisper.cpp)

Model: ggml-distil-large-v3.bin from the official distil-whisper/distil-large-v3-ggml
Hugging Face repo (MIT license, conversion by distil-whisper maintainers).
SHA-256: 2883a11b90fb10ed592d826edeaee7d2929bf1ab985109fe9e1e7b4d2b69a298
Cached at ~/.cache/openwhispr/whisper-models/ggml-distil-large-v3.bin.

Run: same full-file whisper.cpp path as round 1 (whisper-server-darwin-arm64,
Metal, verbose_json with word timestamps; non-monotonic timestamps clamped at
emission exactly as round 1). Files here: <meeting>.whisper.json = raw engine
output, <meeting>.transcript.json = hypothesis fed to the harness.

Rescore (after `npm run eval:fetch-datasets`, which populates eval/data/ami): npm run eval:transcription -- --suite=ami --hypothesis-dir=eval/bench/results/distil-large-v3

# TagSpeech-AMI: measured-infeasible on the M1 benchmark Mac (16 GB, 2020 MBP)

Every int4 runtime path was tried and measured on a 0.5B proxy (Qwen2.5-0.5B-Instruct)
before extrapolating to the 7B backbone (Qwen2.5-7B-Instruct GPTQ-Int4). All timings
from 2026-12-05, torch 2.15, transformers latest, Python 3.11 venv (`.venv-tagspeech`).

## Attempts

1. **quanto 0.2.7 int4, MPS (bundled Metal kernel)** — its JIT extension passes
   `extra_cflags=["-std=c++17"]`, which overrides torch's `-std=c++20` (last flag wins)
   and fails to compile against torch 2.15 headers. Patched venv-locally to C++20; it
   then compiles and loads weights, but the Metal unpack kernel **crashes with SIGTRAP
   (Trace/BPT trap, exit 133)** at the first quantized matmul. Not usable.

2. **quanto 0.2.7 int4, MPS with CPU-unpack override** (override `quanto::unpack` MPS
   dispatch to unpack on CPU and move back) — runs, but measures **1.53 tok/s on 0.5B**.

3. **torchao 0.18.0 int4, MPS** — `Int4WeightOnlyConfig` requires `mslk >= 1.0.0`
   (its Metal kernel library). The PyPI `mslk` package is a 0.0.0 stub with no module
   (name-squatter); the real library is not installable from PyPI. Path blocked.

4. **quanto 0.2.7 int4, CPU (native)** — runs, **2.89 tok/s on 0.5B**.

## Extrapolation to the 7B backbone

Decode is memory-bandwidth-bound; cost scales ~linearly with parameter count (14x):

- MPS + CPU-unpack: ~0.11 tok/s
- CPU native: ~0.21 tok/s

An ICSI meeting (~2 h audio) is ~240 30-s chunks; each needs roughly 80 LLM tokens of
transcription. At ~0.15 tok/s that is ~35 hours **per meeting** — and the bf16
checkpoint (16.66 GB) does not fit 16 GB unified memory at all. llama.cpp/MLX cannot
substitute: TagSpeech is a custom audio-encoder + LLM architecture with no
llama.cpp/MLX graph available.

**Verdict:** TagSpeech-AMI cannot be scored on this Mac in bounded time. The ICSI
held-out test and the DiPCo far-field arm for TagSpeech-AMI are unrunnable here;
running them needs a CUDA-class GPU (or an MLX port of the architecture, which does
not exist).

## Contamination evidence (recorded per issue #3)

The AudenAI/TagSpeech-AMI model card (huggingface.co/AudenAI/TagSpeech-AMI) lists
`edinburghcstr/ami` as its dataset and states the checkpoint was fine-tuned on
approximately 65 hours of AMI meeting speech only — no other training corpus. It was
therefore **not** scored on any AMI meeting here; its intended held-out tests were
ICSI (headset, unseen corpus) and DiPCo (far-field, unseen corpus), both blocked by
the hardware limit above.

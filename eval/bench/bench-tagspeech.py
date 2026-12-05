#!/usr/bin/env python3
"""TagSpeech-AMI benchmark runner for the far-field round (untracked).

Runs AudenAI/TagSpeech-AMI over one meeting's audio in 30s chunks (the model
card's recommended max inference length; chunking logic is not provided by the
repo, so this script supplies fixed-window chunking) and writes raw segments:

    <out> {"engine": ..., "elapsedMs": ..., "segments": [{start, end, text, speaker_id}]}

FIDELITY NOTE (disclosed in all reported results): the checkpoint's frozen
Qwen2.5-7B-Instruct backbone ships as 15.2 GB of bf16 shards, which cannot fit
this benchmark Mac (16 GB unified memory, ~18 GB free disk). The backbone is
therefore loaded from the official pre-quantized GPTQ-Int4 release of the SAME
Qwen2.5-7B-Instruct weights (Qwen/Qwen2.5-7B-Instruct-GPTQ-Int4). The
TagSpeech-trained components (dual audio encoders, projectors, digit
embeddings, tokenizer) are the released checkpoint files, unmodified.

Usage: bench-tagspeech.py <audio.wav> <out.json> [max-chunk-sec]
"""
import json
import os
import re
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))  # repo root
MODELS = os.path.join(ROOT, "eval", "data", "bench", "models")
TAGSPEECH_DIR = os.path.join(MODELS, "TagSpeech-AMI")
GPTQ_DIR = os.path.join(MODELS, "Qwen2.5-7B-Instruct-GPTQ-Int4")
AUDEN_EXAMPLES = os.path.join(MODELS, "Auden", "examples", "tagspeech")

os.environ.setdefault("HF_HOME", os.path.join(MODELS, "hf-cache"))
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")
os.environ.setdefault("PYTHONPATH", AUDEN_EXAMPLES)

import torch  # noqa: E402
from transformers import AutoModelForCausalLM  # noqa: E402

_orig_from_config = AutoModelForCausalLM.from_config.__func__


def _patched_from_config(config, **kwargs):
    """LalmModel.__init__ calls AutoModelForCausalLM.from_config(llm_config) to
    build the (frozen) backbone. Substitute the official GPTQ-Int4 copy of the
    same Qwen2.5-7B-Instruct weights instead of materializing a random 7B.
    TagSpeech's from_pretrained later tries to load llm/ shards — those are
    deliberately not downloaded, and that loader path is fail-soft (warning)."""
    if getattr(_patched_from_config, "_used", False):
        raise RuntimeError("TagSpeech LLM backbone initialized twice")
    _patched_from_config._used = True
    assert config.model_type == "qwen2", f"unexpected backbone type {config.model_type}"
    assert config.num_hidden_layers == 28 and config.hidden_size == 3584, "backbone config mismatch"
    return AutoModelForCausalLM.from_pretrained(
        GPTQ_DIR, torch_dtype=torch.float16, attn_implementation="sdpa"
    )


AutoModelForCausalLM.from_config = classmethod(_patched_from_config)

sys.path.insert(0, AUDEN_EXAMPLES)


def main():
    audio_path, out_path = sys.argv[1], sys.argv[2]
    chunk_sec = float(sys.argv[3]) if len(sys.argv) > 3 else 30.0
    assert chunk_sec <= 30.0, "model card recommends <= 30s inference"

    import soundfile as sf
    from model import TagSpeechModel as TagSpeech  # README's `TagSpeech` alias does not exist

    wav, sr = sf.read(audio_path, dtype="float32", always_2d=True)
    if wav.shape[1] > 1:
        wav = wav.mean(axis=1)
    else:
        wav = wav[:, 0]
    assert sr == 16000, f"expected 16kHz audio, got {sr}"
    dur = len(wav) / sr

    print(f"loading TagSpeech-AMI (backbone: GPTQ-Int4 of the frozen Qwen2.5-7B-Instruct)", flush=True)
    t0 = time.time()
    device = "mps" if torch.backends.mps.is_available() else "cpu"
    model = TagSpeech.from_pretrained(TAGSPEECH_DIR).to(device).eval()
    print(f"model loaded on {device} in {time.time()-t0:.0f}s", flush=True)

    audio_token = model.config.audio_token
    segments = []
    elapsed_ms = 0
    n_chunks = int((dur + 0.999) // chunk_sec)
    for i in range(n_chunks):
        start_s, end_s = i * chunk_sec, min((i + 1) * chunk_sec, dur)
        chunk_path = os.path.join(MODELS, f"_chunk.wav")
        sf.write(chunk_path, wav[int(start_s * sr):int(end_s * sr)], sr)
        messages = [[{"role": "user", "content": f"<text>{audio_token}</text>\n<speaker>{audio_token}</speaker>"}]]
        tc0 = time.time()
        try:
            outputs = model.generate([chunk_path], messages, max_new_tokens=1200, num_beams=1, do_sample=False)
        except Exception as e:  # keep going: one bad chunk must not kill the meeting
            print(f"chunk {i} generate failed: {type(e).__name__}: {e}", flush=True)
            continue
        elapsed_ms += (time.time() - tc0) * 1000
        for output in outputs:
            segments.extend(parse_xml_output(output, start_s, end_s))
        print(f"chunk {i+1}/{n_chunks}: {len(segments)} segments total", flush=True)

    with open(out_path, "w") as f:
        json.dump({
            "engine": "AudenAI/TagSpeech-AMI (frozen Qwen2.5-7B-Instruct backbone @ GPTQ-Int4, 30s chunks)",
            "elapsedMs": round(elapsed_ms),
            "backboneNote": "backbone substituted with official GPTQ-Int4 of the same frozen weights; 16GB Mac cannot hold bf16",
            "segments": segments,
        }, f, indent=2)
    words = sum(len(s["text"].split()) for s in segments)
    print(f"DONE {out_path}: {len(segments)} segments, {words} words, {elapsed_ms/1000:.0f}s inference", flush=True)


def parse_xml_output(output, start_s, end_s):
    """Parse TagSpeech XML utterances into segments, shifting chunk-relative
    times into meeting-absolute time. Robust to unparsable chunks (regex)."""
    segments = []
    try:
        from utils.xml_utils import xml_to_json
        data = xml_to_json(output)
        if data and isinstance(data, dict):
            for seg in data.get("segments", []):
                try:
                    segments.append({
                        "start": start_s + float(seg["start"]),
                        "end": start_s + float(seg["end"]),
                        "text": (seg.get("text") or "").strip(),
                        "speaker_id": str(seg.get("speaker_id", "0")),
                    })
                except (KeyError, TypeError, ValueError):
                    continue
            if segments:
                return segments
    except Exception:
        pass
    for m in re.finditer(
        r'<utterance[^>]*start="([\d.]+)"[^>]*end="([\d.]+)"[^>]*speaker_id="(\d+)"[^>]*>(.*?)</utterance>|'
        r'<utterance[^>]*speaker_id="(\d+)"[^>]*start="([\d.]+)"[^>]*end="([\d.]+)"[^>]*>(.*?)</utterance>',
        output, re.S,
    ):
        g = m.groups()
        if g[0] is not None:
            segments.append({"start": start_s + float(g[0]), "end": start_s + float(g[1]), "speaker_id": g[2], "text": g[3].strip()})
        else:
            segments.append({"start": start_s + float(g[5]), "end": start_s + float(g[6]), "speaker_id": g[4], "text": g[7].strip()})
    return segments


if __name__ == "__main__":
    main()

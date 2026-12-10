#!/usr/bin/env python3
"""Pull HF dictation test splits (subsampled) into eval/data/dictation/.

Writes:
  eval/data/dictation/<suite>/manifest.json
  eval/data/dictation/<suite>/audio/<id>.wav
  eval/data/dictation/<suite>/refs/<id>.txt

Suites:
  tech     — danielrosehill/Tech-Sentences test (subsample)
  general  — danielrosehill/General-English-Sentences test (subsample)
  fragment — Hebrish/Fragment-Sentences train (no official test; use all)
"""

from __future__ import annotations

import argparse
import hashlib
import io
import json
from pathlib import Path

import numpy as np
import soundfile as sf
from datasets import Audio, load_dataset

ROOT = Path(__file__).resolve().parents[3]
OUT_ROOT = ROOT / "eval" / "data" / "dictation"

SUITES = {
    "tech": {
        "hf": "danielrosehill/Tech-Sentences",
        "split": "test",
        "n": 150,
        "text_key": "text",
        "streaming": True,
        "note": "Tech vocabulary dictation; first 150 of HF test via streaming (deterministic prefix)",
    },
    "general": {
        "hf": "danielrosehill/General-English-Sentences",
        "split": "test",
        "n": 150,
        "text_key": "text",
        "streaming": True,
        "note": "Everyday email/message dictation; first 150 of HF test via streaming (deterministic prefix)",
    },
    "fragment": {
        "hf": "Hebrish/Fragment-Sentences",
        "split": "train",
        "n": None,  # all
        "text_key": "text",
        "streaming": False,
        "note": "1–6 word fragments; HF has no test split — using full train (n≈90)",
    },
}


def stable_id(row, idx: int) -> str:
    raw = str(row.get("id") or row.get("sentence_id") or idx)
    safe = "".join(c if c.isalnum() or c in "-_" else "_" for c in raw)[:80]
    if not safe or safe == "_":
        safe = f"row{idx}"
    # Hash to avoid collisions after sanitization
    h = hashlib.sha1(f"{raw}:{idx}".encode()).hexdigest()[:8]
    return f"{safe}_{h}"


def write_wav_16k_mono(path: Path, array: np.ndarray, sr: int) -> float:
    """Resample to 16 kHz mono and write PCM wav. Returns duration seconds."""
    if array.ndim > 1:
        array = array.mean(axis=1)
    array = np.asarray(array, dtype=np.float32)
    if sr != 16000:
        # Linear resample — fine for ASR eval clips; avoids torchcodec dependency.
        n_out = int(round(len(array) * 16000 / sr))
        x_old = np.linspace(0.0, 1.0, num=len(array), endpoint=False)
        x_new = np.linspace(0.0, 1.0, num=n_out, endpoint=False)
        array = np.interp(x_new, x_old, array).astype(np.float32)
        sr = 16000
    array = np.clip(array, -1.0, 1.0)
    path.parent.mkdir(parents=True, exist_ok=True)
    sf.write(str(path), array, sr, subtype="PCM_16")
    return float(len(array) / sr)


def decode_audio_bytes(audio_obj) -> tuple[np.ndarray, int]:
    """Decode HF Audio(decode=False) payload via soundfile."""
    if isinstance(audio_obj, dict):
        if audio_obj.get("array") is not None:
            return np.asarray(audio_obj["array"]), int(audio_obj["sampling_rate"])
        raw = audio_obj.get("bytes")
        if raw is None and audio_obj.get("path"):
            data, sr = sf.read(audio_obj["path"], dtype="float32", always_2d=False)
            return np.asarray(data), int(sr)
        if raw is None:
            raise ValueError(f"audio object missing bytes/path: keys={list(audio_obj)}")
        data, sr = sf.read(io.BytesIO(raw), dtype="float32", always_2d=False)
        return np.asarray(data), int(sr)
    raise TypeError(f"unexpected audio type {type(audio_obj)}")


def pick_indices(n_total: int, n_want: int | None, seed: int) -> list[int]:
    rng = np.random.default_rng(seed)
    if n_want is None or n_want >= n_total:
        return list(range(n_total))
    return sorted(rng.choice(n_total, size=n_want, replace=False).tolist())


def pull_suite(name: str, seed: int, force: bool) -> dict:
    meta = SUITES[name]
    out = OUT_ROOT / name
    manifest_path = out / "manifest.json"
    if manifest_path.exists() and not force:
        print(f"skip {name}: {manifest_path} exists (use --force)")
        return json.loads(manifest_path.read_text())

    print(f"loading {meta['hf']} split={meta['split']} streaming={meta.get('streaming')} …")
    audio_dir = out / "audio"
    refs_dir = out / "refs"
    audio_dir.mkdir(parents=True, exist_ok=True)
    refs_dir.mkdir(parents=True, exist_ok=True)

    pairs: list[tuple[int, dict]] = []
    if meta.get("streaming"):
        # Stream a deterministic prefix — avoids multi-GB shard downloads for a 150-clip sample.
        ds = load_dataset(meta["hf"], split=meta["split"], streaming=True)
        ds = ds.cast_column("audio", Audio(decode=False))
        want = meta["n"] or 150
        for row in ds:
            text = (row.get(meta["text_key"]) or "").strip()
            if not text:
                continue
            pairs.append((len(pairs), row))
            if len(pairs) >= want:
                break
        print(f"  streamed selected={len(pairs)}")
    else:
        ds = load_dataset(meta["hf"], split=meta["split"])
        ds = ds.cast_column("audio", Audio(decode=False))
        idxs = pick_indices(len(ds), meta["n"], seed)
        print(f"  total={len(ds)} selected={len(idxs)}")
        pairs = [(int(idx), ds[int(idx)]) for idx in idxs]

    items = []
    for i, (src_idx, row) in enumerate(pairs):
        text = (row.get(meta["text_key"]) or "").strip()
        if not text:
            continue
        arr, sr = decode_audio_bytes(row["audio"])
        cid = stable_id(row, src_idx)
        wav_path = audio_dir / f"{cid}.wav"
        ref_path = refs_dir / f"{cid}.txt"
        if force or not wav_path.exists():
            dur = write_wav_16k_mono(wav_path, arr, sr)
        else:
            dur = float(row.get("duration_s") or (len(arr) / sr if sr else 0))
        ref_path.write_text(text + "\n", encoding="utf-8")
        items.append(
            {
                "id": cid,
                "sourceIndex": int(src_idx),
                "text": text,
                "durationSec": round(dur, 3) if dur is not None else None,
                "wav": str(wav_path.relative_to(ROOT)),
                "ref": str(ref_path.relative_to(ROOT)),
                "categories": row.get("categories"),
                "duration_s_field": row.get("duration_s"),
            }
        )
        if (i + 1) % 25 == 0:
            print(f"  wrote {i + 1}/{len(pairs)}")

    manifest = {
        "suite": name,
        "hf": meta["hf"],
        "split": meta["split"],
        "seed": seed,
        "requestedN": meta["n"],
        "note": meta["note"],
        "n": len(items),
        "totalDurationSec": round(sum(x["durationSec"] or 0 for x in items), 2),
        "items": items,
    }
    out.mkdir(parents=True, exist_ok=True)
    manifest_path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    print(f"wrote {manifest_path} n={manifest['n']} hours={manifest['totalDurationSec']/3600:.2f}")
    return manifest


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--suites", default="tech,general,fragment")
    ap.add_argument("--seed", type=int, default=47)
    ap.add_argument("--force", action="store_true")
    args = ap.parse_args()
    results = {}
    for name in [s.strip() for s in args.suites.split(",") if s.strip()]:
        if name not in SUITES:
            raise SystemExit(f"unknown suite {name}; choose {list(SUITES)}")
        results[name] = pull_suite(name, args.seed, args.force)
    summary = {
        k: {"n": v["n"], "hours": round(v["totalDurationSec"] / 3600, 3), "hf": v["hf"], "split": v["split"]}
        for k, v in results.items()
    }
    (OUT_ROOT / "pull-summary.json").write_text(json.dumps(summary, indent=2), encoding="utf-8")
    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()

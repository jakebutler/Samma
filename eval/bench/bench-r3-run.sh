#!/bin/bash
# Round 3: run all engines over the 13 new meetings (10 AMI + 3 ICSI).
# Raw outputs copied per meeting into eval/bench/results/<engine>/.
set -e
cd "$(dirname "$0")/../.."
R="node eval/bench/bench-r3.js"
OUTD=eval/data/bench
RES=eval/bench/results
MODELS_HOME="$HOME/.cache/samma/whisper-models"

run_engine () { # engine_name result_dir
  local eng="$1" dir="$2"; shift 2
  $R "$@" || { echo "FAIL $eng $m"; exit 1; }
  $R emit "$eng" "$m" || { echo "FAIL emit $eng $m"; exit 1; }
  cp "$OUTD/$m.$eng.json" "$RES/$dir/" || { echo "FAIL cp raw $eng $m"; exit 1; }
  cp "$OUTD/hypotheses-$eng/$m.transcript.json" "$RES/$dir/" || { echo "FAIL cp hyp $eng $m"; exit 1; }
}

for m in ES2002a ES2003a ES2005a ES2006a IS1002b IS1003b IS1004b IS1005a TS3005a TS3006a Bdb001 Bmr001 Bed002; do
  echo "=== MEETING $m ==="
  if [ ! -f "$OUTD/$m.diar.json" ]; then
    $R diarize "$m" || { echo "FAIL diarize $m"; exit 1; }
  fi
  run_engine parakeet parakeet parakeet "$m"
  run_engine moonshine moonshine-medium moonshine "$m"
  for pair in "base:ggml-base.bin" "small:ggml-small.bin" "medium:ggml-medium.bin" "distil-large-v3:ggml-distil-large-v3.bin"; do
    eng="${pair%%:*}"; bin="${pair##*:}"
    WHISPER_MODEL="$MODELS_HOME/$bin" $R whisper "$m" || { echo "FAIL whisper-$eng $m"; exit 1; }
    $R emit whisper "$m" || { echo "FAIL emit whisper $m"; exit 1; }
    cp "$OUTD/$m.whisper.json" "$RES/$eng/" || { echo "FAIL cp raw $eng $m"; exit 1; }
    cp "$OUTD/hypotheses-whisper/$m.transcript.json" "$RES/$eng/" || { echo "FAIL cp hyp $eng $m"; exit 1; }
    echo "done whisper $eng $m"
  done
  echo "MEETING $m DONE"
done
echo "ALL_MEETINGS_DONE"

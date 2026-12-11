#!/bin/zsh
# Usage: scripts/fleurs.sh <out-dir> [count]  — first <count> FLEURS test clips for en_us and fa_ir, as app-like m4a.
set -euo pipefail
out=${1:?out dir}; n=${2:-40}
mkdir -p $out/raw
for l in en_us fa_ir; do
  curl -sL "https://huggingface.co/datasets/google/fleurs/resolve/main/data/$l/test.tsv" -o $out/raw/$l.tsv
  awk -F'\t' '!seen[$1]++{print "test/"$2}' $out/raw/$l.tsv | head -$n > $out/raw/$l.list
  mkdir -p $out/raw/$l
  # Streams the whole archive (300–650 MB) but only keeps the listed clips.
  curl -sL "https://huggingface.co/datasets/google/fleurs/resolve/main/data/$l/audio/test.tar.gz" | tar -xzf - -C $out/raw/$l -T $out/raw/$l.list || true
done
python3 -I - "$out" "$n" <<'PY'
import csv, json, os, subprocess, sys
root, n = sys.argv[1], int(sys.argv[2]); items = []
for lang, code in (("en", "en_us"), ("fa", "fa_ir")):
  refs = {}
  for row in csv.reader(open(f"{root}/raw/{code}.tsv"), delimiter="\t", quoting=csv.QUOTE_NONE): refs.setdefault(row[1], row[2])
  d = f"{root}/fleurs-{lang}"; os.makedirs(d, exist_ok=True)
  for i, f in enumerate(sorted(os.listdir(f"{root}/raw/{code}/test"))[:n]):
    m4a = f"{d}/{i:03d}.m4a"
    subprocess.run(["ffmpeg","-loglevel","error","-y","-i",f"{root}/raw/{code}/test/{f}","-ac","1","-ar","48000","-c:a","aac","-b:a","64k",m4a], check=True)
    items.append({"set": f"fleurs-{lang}", "lang": lang, "file": m4a, "ref": refs[f]})
json.dump(items, open(f"{root}/fleurs-manifest.json", "w"), ensure_ascii=False, indent=1)
PY

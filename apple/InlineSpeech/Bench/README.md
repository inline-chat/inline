# InlineSpeechBench

Compares the on-device dictation models in `InlineSpeech` (plus Qwen3-ASR, opt-in) on the same recordings.

```sh
# Test audio (needs ffmpeg). Every clip is re-encoded as 48 kHz mono AAC, which is what the composer records.
scripts/fleurs.sh /tmp/asr/fleurs 40      # FLEURS en_us + fa_ir test clips with references
python3 -I scripts/libri.py /tmp/asr       # 30 LibriSpeech test-other clips, one per speaker
python3 -I scripts/chat.py /tmp/asr        # 24 chat-style lines via `say` + light noise (product names, numbers)
# Merge the manifests into one JSON array of {set, lang, file, ref}.

swift build -c release
.build/release/InlineSpeechBench parakeet-v3 manifest.json parakeet.json --models /tmp/asr/models
python3 -I scripts/score.py parakeet.json whisper.json apple.json
```

Variants: `apple`, `parakeet-v3`, `parakeet-ultra`, `parakeet-v2`, `whisper-turbo`, and with
`BENCH_QWEN=1 swift build -c release` also `qwen3-0.6b` and `qwen3-1.7b`. Pass `--hint` to give each model the clip's
language instead of letting it detect it.

`score.py` reports WER/CER per set, p50/p90 seconds per clip, RTFx (audio seconds per processing second), first-load
time and peak RSS. Apple's model runs in a system process, so its RSS isn't comparable.

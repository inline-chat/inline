# tinyasr (vendored)

- Upstream: https://github.com/dkaraush/tinyasr at `8ca4715e57fce38e7e48a3fc2558776dd29b1d53`, unmodified.
- License: GPL-3.0-or-later (see `LICENSE`), compatible with Inline's AGPL-3.0.
- Used by `apple/InlineSpeech` (Telegram tinyasr dictation engine) through the C API in `include/tinyasr.h`.
- Build the static library with `scripts/apple/build-tinyasr-xcframework.sh`; it writes
  `apple/InlineSpeech/Frameworks/CTinyASR.xcframework`, which is committed.
- Model files are not vendored: the app downloads `models/<pack>.tzf.gz` and `silero_vad.onnx.gz` from the same
  upstream commit (`TinyASRDownload.commit`). Bump both together.

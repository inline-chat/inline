# tinylid (vendored)

- Upstream: https://github.com/dkaraush/tinylid at `3aa39d3ffd3fd25c15be35de1fbc8c2646fef238`, unmodified.
- License: GPL-3.0 (see `LICENSE`), compatible with Inline's AGPL-3.0.
- Spoken language identification. `apple/InlineSpeech` runs it before tinyasr to pick which of the user's
  languages a dictation is in, then decodes with that language's pack only.
- Linked into the same static library as tinyasr (one copy of Rust std) by
  `scripts/apple/build-tinyasr-xcframework.sh`.
- The model (`tinylid.bin`) is downloaded from tinyasr's pinned commit (`models/tinylid.bin.gz`), the same file as
  `tinylid.bin.gz` here upstream.

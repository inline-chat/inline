# tinylid

**Tiny** **L**anguage **Id**entification from audio speech for 58 languages, as a 4.4 MB quantized model (3.9 MB gzipped) that runs on device.

- Whisper-tiny encoder (4 layers) with 4-bit weights, fine-tuned further for 58 languages.
- Zero dependencies. `no_std` + `alloc` without the default `std` feature.
- SIMD: explicit NEON on ARM64, auto-vectorized SSE on x86-64 and SIMD128 on WebAssembly.
- Single-threaded, with no I/O. A loaded model is immutable, so the host can share it and owns all concurrency.
  The opt-in `threads` feature splits large matrix multiplies across cores on desktops.

### Accuracy

Mean accuracy (%) over languages, for windows starting where speech begins (0.5 s / 1 s / 2 s / 5 s / whole clip).

| Test set | 0.5 s | 1 s | 2 s | 5 s | Whole clip |
|---|---|---|---|---|---|
| FLEURS, new languages | 29.2 | 52.1 | 72.1 | 86.7 | 90.7 |
| FLEURS, earlier 16 | 54.4 | 76.4 | 90.9 | 97.2 | 99.4 |
| VoxLingua107 dev, new | 25.4 | 45.5 | 67.9 | 82.6 | 84.3 |
| VoxLingua107 dev, earlier 16 | 46.3 | 73.9 | 87.2 | 94.9 | 96.8 |
| Common Voice, new (et lv nl sl sv) | 20.4 | 43.2 | 64.7 | 70.2 | 70.7 |
| Common Voice, earlier 16 | 55.8 | 75.4 | 89.4 | 92.9 | 93.0 |
| EdAcc (accented English) | 46.8 | 63.4 | 76.1 | 86.3 | 88.2 |

### Building (Native)

```bash
cargo rustc --release --no-default-features --features c-api --lib --crate-type staticlib
# library will be built at target/release/libtinylid.a
# include headers are at include/tinylid.h
# shared library instead: --crate-type cdylib
```

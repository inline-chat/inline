# Apple host benchmarks

Measures what a Swift host pays for the realtime stack written in Swift or in
Rust. Results and the evaluation: `../../results/apple-evaluation.html`.

- `../corebench`: the real `inline-protocol` record layer, `inline-session`
  (with its fake server) and prost decode, behind UniFFI and behind a thin C
  ABI with zero-copy buffers. `cargo run --release --bin native` gives the
  Rust-only numbers; `native <dir>` writes the update payloads used below.
- `record_and_ffi.swift`: the production Swift record layer
  (`apple/InlineKit/Sources/InlineProtocol/SecureTransport.swift`, compiled
  with BigInt in one module after dropping `import BigInt`) against the Rust
  code through UniFFI and through the C ABI. Build with the UniFFI bindings
  generated from `libcorebench.dylib`.
- `protobuf_decode.swift`: SwiftProtobuf decode of the production
  `core.pb.swift` against prost through the C ABI. SwiftProtobuf must be its own
  module (`-package-name SwiftProtobuf`) because our proto has a `Message`.
- `uniffi_costs.rs` + `uniffi_costs.swift`: UniFFI call, byte and callback
  costs on a trivial object.
- `../hops.swift`: host shapes (pure core, one-task loop, actor chain).

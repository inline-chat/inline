# inline-session

Sans-IO Inline Protocol V3 client session for Rust.

`Session` is the record layer and request lifecycle of an Inline Protocol
connection as a plain state machine: the obfuscated carrier, the key handshake
or an established key, encrypted records, message IDs and sequence numbers, the
server clock, acknowledgements, pings, bad-message and bad-salt recovery, and
every request still waiting for its result.

It never opens a socket, reads a clock, spawns a task, or draws randomness from
anywhere but the `Rng` it was given. A host runtime owns the WebSocket, feeds the
session `Input`s, and drains `poll_output()` until it returns `Output::Timeout`
after every input and command. `inline-sdk` is the tokio runtime used by the CLI.

Every request that is not cancelled ends with exactly one event: `Result`, `MalformedResult`, or
`Released` when the session closes first. `Released { transmitted: true }` means
the server may have executed it.

Layering:

- `inline-protocol`: message types, crypto, handshake, framing (pure).
- `inline-session`: this crate (pure).
- `inline-sdk`: WebSocket runtime, HTTP API, uploads.

The `testing` feature adds `testing::FakeServer`, an in-process server peer,
and `testing::Pair`, a deterministic driver with virtual time, so protocol
scenarios run as ordinary tests without sockets or timers.

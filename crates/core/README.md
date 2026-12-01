# inline-core

Sans-IO Inline client core for Rust.

`sync::Sync` is update sync as one synchronous owner: discovery and its
checkpoint, per-bucket catch-up in pages, live updates with a brief gap grace,
TOO_LONG and snapshot-required repairs, retries with jittered backoff, and
shared fetch capacity. It never sends a request or writes a row: it emits
`Request`s and `StoreOp`s, and the host answers with `Input::Response` and
`Input::Stored`. A bucket's cursor moves only when the store reports a commit,
and every write names the cursor it expects so the store can refuse a stale
writer inside its transaction.

Layering:

- `inline-protocol`: message types, crypto, framing (pure).
- `inline-session`: the encrypted session and request lifecycle (pure).
- `inline-core`: this crate (pure).
- `inline-client`: the runtime that owns the socket, the database, and the
  threads.

The `testing` feature adds `testing::BucketServer`, `testing::MemoryStore`, and
`testing::Harness` (virtual time), so sync scenarios and seeded fault campaigns
run as ordinary tests, compared against a fold of the server's journal.

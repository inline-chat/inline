# Realtime conformance scripts

Each file is one run of the client core (`crates/core`, `Core`): what was done to
it, step by step, and exactly what it asked for in return. An implementation in
any language conforms when replaying every script gives the same outputs.
`crates/core` and `apple/InlineKit/Sources/RealtimeCore` both do, in their tests.
`crates/core-abi` runs the Rust one from other languages, with these same steps.

- Files named for a behavior come from `crates/core/tests/client.rs`. After a
  deliberate change: `UPDATE_TRACES=1 cargo test -p inline-core --test client`.
- `random-*` files come from `crates/core/tests/random.rs`: random inputs, sensible
  and not, for what the others do not reach. That test can record thousands more.
- `lab-*` files come from the network lab: short runs full of faults. After a
  deliberate change: `scripts/realtime-conformance.sh`.

## Format

```json
{ "name": "…",
  "config": {"bootstrap": "Snapshot", "pageLimit": 50},
  "seed": 7, "start": 0,
  "restored": {"lastSyncDate": 0, "cursors": [["chat:5", 12, 1800000000]], "directChats": [[77, 7]]},
  "steps": [ {"at": 0, "do": ["SignedIn", true], "out": [["Open", 1], …]}, … ] }
```

- Times are milliseconds on a clock that starts anywhere; dates are Unix seconds.
- `config` holds only what differs from the defaults. `"syncs": false` is a client
  that only makes calls.
- `seed` seeds SplitMix64. The core splits it for its parts: link first, then sync.
- `do` is an input or a call by name with its arguments in order; `id` is the
  number it returned.
- `out` lists the outputs taken after the step, in order. Take exactly that many
  before the next step: some runs act on an output before taking the rest. The
  last one, `Timeout`, carries the next deadline.
- Protobuf messages are base64 of their encoding.
- Buckets are `user`, `space:<id>`, `chat:<id>`, and `dm:<user id>`.

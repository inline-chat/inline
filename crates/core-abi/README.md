# inline-core-abi

The client core of `crates/core` behind a handful of C functions, so any language
can run the same sync and connection logic. **Experimental**: no app uses it. The
Apple apps run their own Swift core, and the Rust client uses `inline-core`
directly. All of them pass the same scripts in `conformance/realtime`.

It is only logic. The host keeps the socket, the clock, the database and the UI:

1. `inline_core_open` with what the account's store holds.
2. `inline_core_step` with each thing that happens: `{"at": 1200, "do": ["Heard", 1]}`.
3. Read `inline_core_output` and do what it says, in order:
   `{"out": [["Send", 4, "CAESAA=="], ["Timeout", 13200]]}`. The last one is the next
   deadline: step `["Timeout"]` then, unless something else happens first.

The steps and outputs are described in `conformance/realtime/README.md`. Protocol
messages are protobuf bytes in base64, so a host uses the protocol package it has.

The host also does this, which the core cannot see:

- An answer to a change carries the updates it caused, and the server does not push
  those to the session that made it. Give them back as `Updates`.
- A new store starts from a snapshot: open with `"config": {"bootstrap": "Snapshot"}`
  and do what `Repair` says.
- When a connection ends, say `Closed` first, then `Released` for each call it had.

How to call it:

- One core is one account for one run. Close it at sign-out.
- Use a core from one thread at a time.
- A step that makes no sense answers `{"error": "…"}` and changed nothing.
- `"broken": true` beside the error means the core is gone, by a bug in it. Close it
  and open another from the store, as after a restart. In WebAssembly such a bug is a
  trap instead, which ends every core of that instance: load the module again
  (`hosts/web/core.ts` turns it into the same error).
- Times and numbers are whole. Leave a value out, or give `null`, for "none".
- `"take": 0` in a step holds its outputs back for the next one, for several steps
  at once.

## Hosts

| Host | How it runs the core |
| --- | --- |
| `hosts/web` | WebAssembly, in browsers and Bun: `core.ts`, and `account.ts` for a whole connection |
| `hosts/swift` | the static library and `include/inline_core.h` |

`./check.sh` builds the core for each platform, replays every script in both hosts,
and compares their speed. `hosts/web/live.sh` runs three web accounts against a local
server, through cut connections and restarts.

An Android or desktop host that wants the whole client, with its database and
network, uses `crates/ffi` instead. That runs the same core.

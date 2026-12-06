# Instructions for protocol schemas

- `proto/*.proto` is the source of truth; never hand-edit generated files.
- After a schema change, run `bun run generate:proto` from the root (TypeScript in `packages/protocol` and `server/src/protocol`, Swift in `apple/InlineKit/Sources/InlineProtocol`). Swift only: `cd scripts && bun run proto:generate-swift`.
- When `core.proto` changes, run `bun run proto:sync-rust` from the root: Rust builds from the copy in `crates/protocol/proto/core.proto`. `bun run public:sync` is only an alias for this.
- Then `cargo check` the Rust workspace (new fields break struct literals in `crates/`) and review the other generated outputs and consumers.
- Don't publish packages to test a local contract change.

# Instructions for packages

- Keep package names and versions independent. Import across package roots through package exports, never relative paths.
- Exports resolve to `dist/`, so build upstream packages before checking dependents. Root `bun run typecheck:integrations`, `lint:integrations` and `test:integrations` do this in order.
- Per package, run its own `typecheck`, `lint`, `test`, `build` (check its `package.json`).
- Published packages pin exact registry versions of sibling packages (e.g. `realtime-sdk` → `@inline-chat/protocol`); release the upstream package first, then bump the pin.
- Schema changes: follow `proto/AGENTS.md`.
- npm releases (only when authorized): `bun run release:npm <package> --version <v> [--dry-run]` from the root. Never publish just to test local changes.

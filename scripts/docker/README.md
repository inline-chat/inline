# Container builds

Build from the repository root with `landing/Dockerfile`, `server/Dockerfile` or
`packages/mcp/Dockerfile`. All use the Bun version pinned in the root `package.json`.

- `server/Dockerfile` targets: `runtime` (Fly) and `coolify` (adds a wget health-probe
  shim). Both keep migrations explicit and refuse to start against a database behind
  their packaged migration journal.
- The landing build stage also has Node 26.12.1 (matching CI) because StyleX media-query
  compilation fails when Vite runs under Bun. Bun installs dependencies and serves the
  release image.

## Helpers

- `prune-workspace.ts`: keeps every workspace manifest, `bunfig.toml` and the committed
  `bun.lock`, so dependency stages do a frozen, filtered install with only the selected
  workspace and its local dependencies. Never resolves dependencies or overwrites an
  existing output directory.
- `smoke-artifact.ts`: each Dockerfile runs it against the final production dependency
  layout, without credentials or external services:
  - landing: starts the SSR server and checks `/` and `/docs`;
  - mcp: starts the service and checks `/health` and OAuth discovery;
  - server: loads the bundled migration/verification commands and exercises Sharp and
    MessagePack (full startup is covered by the database-backed server CI).
- `server-context.ts`: exports the exact committed inputs for server release builds.

`bun test scripts/docker` runs the manifest/lockfile contract tests (no install, no build).

## Server releases

Server Tests builds the AMD64 runtime and ARM64 Coolify images and runs the packaged
migrator and verifier against disposable PostgreSQL. It publishes to GHCR only when the
`Deploy Server` workflow asks. See [the container guide](../../server/docs/fly-container.md)
for build commands and [the Fly deployment guide](../../server/docs/fly-deployment.md)
for digest-only updates and rollback.

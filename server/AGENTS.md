# Instructions for server

## Layout

- Entry `src/index.ts`; production HTTP/WebSocket host `src/core/http/productionHost.ts`; business operations `src/functions/`; schema and models `src/db/`.
- Realtime V2 and V3 coexist. Trace the contract and routing through `src/realtime/` and `src/core/http/realtimeV3Host.ts` before adding a client-facing API.
- Effect is a v4 beta: check APIs against the installed `server/node_modules/effect` and `src/core/effect/` first. For broader patterns use the ignored `.references/effect/` checkout at the repo root (clone if absent), adapted to the installed version and Inline's error, dependency and lifecycle conventions.

## Data and lifecycle

- Schema in `src/db/schema/`, forward migrations in `drizzle/`. Generate with `bun run db:generate <name>` from `server/` and review the SQL. Startup checks the migration ledger; `db:migrate` is a separate database mutation.
- PostgreSQL is authoritative; Redis Pub/Sub only carries wake-up hints. Keep durable catch-up and repair paths when changing delivery.
- Follow `src/modules/encryption/` patterns and privacy-safe `Log`/Sentry handling. Add shutdown cleanup for new long-lived resources. Write paths must handle downtime, retries and sync correctness.
- Production access only when authorized; read-only by default, mutations need explicit authorization.

## Checks

- Tests: see [TESTING.md](TESTING.md). Use `bun run test:bun <path>`, not raw `bun test`. Then `bun run typecheck` and `bun run lint` at a checkpoint. `bun run dev` only when runtime validation is needed.
- Route or OpenAPI changes: update manifests with `bun run contracts:routes:update` / `contracts:openapi:update`; CI checks them.
- Test real behavior; avoid module mocks and tests that just restate the implementation.
- No `any` or suppressed errors; use Effect Schema and idiomatic typed patterns. Escape hatches only in experiments or hotfixes slated for refactor.

# Server testing

## Run

Bun 1.4.4 (CI). Run `bun install --frozen-lockfile` at the root, then from `server/`:

| Command | Runs |
| --- | --- |
| `bun run test:unit` | Bun tests that don't import the DB lifecycle; no database |
| `bun run test:postgres` | Every DB-backed test, including colocated ones outside `__tests__` |
| `bun run test:bun [paths]` | Bun tests, filtered by path substring; a filter matching nothing fails |
| `bun run test:effect` | Effect tests on Node/Vitest, then `*.effect.bun.test.ts` on Bun (may need PostgreSQL) |
| `bun run test:preview` | URL preview workspace (`packages/url-preview`) |
| `bun run test:realtime` | `src/realtime` plus realtime and handler tests |
| `bun run test:repair` | Recovery/repair and discovery query budgets; see [docs/recovery-discovery.md](docs/recovery-discovery.md) |
| `bun run test:backend` | Hot-path behavior, query budgets, replay, transaction and concurrency contracts |
| `bun run test:shutdown` | Graceful shutdown lifecycle |
| `bun run bench:backend` | Backend benchmarks; see [BENCHMARKING.md](BENCHMARKING.md) |
| `bun run test` | `test:check`, all Bun tests, Effect and preview |
| `bun run test:list` | Inventory: lane and DB requirement per file |
| `bun run test:check` | Runner ownership and focused-test (`.only`) checks |

Never run raw `bun test` over the server: Effect tests use another runner and legacy module mocks need isolation. A single file directly is fine for debugging; use the runner for acceptance.

```sh
TEST_DATABASE_URL=postgres://localhost:5432/postgres bun run test:postgres
bun run test:bun --jobs 1 src/__tests__/flows                                 # serial debugging
bun run test:bun src/__tests__/flows -- --randomize --seed=42 --rerun-each=5  # order sensitivity
bun run test:postgres --no-template --jobs 1 database.lifecycle                # full migration path
bun run test:bun src/utils -- --coverage
bun run test:bun --report-dir /tmp/inline-test-reports                         # JUnit + timings
```

## Database and environment

- DB tests need `TEST_DATABASE_URL` (falls back to a shell `DATABASE_URL`; `.env` is not loaded) pointing at `localhost`/`127.0.0.1` PostgreSQL (CI: 15), no query string, role with `CREATEDB`.
- The named database is only a connection source; it is never reset or migrated. The runner migrates a disposable template once and clones a database per test file, dropping only its own.
- Runners pass only basic runtime variables: shell credentials and rollout flags don't carry over. Tests get dummy credentials, UTC and no telemetry. Set the feature under test inside the test and restore it. The unit lane gets an unreachable DB URL.
- A preload fails any test that `fetch`es a non-loopback host, even if the error is caught; local fetch can't follow redirects. It doesn't cover raw sockets, node HTTP or SDK transports: fake those explicitly. Live provider checks are separate, authorized smoke tests.
- Redis tests run only with `INLINE_TEST_REDIS_URL` (local, unauthenticated, explicit port) or a `redis-server` binary; connection-policy tests need `initdb`, `pg_ctl` and `pgbouncer`. Otherwise they skip.

## Isolation

- Files run in isolated Bun workers (default `min(2, cores)`, `--jobs 1..8`), recycled every `6 × jobs` files. No retries; a failing batch fails the run.
- Tests within a file run serially and share DB, caches, mocks and globals. Never add `test.concurrent` to suites with shared fixtures or `cleanDatabase`; test app concurrency with coordinated promises inside one test.
- `setupTestLifecycle()` (from `src/__tests__/setup.ts`, alongside `testUtils`) handles setup, per-test cleanup and teardown; use one per file. There is no rollback transaction: code commits for real.
- Restore spies, env and globals, stop servers, settle launched work and release deferred promises in `finally`. Use `Promise.allSettled` for concurrent failures. Drain fire-and-forget jobs with `src/__tests__/background.ts` in `afterEach`.

## Discovery

- Every `.test.ts`/`.spec.ts`/`.test.tsx`/`.spec.tsx` under `src/`, `scripts/` and the URL preview workspace imports exactly one runner: `bun:test` or `vitest`/`@effect/vitest`. Bun-runtime Effect tests are `*.effect.bun.test.ts`; preview tests use `bun:test`. `fixtures/` directories are skipped.
- A file is DB-backed if it statically imports (directly or via local reexports) the lifecycle; don't use computed dynamic imports for it.

## Writing tests

- Assert observable contracts: results, persisted state, permission boundaries, failure/recovery outcomes. For authorization failures, also assert no persisted or emitted side effects.
- Mock only external side effects at their boundary; pair important paths with a real-database test. Don't assert nondeterministic order unless it is the contract.
- Regressions: show the test fails before the fix. Use barriers, virtual clocks (`@effect/vitest` `TestClock`) and injected faults; no sleeps, swallowed errors, focused tests or retries. A skipped test needs a reason and a tracked follow-up.
- Examples: `src/__tests__/flows/messageIntegrity.test.ts`, `src/__tests__/database.lifecycle.test.ts`, `src/__tests__/modules/providerAuthRedemption.test.ts`, `src/__tests__/functions/messages.acknowledgeMessages.test.ts`, `src/core/http/realtimeV3Host.test.ts`.

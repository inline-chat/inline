# Database observability

Compare the same UTC window in PlanetScale node metrics, PlanetScale Insights and server logs before changing pool limits or instance size. A query's share of query CPU is not its share of node CPU.

## App diagnostics (`db.diagnostics` logger)

Code: `src/db/databaseDiagnostics.ts`, started from `validateDatabaseStartup` in `src/db/index.ts`. INFO records go to stdout and Sentry Logs; they never contain SQL, bindings, IDs, cursors, URLs or error text.

- `Database connection configuration`: once at startup; connection mode, pool limits, timeouts.
- `Database operation window`: every 60 s per active operation. Fields: `windowMs`, `completed`, `failed`, `totalMs`, `maxMs`, `atLeast100Ms`, `atLeast500Ms`, `workItems`, `inFlight`, `peakInFlight`.
- `Chat catalog window`: chat catalog diagnostics (`src/modules/message/catalogDiagnostics.ts`).

Operations:

- `access.<source>`: the canonical chat-access query per caller (`accessQuerySources`); `workItems` = chats requested.
- `replay.{user,space,chat}.{total,resolve,fetch,inflate,sidecars}`: completed getUpdates phases; `workItems` on `total` = journal records fetched.
- `replay.{scope}.{clientType}.{first,advance,repeat,rewind}`: cursor movement vs the previous request for the same connection (`src/db/replayProgress.ts`, 4,096-entry LRU, 10 min idle). Repeat/rewind is a lead, not proof of a client bug.
- `replay.user.throttled`: requests rejected with RATE_LIMIT by `src/modules/updates/replayLoopGuard.ts` (keyed by user+session; repeated rewinds of 1,000+ seqs and more than 2 repeats of the same non-empty page back off; progress past the high-water mark clears it).
- `transaction.admission`: time until the transaction callback runs (pool wait plus BEGIN/config round trips, not pure pool wait).
- `transaction.total`: whole transaction through commit/rollback.

Durations overlap; never sum replay, access and transaction totals. `inFlight` counts operations, not connections.

## Query tags

- Chat-access SQL ends with `/*application='inline-server',operation='chat_access',source='<source>'*/` (`accessQueryComment`). Tags must be trailing; Insights reads only the suffix.
- Request-scoped tags: `withQueryTags` / `tagQuery` in `src/db/queryTags.ts`. Prepared statements are not tagged.
- Live delivery queries carry `operation=live_delivery` (`src/modules/internalMessaging/liveAuthorization.ts`).
- Insights filters: `tag:operation:chat_access`, `tag:source:sync.replay`.

## Prepared statements

Code: `src/db/preparedQueries.ts`, `src/db/connectionPolicy.ts`. Policy details and benchmarks: [BENCHMARKING.md](../BENCHMARKING.md#prepared-query-policy).

- Drizzle calls `client.unsafe()`, which defaults to `prepare: false`; the wrapper decides what gets prepared.
- Unnamed statements take one round trip once a connection has seen their text. Stock postgres.js sends Parse/Describe and waits for the parameter types before Bind, two round trips that also block pipelining. `server/patches/postgres@3.4.7.patch` keeps the server-described types per connection (LRU, 1 MiB of SQL text, texts over 32 KiB skipped) and sends Parse/Describe/Bind/Execute/Sync together on repeats. Nothing is retained on the server; each execution is still parsed, custom planned, and its rows described. A remembered type that no longer parses (column type changed) is forgotten and the statement is described again; any error on a remembered statement forgets it. Re-create the patch when upgrading postgres.js (`bun patch postgres`); `src/db/describedTypes.postgres.test.ts` fails if it is missing.
- Default mode (`access`) prepares chat-access queries (max 301 params) and statements registered with `preparedShape(key, query)` (max 48 keys). Only register queries whose plan is right for every binding: key lookups and ordered index ranges. Registered keys (Dec 2026, picked from Insights' top statements by count): session by token, chat by id (with and without limit), chat row lock, private chat by users, active user ids, owner locks, current member, participant grant, single-chat acknowledgements, single-parent reply-thread and placed-subthread lookups, newer history, and padded attachment / agent-session lists (14 lengths each). That is about 41 of the 48 keys at most; keep list-shaped reads to one hot length unless padding is worth 14 shapes.
- `padIdList` pads ID lists to 14 bucket lengths to bound shapes. Cap: 200 prepared shapes per connection.
- Explicit `prepare: false` is respected. Plans are cached, never rows or permissions.
- Requires PgBouncer transaction mode with protocol-level prepared statement support (`max_prepared_statements`); keep that when changing providers or pool config.
- `INLINE_DATABASE_PREPARED_QUERIES=all-custom` broadens preparation but requires `plan_cache_mode = force_custom_plan` as the query role default. Startup rejects it if unqualified; if a health probe's sampled backend loses it, preparation falls back to `access` and the probe fails. Recycle PgBouncer backends after setting the role default. The code never sets the role default.

## Gotchas

- Use bounded `EXPLAIN (FORMAT JSON, SUMMARY TRUE)` to inspect planning cost without executing.
- Check `pginsights.raw_queries` for actual raw-query collection; it exposes literal values and is not needed for tag-based analysis.
- Restricted `pg_stat_activity` fields mean unknown, not idle.

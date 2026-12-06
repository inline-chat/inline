# Realtime across API processes

Each API delivers recipient-specific `Update[]` to its local sockets immediately. With distributed realtime enabled, it also publishes them over Redis as an encrypted server-only Protobuf (`RealtimeDelivery` in `proto/server.proto`); remote APIs recheck current access and deliver locally without republishing. Clients are unaffected.

Code: `src/modules/internalMessaging/` (`config.ts`, `liveDelivery.ts`, `recentRepair.ts`, `service.ts`), `src/db/models/recentRealtimeBuckets.ts`.

## Configuration

| Deployment | Configuration |
| --- | --- |
| Single API | No `REDIS_URL`/`VALKEY_URL`, `INLINE_REALTIME_DISTRIBUTED` unset |
| Single API with Redis vars present | `INLINE_REALTIME_DISTRIBUTED=0` (also disables the internal Redis transport) |
| Multiple APIs | Same `REDIS_URL` (or `VALKEY_URL`) and encryption key everywhere |
| Multiple APIs, no/failed broker | `INLINE_REALTIME_DISTRIBUTED=1`, URL optional: local delivery + PostgreSQL discovery + client catch-up |

- `INLINE_REALTIME_DISTRIBUTED` is `0` or `1`; unset means enabled iff a Redis URL is set. Legacy `REALTIME_DISTRIBUTED` must agree if both are set.
- Every writer (including background jobs) must use the same mode. Nothing auto-detects server count; change config when scaling to one process.

## Recent-bucket discovery

Table `recent_realtime_buckets (bucket, entity_id, seq, expires_at)`, PK `(bucket, entity_id)`, migration `0152_recent-realtime-buckets.sql`:

- Written in the same transaction as a journal insert, only in distributed mode. A higher seq renews the 5-minute TTL; no content, one frontier per bucket.
- Each API scans it in pages of ≤256 rows: about every 1 s while sockets exist, 100 ms ticks when behind. A 1 s grace lets Redis delivery win. At most 16 repairs per tick, 4 concurrent; repaired recipients go through current-access checks.
- The scan cursor wraps (not a commit-order watermark) so late commits are found on a later cycle.
- Cleanup deletes ≤256 expired rows per query with `FOR UPDATE SKIP LOCKED`, every 5 s (faster when backlogged).
- The older broad repair remains the fallback for anything lost beyond the TTL.

## Bounds and ordering

- Publisher queue: ≤512 envelopes, 4 MiB total, 256 KiB of updates and 256 recipients per envelope. Payloads expire after 5 s (reaction-only: 2 s). Local delivery never waits for Redis and there is no offline backlog.
- 16 ordered lanes: chat/user updates partition by recipient `% 16`, space updates by space `% 16`. Order is kept per sender within a lane; there is no global ordering or exactly-once.
- Receiver: existing worker limits plus an 8 MiB queued-byte bound on the normal lane; private/revocation lanes keep reserved capacity.
- Oversize, expired, failed or saturated publications fall back to durable recovery. Reactions stay best-effort and unsequenced.
- Diagnostics log rate-limited warnings when pending age or scan cycle exceeds 5 s.

## Deploying

Apply migration 0152 before enabling. Use identical mode, broker and encryption settings on every API. Legacy durable references are still published for rolling compatibility.

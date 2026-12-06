# Connected-user recovery discovery

A committed write can lose its live notification (Redis Pub/Sub, local queues and WebSocket sends are not acknowledgements). Periodic discovery finds connected users with missed changes and sends them a hint. Disabling it requires another authoritative recovery mechanism. In distributed mode the recent-bucket index ([multi-server-realtime.md](multi-server-realtime.md)) handles recent misses first; this is the broader safety net.

## Code

- `src/modules/internalMessaging/repair.ts`: `ConnectedUserRepair` owns scheduling, connection-epoch fences, checkpoints, user hints, legacy replay, retries and shutdown.
- `src/modules/internalMessaging/repairDiscovery.ts`: the `RepairDiscovery` strategy interface (watermark capture, batch preparation, per-account discovery).
- `src/modules/internalMessaging/repairDiscovery.postgres.ts`: default strategy. No durable state; public `getUpdatesState` unchanged.

## Strategy invariants

- Capture a committed-write fence before preparing snapshots; never advance a checkpoint from incomplete or failed discovery.
- A missing snapshot means "discover authoritatively", not "unchanged".
- Negative evidence (`resourcesUnchangedSince`) is valid only for requests in `[resourcesUnchangedSince, watermark]`; delayed evidence must not regress a newer checkpoint.
- Candidates are not authorization: recheck access before hinting, and honor `shouldEmitHints` once the connection is gone.
- Always return the authoritative user sequence, even with no resource changes.
- On shutdown, join in-flight work; on failure, retry without advancing the checkpoint.

## Postgres strategy

- Checks up to 512 accounts per SQL batch (`REPAIR_FRONTIER_BATCH_SIZE`): reconciles user sequences against retained history and finds accounts with possibly changed resources.
- Candidate set is a superset of the catalog (both DM endpoints, chats in member spaces, dialog-backed threads, private Home roots with participants, member spaces). Extra candidates cost work but never grant access.
- Unchanged accounts skip full discovery; changed ones go through the normal `getUpdatesState` path with access checks.
- Idle sweep cost: `4 + 2 * ceil(users / 512)` commands. Busy shared rooms still scale with membership.
- Timestamp-without-time-zone columns are compared inclusively with explicit UTC conversion.
- Logs aggregate preparation counts/duration and warn at ≥500 ms (no user IDs).

## Older clients

Hint-aware clients fetch their user bucket after `userHasNewUpdates`. Older clients also get the latest access-filtered record; if it is missing or filtered, the server closes the connection with reason `durable_repair` (`src/ws/connections.ts`) so the client's on-open catch-up runs. Newer clients can also hit this fallback.

Each frontier closed this way is guarded for 30 s, up to 4,096 guards per process; eviction after the cooldown or a restart can allow another reconnect. Watch fallback-close rates.

## Tests

From `server/`:

```sh
TEST_DATABASE_URL=postgres://localhost:5432/postgres bun run test:repair --jobs 1
```

Includes command-count budgets (`src/__tests__/performance/repairDiscoveryCost.test.ts`) that fail on regression; review budget changes rather than regenerating them.

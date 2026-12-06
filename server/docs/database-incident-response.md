# Database incident response

For API latency, realtime recovery failures, database errors or failing readiness that point at the database. Start read-only; keep credentials, query parameters and message content out of notes.

## First look

```sh
curl --fail --silent --show-error --max-time 3 https://api.inline.chat/readyz
fly status --app inline-api
pscale branch show inline-prod main --org inline-chat --format json
pscale backup list inline-prod main --org inline-chat --format json
pscale backup policy list inline-prod --org inline-chat --format json
```

- `/readyz` checks database access (pooled and health clients, bounded deadline), migration head, clock and lifecycle (`src/controllers/health.effect.ts`, `src/db/index.ts`). Passing it does not prove normal RPC latency or reconnect/replay.
- In PlanetScale, compare the incident window with a healthy one: CPU, memory/OOM, connections, PgBouncer waiting clients, locks, WAL archiving, Query Insights. A query that correlates with pressure may be a victim, not the cause.
- Capture app request/replay latency next to database metrics to separate pool waiting from SQL time. See [database-observability.md](database-observability.md) for the app-side diagnostics.

Do not start by restarting the database, killing sessions, removing fences, restoring a backup or adding another writer.

## Pick a path

| Evidence | Response |
| --- | --- |
| Pressure (CPU, memory, locks, pool waits) with DB reachable | Find the expensive caller; reduce that work or make a measured capacity change. |
| Connectivity fails | Check provider status and both connection paths. Moving API hosts does not help. |
| A release regressed | Roll back per [fly-deployment.md](fly-deployment.md#migration-safety-and-rollback). |
| Database lost or logically damaged | Restore in isolation (below). |

Before raising pool sizes or adding API instances, budget the whole fleet: APIs, blue-green overlap, standby, health connections and ops connections. PgBouncer client limits differ from backend limits. Verify running settings after a change.

## Restore

Rollback (image) and restore (data) are different operations. Restore into an isolated target, verify SQL integrity, migration state, sample decryption (needs the matching `ENCRYPTION_KEY`, see [content-encryption.md](content-encryption.md)) and attachments. Keep the original database.

Before promoting restored data:

1. Stop and fence every old API, socket, worker and ops writer. DNS changes do not fence workers or open sockets.
2. Accept the lost tail; check restored grants, ownership and credentials do not re-expose data.
3. Prevent reuse of already-issued IDs; clients with newer local state must rebuild without losing pending messages.
4. Keep workers stopped until lost external effects are reconciled (restored claims can repeat delivered effects).
5. Update pooled and direct URLs together, admit one API, then workers and users.

After new writes land on the restored database, failing back requires resync, not just swapping the URL back.

## Done when

Authenticated requests, fresh realtime connections and bounded replay work for affected clients, and worker backlogs drain. Keep watching latency, pool waits, errors and memory afterwards.

Alerts for database down/up and endpoint failure must be delivered outside Inline (an in-process monitor cannot see its own death).

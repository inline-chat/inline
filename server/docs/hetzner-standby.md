# Hetzner standby and Cloudflare proxy bypass

`api.inline.chat` uses Cloudflare DNS and ordered failover: **Fly → Nuremberg → Finland**. Fly serves normally; Nuremberg (Hetzner, Coolify) is the fallback released with every deploy; Finland is a prepared third origin on a shared host and is not part of the release workflow. Check live Cloudflare inventory before assuming which pools exist.

```text
api.inline.chat — Cloudflare DNS (+ optional proxy / load balancer)
  priority 1: Fly app inline-api
  priority 2: Nuremberg → TLS proxy → private API container
  priority 3: Finland → shared Traefik → private API container
  all origins → same PostgreSQL, R2 and key rings
```

Files:

- [deploy/ha-node-profile.json](../deploy/ha-node-profile.json): per-node container limits, health probe, env and stop grace.
- [ha/cloudflare-three-origin.example.json](../ha/cloudflare-three-origin.example.json): local proposal with sentinels for the 3-pool load balancer. Not an apply script.
- `.github/workflows/server-deploy.yml`: release; `origins` = `both` (default), `fly` or `nuremberg`; `publish_only` publishes images without deploying.

## Node configuration

From `ha-node-profile.json`:

```text
INLINE_PROCESS_ROLE=all
INLINE_REALTIME_DISTRIBUTED=1
INLINE_DATABASE_QUERY_POOL_MAX=3
INLINE_INGRESS_MODE=cloudflare-optional
INLINE_INGRESS_HOST=api.inline.chat
INLINE_TRUSTED_CLIENT_IP_HEADER=cf-connecting-ip
INLINE_INGRESS_DIRECT_IP_SOURCE=x-real-ip
SHUTDOWN_TIMEOUT_MS=40000
```

- ARM64 image (`standby_image`) on Hetzner, amd64 (`runtime_image`) on Fly, same commit. Deploy by digest; never build on the host. Automatic Git deploy stays off.
- Limits: Nuremberg 2 CPU / 1.5 GiB, Finland 2 CPU / 2 GiB, room for two containers during replacement. Logs: 10 MiB × 3 (Nuremberg), 2 MiB × 2 (Finland).
- Health `/readyz`; stop grace 45 s (longer than the 40 s drain). No published host ports; private network only.
- `INLINE_PROCESS_ROLE` must be `api` or `all` in production (`src/core/http/processRole.ts`). `all` runs background workers immediately, concurrently with Fly's; they rely on PostgreSQL claims/leases, not routing. `api` is for isolated qualification only.
- Database: each process uses up to 3 query + 1 health connection (`INLINE_DATABASE_QUERY_POOL_MAX`, 1..10, default 10). Count every origin plus replacement overlap against provider limits.
- Finland shares its host and Traefik with unrelated apps: touch only the Inline resource and its uniquely named routers/middleware; never restart the shared proxy or change daemon settings.

## Realtime modes

`src/modules/internalMessaging/config.ts` (`INLINE_REALTIME_DISTRIBUTED`, `REDIS_URL`/`VALKEY_URL`):

| Mode | Config | Behavior |
| --- | --- | --- |
| Standalone | no Redis URL, flag unset or `0` | local delivery only |
| Distributed + broker | `1` + same private Redis URL | local delivery + encrypted remote fanout |
| Distributed, no broker | `1`, no Redis URL | local delivery + PostgreSQL discovery and client catch-up |

All writers must agree on the mode. Fly's private Redis is not reachable from Hetzner; Hetzner runs without a broker. Never expose Redis publicly. Broker failure degrades but does not make an API unready. See [multi-server-realtime.md](multi-server-realtime.md).

## Ingress

`src/core/http/ingress.ts`:

- `INLINE_INGRESS_MODE`: `cloudflare` (requires `INLINE_ORIGIN_SECRET`) or `cloudflare-optional` (direct traffic allowed). Both require `INLINE_TRUSTED_CLIENT_IP_HEADER=cf-connecting-ip`.
- `INLINE_INGRESS_DIRECT_IP_SOURCE`: `fly-client-ip` on Fly, `x-real-ip` behind the Hetzner proxy, `socket` otherwise (groups clients behind a proxy under one rate-limit identity).
- A valid Cloudflare proof wins; otherwise the configured proxy header, else the socket peer. Competing IP headers are stripped before HTTP and WebSocket handling. `/readyz` GET/HEAD skips canonical Host checks.
- The Hetzner proxy must overwrite `x-real-ip` from the peer (Traefik `forwardedHeaders.insecure=false`, no untrusted `trustedIPs` or PROXY protocol).
- Hetzner needs a public-trust certificate for `api.inline.chat` (Cloudflare Origin CA is not enough for direct clients) whose renewal works while DNS points elsewhere (e.g. DNS validation).
- Customer-to-origin TLS must be Full (strict); check Origin/Configuration/Page Rules for overrides, not just the zone default.

## Releasing

The default `server-deploy.yml` run qualifies both images, runs migrations once, pins the GHCR digest in Coolify and smoke-tests Nuremberg, then deploys Fly. See [fly-deployment.md](fly-deployment.md#manual-release-from-main). A `fly`-only run skips Nuremberg; bring it to the same SHA before the next release. Never pick a digest from a partly failed run.

Per host, one at a time: start the new container on a separate backend, qualify it, switch the proxy upstream, SIGTERM the old one and wait for exit.

## Stopping or restoring a node

- Stop: verify another healthy origin, withdraw the node from routing, then SIGTERM and wait (≤45 s). Disabling a Cloudflare pool does not stop workers or drain sockets.
- Restore: check image, config, keys and schema compatibility; start; prove `/readyz` and an authenticated request; then return it to its priority.
- A provider outage is never a reason to restore or promote the database.

## Cloudflare load balancer

Three pools `[fly, nuremberg, finland]`, `steering_policy=off`, `session_affinity=none`, `minimum_origins=1`, `fallback_pool=finland`. Origin addresses must point at origins, not the proxied hostname.

Monitor: HTTPS `/readyz`, canonical Host, expect 200, verified TLS, no redirects, 60 s interval, 5 s timeout, 1 retry. Do not require JSON `status: ok` (broker degradation returns 200).

Gotchas:

- Creating a load balancer named `api.inline.chat` overrides the existing A record immediately: it is a production cutover. Create has no `enabled` field; disabled pools are not a staging fence. Rehearse on a separate hostname.
- If every pool is unhealthy, Cloudflare still sends traffic to `fallback_pool`.
- Existing WebSockets stay on their node until reconnect; V3 clients may re-handshake on a new node.

## Bypassing the Cloudflare proxy

- No load balancer: capture the A/AAAA records, replace with the verified origin's addresses, `proxied=false`. Handle both address families. Restore the captured records afterwards.
- Load balancer present: it takes precedence over A/AAAA, so editing those does nothing. Either disable the LB and use DNS-only records, or PATCH the LB to a single verified pool:

```json
{
  "proxied": false,
  "ttl": 60,
  "steering_policy": "off",
  "default_pools": ["<verified-direct-origin-pool-id>"],
  "fallback_pool": "<verified-direct-origin-pool-id>"
}
```

Capture the live LB config first and check no steering rules reintroduce Fly. Cached proxied answers persist for their old TTL. Bypass needs the Cloudflare API/dashboard to work and removes WAF/DDoS protection.

## Shared failure domains

PostgreSQL, R2, credentials and the release are shared by all origins; failover does not help when they fail. Nuremberg and Finland share Hetzner.

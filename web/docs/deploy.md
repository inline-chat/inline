# Deploying the web app

The web app is a static build (`web/dist`) served at `https://app.inline.chat`. It talks to `api.inline.chat` (HTTP and WebSocket); the server's CORS list and provider sign-in return list include `https://app.inline.chat` and the alpha channel `https://alpha.inline.chat`.

## The alpha channel

`https://alpha.inline.chat` is the Coolify application `inline-web-alpha` (project Inline, production, server `localhost`): the Docker image below, built from the `claude/web-app` branch until the web app is on `main`, then from `main`. Coolify deploys it; its DNS record is a proxied Cloudflare A record to the Coolify host.

## What a host must send

Every response needs the headers in `tooling/hosting-headers.ts`: the content policy (the document also has it as a meta tag, but only the header covers the core worker and `frame-ancestors`), HSTS, `Referrer-Policy`, `X-Frame-Options`, `Permissions-Policy`. Hashed files under `/assets/` are immutable; `index.html` and `sw.js` are `no-cache`. Any path that is not a file gets `index.html` (the app owns `/c/<id>`, `/settings`, `/invite/<token>`), except a missing `/assets/*`, which is a 404.

## Two ways

1. **Docker** (Coolify, Fly, any container host): `docker build -f web/Dockerfile -t inline-web .` from the repository root. The image runs `bun tooling/serve.ts dist` on port 3000 and answers `/healthz`. Point `app.inline.chat` at it.
2. **Static host that reads `_headers`** (Cloudflare Pages, Workers static assets, Netlify): `bun run --cwd web build` and upload `web/dist`; the build writes `dist/_headers`. Configure the host's SPA fallback to `index.html`.

## Smoke test a production build locally

```bash
cd web
VITE_SERVER_URL=http://localhost:8000 INLINE_WEB_EXTRA_CONNECT='http://localhost:8000 ws://localhost:8000' bun run build
PORT=8001 INLINE_WEB_EXTRA_CONNECT='http://localhost:8000 ws://localhost:8000' bun tooling/serve.ts dist
```

Port 8001 is in the API's CORS list. `INLINE_WEB_EXTRA_CONNECT` must be empty for a real deploy.

## Before the first deploy

- The server change for Google and Apple sign-in on the web (`client_type=web` with a `return_to` from an allow-list: `https://app.inline.chat/`, and `http://localhost:8001/` outside production) must be deployed first; until then those buttons fail at the provider redirect.
- Error reporting is off (no third-party script on the app origin).
- The Docker image has not been built in CI.
- Voice messages need `Permissions-Policy: microphone=(self)` (in the headers) and a browser that records `audio/mp4` (Chrome 126+, Safari) or `audio/ogg` (Firefox).
- Message search covers the messages this browser has synced: the server's global search answers only bound-key (V3) sessions, and the web connects over V2.

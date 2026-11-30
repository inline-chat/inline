# The Inline web app (app.inline.chat): a static build served by a small Bun
# server that sends the hosting headers (tooling/serve.ts, tooling/hosting-headers.ts).
# Build from the repository root:
#   docker build -f web/Dockerfile -t inline-web .
# Any static host that reads `_headers` (Cloudflare Pages, Workers static assets)
# can serve `web/dist` instead.

FROM node:26.12.1-bookworm-slim AS build-node

FROM oven/bun:1.4.4 AS base
WORKDIR /usr/src/app

FROM base AS pruner
COPY package.json bun.lock bunfig.toml ./
COPY cli/package.json ./cli/package.json
COPY server ./server
COPY landing ./landing
COPY web ./web
COPY packages ./packages
COPY plugins ./plugins
COPY scripts ./scripts
RUN bun scripts/docker/prune-workspace.ts @inline/web out

FROM base AS dependencies
COPY --from=pruner /usr/src/app/out/json/ ./
RUN bun install --frozen-lockfile --filter @inline/web

FROM build-node AS build
WORKDIR /usr/src/app
# Node for Vite's plugins; Bun stays the package manager and test runner.
COPY --from=base /usr/local/bin/bun /usr/local/bin/bun
COPY --from=dependencies /usr/src/app/ ./
COPY --from=pruner /usr/src/app/out/full/ ./
RUN cd web && bun run build

FROM base AS release
WORKDIR /usr/src/app/web
COPY --from=build /usr/src/app/web/dist ./dist
COPY --from=pruner /usr/src/app/out/full/web/tooling/serve.ts /usr/src/app/out/full/web/tooling/hosting-headers.ts ./tooling/
USER bun
ENV NODE_ENV=production
ENV PORT=3000
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=5s --start-period=5s --retries=3 \
  CMD bun -e "fetch('http://127.0.0.1:3000/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"
CMD ["bun", "tooling/serve.ts", "dist"]

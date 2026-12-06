# Website and documentation

The inline.chat site and product docs. Uses the browser libraries in `landing/packages/`.

From the repository root (Bun version pinned in the root `package.json`):

```sh
bun install --frozen-lockfile
bun run dev:landing
```

Configure local services and credentials separately; never commit credentials.

Checks:

```sh
bun run --cwd landing build
bun run --cwd landing typecheck
bun run --cwd landing lint
bun run --cwd landing test
bun run --cwd landing/packages/client test
bun run --cwd landing test:e2e   # Playwright; needs `bun x playwright install chromium` once
```

- Product docs: `src/docs/content/`; `bun run docs:check` validates them (runs on dev and build).
- Legal pages: `src/legal/content/`.
- Production builds use Node 26.12.1 for Vite (StyleX fails under Bun); see
  [scripts/docker](../scripts/docker/README.md).

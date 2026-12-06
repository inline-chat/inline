# Server development

Bun (version pinned in the root `package.json`, currently 1.4.4) and PostgreSQL (CI uses 15).
A developer entry point, not a self-hosting guide.

## Run

From the repository root, with local config and a dedicated development database
(credentials are not in the repo):

```sh
bun install --frozen-lockfile
bun run --cwd server db:migrate   # changes the configured database; check the target first
bun run dev:server
```

- Startup only verifies the migration ledger and refuses a database behind the packaged
  journal. Production migrations are a separate deploy step; see
  [Fly deployment and migrations](docs/fly-deployment.md).
- Migrations are append-only; generate new ones with `bun run --cwd server db:generate <name>`.

## Check

```sh
bun run --cwd server typecheck
bun run --cwd server lint
bun run --cwd server test
```

- Database tests need `TEST_DATABASE_URL` (role with CREATEDB). The runner creates
  disposable databases and never resets the named one.
- [TESTING.md](TESTING.md): no-database checks, focused runs, PostgreSQL tests, conventions.
- CI: [server-test.yml](../.github/workflows/server-test.yml).

Security reports: [SECURITY.md](../SECURITY.md).

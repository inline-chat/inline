# CI validation

Helper scripts and contract tests for `.github/workflows`.

## Required checks

- `Apple validation required`, `Integrations required` and `Server validation required`
  are aggregate checks: they fail if any selected dependency fails, is cancelled or is
  unexpectedly skipped. Their dependency inventories are tested against the workflow YAML
  (`validation-gates.mjs`). Path-filtered CLI jobs are not suitable as required checks.

## Pull requests and main

- Main runs everything. Releases and deploys read job results there, so only pull requests
  may skip work.
- A pull request runs the CI jobs its files can affect (`integrationRules` in
  `validation-gates.mjs`). The contracts job always runs. A file no rule names, a changed
  `package.json`, or any doubt about what changed runs every job. When a job starts reading
  files outside its area, add that path to the rules.
- Pull requests check the current harness versions (`harness-compat.yml`) and update the CLI
  on macOS only. The oldest supported harness versions run every six hours on main, and
  Linux updates run on every main push.
- Only main saves Rust build caches. Pull requests read them; the repository has 10 GB for
  all caches, and one branch's copy pushes out another's. SwiftPM downloads are not cached:
  restoring them saved no time.
- `Retry Lost Runners` starts Apple Validation and CLI Update Qualification again when their
  only failures are jobs GitHub never found a machine for, up to five attempts. Main Health
  stays quiet about a run that is being retried. Real failures are never retried.

## Apple lanes

- Five lanes: `contracts`, `swift-main`, `swift-utilities`, `macos-app`, `ios-app`
  (`validation-gates.mjs select-apple`).
- Each lane hashes its own inputs; a lane whose inputs already passed is skipped, so main
  reuses what a pull request built. Apps build in Debug here. The tester builds (macOS Tip,
  iOS Early Testers) are the first to compile Release, before anyone gets them. Manual
  dispatch runs every lane and builds both.
- A marker is a small workflow artifact, kept 14 days, that `main` and pull requests both
  read. It counts only when it came from this workflow on a branch of this repository and
  the lane's job succeeded there; markers from forks never count. If the lookup fails, the
  lane runs.
- PRs from `claude/` and `codex/` branches skip Apple lanes (they validate with
  `bun run check` and on main) unless labelled `apple-ci`.
- `swift-main` builds its four packages in one folder (`APPLE_CI_SCRATCH_PATH`), so
  InlineKit is compiled once instead of four times. Keep their `Package.resolved` versions
  the same as the app's; a dependency that differs is compiled again.
- The selector writes its plan to the Actions summary.

## Daily checks outside the required ones

These fail for reasons other than the change being tested, so they don't hold up a landing
or a deploy. Main Health posts to Inline when one turns red.

- `Dependency Audit`: high and critical npm advisories in the server's runtime dependencies.
- `Grid Stress`: Grid rooms in random order, with many more seeds than a pull request could wait for.

## Other ownership

- Rust workspace (format, all targets, tests, Clippy): `Rust workspace all targets` in CI.
- CLI Build: AMD64/ARM64 musl executables, installer checks, native ARM64 CLI tests.
- Server Tests owns the TypeScript protocol drift check.
- Server Tests runs lint, typecheck, contracts and the Effect lanes in one job and the Bun
  suite in three shards split by `server/scripts/test-timings.json`. `Server Typecheck,
  Lint, and Tests` passes only when all of them pass and the combined reports run every
  file exactly once. Refresh the record from a main run's `server-test-results` artifact
  with `bun server/scripts/update-test-timings.ts <dir>` when shard times drift apart.
- Pull requests that change no server input skip every Server Tests job
  (`select-server` in `validation-gates.mjs`); main and manual runs always run them.
- Server deploys wait (`require_green` in `server-deploy.yml`) only on the jobs listed in
  `require-green.ts`: the three Server Tests jobs plus CI's `Shared TypeScript packages`
  and `Packed adapters with local Inline server`. Renaming one of those jobs breaks the
  gate until the list is updated.
- CI pins every OpenClaw and Hermes host version. Scheduled compatibility workflows run
  moving `latest`/`main` hosts against published packages and the source candidate;
  bump the pins after they pass.
- `Packed adapters with local Inline server` runs bot, SDK, Chat SDK, MCP and Hermes
  flows against a local server. OAuth introspection is synthetic, so it does not qualify
  the production OAuth issuer or webhook worker. OpenClaw admission proves install and
  registration only, not a real host message handler.
- `Landing and browser client` runs Playwright (Chromium) against the built site
  (`landing/e2e`); report and traces are kept seven days.
- MCP coverage is published on every run but informational (`MCP_COVERAGE_REPORT_ONLY=1`);
  the default coverage command enforces 95% line/function thresholds, which are not met yet.

## Native acceptance

Builds and Swift package tests are not UI acceptance; there are no app UI test targets.
Before accepting a native release, check on a physical iOS device and the macOS app:
sign-in, send/reply, reconnect, logout after token revocation, and message identity after
optimistic-to-confirmed reconciliation. Record the build SHA and outcome.

npm package releases: [npm-releases.md](npm-releases.md).

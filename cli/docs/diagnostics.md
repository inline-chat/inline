# CLI diagnostics and error reporting

## Verbose diagnostics

Repeat a failing command with `--verbose`; repeat the flag for trace detail.
`-v` prints the version.

```sh
inline agents setup --target codex --verbose
inline agents setup --target codex --verbose --verbose
inline --json --compact agents setup --target codex --verbose --verbose 2>inline-setup.log
```

- Diagnostics go to stderr; JSON results and app-protocol progress stay on
  stdout. With `--verbose`, stderr may hold diagnostic lines before the
  terminal JSON error; native hosts decode the terminal compact error line.
- Logs cover setup phases, elapsed times, subprocess exit status, scrubbed
  stderr and error causes. Credentials, signed URL parameters, terminal
  controls and local paths are scrubbed. `RUST_LOG` and HTTP wire logging are
  not honoured (`src/diagnostics.rs`). Review logs before sharing them; never
  share auth/config files or environment dumps.
- Verbose agent setup keeps the newest 256 scrubbed lines in memory
  (`MAX_BUFFERED_LINES`) and on failure writes them to an owner-readable
  temporary report with CLI version, OS, architecture, install source and the
  failure summary. No argv, environment, request bodies or message content.

## Agent setup failures

Setup prints phase progress without `--verbose`. App-protocol phase events
carry a display message; service startup carries `timeoutSeconds: 90`.

The failure payload (`src/agents/mod.rs`) includes `failedPhase`, `timedOut`,
completed `changes`, `recoveryCommands`, `retry`, and `diagnosticReportPath`
when a report was saved. Native hosts render these fields. Completed changes
are kept, the retry command preserves the original options, and mutating steps
such as bot creation are never retried automatically.

A deadline uses the `timeout` error code. If bridge service startup times out,
capture:

```sh
inline bridge status --json --pretty
inline bridge doctor --json --pretty
inline bridge logs --lines 200 --json --pretty
inline bridge restart --verbose --verbose
```

If status shows the provider running and healthy, setup recovered after the
deadline and no new bot is needed.

- OpenClaw setup stops when its gateway returns config-only or unreadable
  status; repair or start the gateway first. Setup manages the literal default
  Inline account only.
- Hermes setup verifies the adapter status `gateway` field (new process
  generation after restart, matching writer identity). Older adapters or hosts
  stop with `gateway_readiness_unverified` (`src/agents/hermes.rs`); update
  Hermes and the Inline adapter. `--no-restart` leaves readiness unverified.

## Bridge degraded paths

- A delivery that fails before acceptance is skipped with a retry notice and
  later messages continue (`src/bridge/runtime/admission.rs`). Accepted work
  stays in the durable inbox.
- An unavailable Skilled Agent falls back to the bot's default behaviour with a
  notice (`src/bridge/v2/runtime.rs`).
- Sender authorization and bot/provider ownership never fall back; they fail
  closed. Only who may stop an agent does: while Inline can't say, its last
  answer about that person counts (`Access::look_up_to_stop`).

## Sentry error reporting

Implemented in `src/telemetry.rs`.

- Opt out with `INLINE_CLI_TELEMETRY=off` (or `0`/`false`, case-insensitive).
  The bridge service takes it over when `inline bridge restart` runs with it
  set, and keeps it until that runs with it set to `on`.
- DSN: runtime `INLINE_CLI_SENTRY_DSN`, else the value embedded at build time.
  An empty value disables reporting; an invalid one disables it with a
  verbose-only warning. Source builds have no DSN. The release workflow
  (`.github/workflows/cli-release.yml`) embeds it from the
  `INLINE_CLI_SENTRY_DSN` secret and verifies it is in every binary.
- Help, version and argument parsing do not initialize Sentry. Exit waits at
  most two seconds for upload.
- Default integrations are off. The event hook rebuilds every payload from an
  allowlist: release, OS/arch, error code, setup provider and phase, timestamp,
  event id, and the bounded scrubbed failure text.
- Bridge runtime errors add provider, lifecycle phase, a fixed failure
  category and the restart attempt, sampled at attempts 1, 2, 3 and powers of
  two. Panics send only a fixed panic code at fatal level.
- Never sent: raw error or panic messages, argv, environment, usernames, bot
  IDs, paths, request bodies, stack traces, breadcrumbs, session tracking.
- Bridge `error!` log lines are forwarded too, grouped by log target
  (`report_bridge_log_error`).
- Sign-in trouble in Muse, Grok Bot and Dot (phase `sign_in`): every warning on
  a `…::sign_in` log target (`inline_relay::SignInTrouble`), one issue per kind.
  It carries fixed words and counts (buttons, fields, page loads), never page
  text, cookies or tokens. The kinds are the first arguments of
  `SignInTrouble::note` and the `trouble` codes in `crates/muse/src/browser.rs`.
  `rehearsal_*` comes from Muse's daily check that it could sign back in, so it
  arrives before anyone is signed out.
- A Muse, Grok Bot or Dot that has been down for 30 minutes (phase
  `connector_down`), once per time it goes down, with the connector's reason.
- Not reported (`command_failure_is_reportable`): `invalid_args`,
  `not_authenticated`, `sign_in_required`, `setup_cancelled`,
  `confirmation_required`, websocket and realtime connection errors, network
  errors without an HTTP status, and disk-full errors. Bridge log forwarding
  also skips transient network errors.
- Reported by code alone, without the failure text: `bot_not_shared` and
  `partly_sent`, which name a bot or files.
- Tests use local fixture endpoints and synthetic data; never use real
  credentials as fixtures.

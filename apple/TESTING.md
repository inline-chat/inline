# Apple package tests

Package tests run on macOS with the selected Xcode toolchain. They need no simulator, signing, login or unlocked Keychain.

## Run

- Day to day: `bun run check` from the root (picks affected packages/apps; `--only`, `--filter`, `--dry-run`).
- CI lanes (`.github/workflows/apple-validation.yml`):

```sh
scripts/apple/run-ci-checks.sh --lint-only                              # source contracts + SwiftLint
scripts/apple/run-ci-checks.sh InlineKit InlineUI InlineIOSUI InlineMacUI   # default when no args
scripts/apple/run-ci-checks.sh InlineRealtimeCore InlineMacSidebarModel ...  # other packages, see workflow
```

  Package runs do the source checks first unless `APPLE_CI_SKIP_SOURCE_CHECKS=1`.
- Focused, with the same settings:

```sh
xcrun swift test --package-path apple/InlineKit --disable-automatic-resolution --no-parallel --filter InlineSearchViewModelTests
xcrun swift build --package-path apple/InlineIOSUI --disable-automatic-resolution
```

## Gotchas

- Always pass `--no-parallel`: Swift Testing otherwise runs suites concurrently despite SwiftPM's help text, and DB migrations and main-actor fixtures then miss polling deadlines.
- `run-ci-checks.sh` builds with 2 jobs (`SWIFT_BUILD_JOBS` to raise). Don't start several cold package builds at once; each root builds its own dependency graph.
- `--disable-automatic-resolution` makes stale lockfiles fail. After a dependency change, run `swift package --package-path apple/<package> resolve` for each affected root and review its `Package.resolved`.
- Live CLI installer, device, microphone and real Keychain checks are opt-in and separate from these lanes.

## Isolation

- Inject `Auth.mocked(authenticated:)` (or its handle) and pass explicit user IDs to query/projection helpers. Each auth fixture gets a unique namespace; mock credentials stay in a process-local store, never preferences or Security.framework. Keychain status/fallback tests inject `KeychainClient`.
- The process-wide auth fallback (logged out) and shared in-memory DB exist only for legacy singletons; new tests inject their own DB and auth. The low-level Keychain wrapper traps on any access during tests.
- Use real in-memory GRDB writers for queries, transactions, migrations and observations; a unique temp directory when persistence is under test. Never use app directories or shared preference keys.

## Async and time

- Await the task or a fixture event that proves the phase was reached; never a fixed sleep. Search tests await the actual task, including late-finishing cancelled ones.
- Test timing policy with explicit times; keep real-timer tests to scheduling/cancellation.
- If polling is unavoidable: `ContinuousClock`, bounded deadline, assert the observable result. Timeouts are deadlock watchdogs, not synchronization; add suite time limits for fixtures that suspend on events.
- Hold injected faults until the test releases them; a fake that fails exactly once can race an unrelated retry.
- Every suspending fake needs a teardown that finishes streams or resumes continuations. Register before notifying and buffer events so late subscribers don't miss them.

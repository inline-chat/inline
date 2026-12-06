# Apple clients

Native iOS and macOS apps, plus shared Swift packages, in `Inline.xcodeproj`.

## Run

- Open `apple/Inline.xcodeproj`; schemes `Inline (macOS)` and `Inline (iOS)`.
- Copy `Local.xcconfig.sample` to the gitignored `Local.xcconfig` and review the API
  host and profile. Physical iOS devices need a reachable host, not `localhost`.
- Select your own signing team in Xcode; signing credentials are not in the repo.
- From the repository root: `bun run macos:debug`, `bun run ios:debug`,
  `bun run ios:dev` (see [scripts/ios](../scripts/ios/README.md)).

## Check

From the repository root:

- `bun run check`: builds and tests only the affected packages and apps
  (`--only package:InlineKit,app:macos`, `--filter <swift test filter>`, `--dry-run`).
- `bun run check:apple`: source contracts and SwiftLint, no build.
- Package test details: [TESTING.md](TESTING.md).

These do not replace a signed-in run on a device: check login, send/receive,
attachments, threads and reconnect after a network drop.

## Releases (GitHub workflows, main only)

- `macOS Tip` and `iOS Early Testers` pick up green Apple commits on main automatically.
- `macOS Beta`: run manually; builds, signs and notarizes the newest qualified source.
  Each channel has its own build and feed; retries take a fresh build number.
- `iOS TestFlight`: run manually; sends the latest verified Xcode Cloud build to the
  External Early Users group and handles beta review. App Store submission stays in
  App Store Connect.
- Publishing jobs use the main-only `apple` GitHub environment; credentials shared with
  the CLI also live in its `cli` environment.

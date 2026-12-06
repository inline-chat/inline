# Instructions for Apple clients

## Layout

- Shared packages: `InlineKit` (includes the generated `InlineProtocol` target), `InlineUI`, and other `apple/Inline*` packages. Apps: `InlineIOS`, `InlineMac`.
- Put new feature work in `InlineIOSUI` / `InlineMacUI` or a new module; touch the legacy app targets only when tightly coupled.
- The Xcode project uses filesystem-synced groups.
- Minimum versions: iOS 18, macOS 15.

## Code

- Use Swift Testing (`@Test`, `@Suite`), Observation (`@Observable`, `@Bindable`), and strict concurrency. Avoid `ObservableObject` / `EnvironmentObject` where practical.
- `AppDatabase` migrations live in `InlineKit/Sources/InlineKit/Database.swift`; append only.
- Protobuf blobs in the DB follow the `DraftMessage` pattern: typed model + `InlineKit/ProtocolHelpers` + `DatabaseValueConvertible`.
- Regenerate Swift protos with `cd scripts && bun run proto:generate-swift`.
- For Apple API docs, append `.md` to the developer.apple.com URL for Markdown (e.g. `https://developer.apple.com/documentation/swift/double.md`).

## UI and performance

- Send, open-chat and message-list paths are latency-sensitive; check first-frame and scrolling when changing them.
- Message rendering stays pure: prepare data before building rows; no DB/network reads, heavy setup or menu fetching in view/cell construction.
- Don't `.receive(on: DispatchQueue.main)` after a GRDB observation whose initial value the first render needs; it defers delivery. Keep expensive observation work off main.
- macOS message rows use measured manual (frame) layout, not `NSStackView` or Auto Layout. Children such as `PlatformPhotoView` fill bounds by autoresizing, so size them by frame; no constraints inside rows.
- Use `.frame(maxWidth: .infinity, alignment: .leading)` instead of a lone `Spacer()` to push content.
- In bounded UIKit-hosted SwiftUI, set `hostingController.safeAreaRegions = []` unless it should inherit the window safe area.
- Gate Liquid Glass APIs to iOS/macOS 26+, group effects in `GlassEffectContainer`, and use `.interactive()` only on controls.

## Checks, debug and release

- Validation: root `bun run check` (see root AGENTS.md); CI lanes and test conventions are in [TESTING.md](TESTING.md).
- iOS debug: `bun run ios:debug` targets a physical device (`--device <id>` from `xcrun devicectl list devices`; simulator fallback only with `--allow-simulator`). `--dev` builds Inline-Dev against the production API. Flags: `--no-build`, `--no-launch`, `--no-logs`. Logs: `.tmp/ios-debug-*.log`.
- macOS debug: `bun run macos:debug` builds and opens `Inline Debug.app`, stopping a running debug instance. Flags: `--no-build`, `--no-open`, `--no-stop`, `--no-logs`. Logs: `.tmp/macos-debug-*.log`.
- Local Sparkle build: `cd scripts && bun run macos:build-local-app -- --channel <stable|beta|tip>` → `build/InlineMacDirectLocal/Build/Products/DevBuild/Inline-Dev.app`. Keep the `DevBuild` configuration aligned with `Release` except intentional identity/profile settings.
- macOS release (only when authorized): `cd scripts && bun run macos:release-app -- --channel <stable|beta|tip>`.
- Raw traces and exports go in ignored `.traces/`.

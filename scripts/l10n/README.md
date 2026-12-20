# Localization

Inline ships in English plus the languages in `config.ts` (`LANGUAGES`). We translate ourselves, with
Claude, into Xcode String Catalogs (`.xcstrings`). This folder is the tooling: `bun run l10n <command>`.

## Where strings live

- Each app and extension has a `Localizable.xcstrings` (and the apps an `InfoPlist.xcstrings`).
- Package code (InlineKit, InlineUI, InlineMacUI, InlineIOSUI, MemojiKit) keeps plain `Text("…")` and
  `String(localized: "…")`, which look in the running app's bundle. Packages have no catalogs. `extract`
  copies each package's strings into the catalogs of the apps that link it (`config.ts`, `CATALOGS`) and
  keeps their translations identical.
- Server push text (`server/src/modules/notifications/pushText.ts`) is keyed by its English text. The
  iOS and macOS catalogs carry those keys, so pushes show translated (see that file).
- Siri example phrases are in `apple/InlineIOS/Siri/<language>.lproj/AppIntentVocabulary.plist`, written by
  hand. A new language needs one (App Store Connect warns otherwise); `check` fails without it.

## Writing code

- SwiftUI `Text`, `Button`, `Label`, `Toggle`, `.navigationTitle`, `.help` with a literal: localized.
- Anything typed `String` (AppKit/UIKit titles, `stringValue`, `NSMenuItem(title:)`, toasts, error
  descriptions, our own `title: String` parameters): wrap the literal in `String(localized: "…")`.
- Numbers: one interpolated key, `String(localized: "\(count) messages")`, never `count == 1 ? … : …`.
  English plural forms are added with `import` (lang "en").
- Lists: `items.formatted(.list(type: .and))`, not `joined(separator: " and ")`.
- Dates: `formatted(…)`, `RelativeDateTimeFormatter`, or `setLocalizedDateFormatFromTemplate`, not
  fixed `dateFormat` (except machine formats).
- Sentences: one whole localized sentence per case. Never splice a localized phrase into another
  ("Couldn’t \(action)", "delete \(range) from \(target)"); word order and grammar differ by language.
- Text that is not UI (log lines, error-tracker messages, activity reasons, analytics keys) stays a
  plain literal with `// l10n-ignore` on its line. Never compare a localized string with an English literal.
- `#if SPARKLE` code (direct macOS release) is not compiled by `extract`, so its keys are read from source
  (`CONDITIONAL_SOURCES` in `config.ts`). Use explicit `String(localized:)` or `LocalizedStringResource("…")`
  there; a bare literal in a `LocalizedStringResource` slot compiles but never reaches the catalog.
- `bun run l10n lint` lists user-facing literals that are not localized; `codemod` wraps them. Check the
  codemod's output compiles with `SPARKLE` on too.

## Updating translations

```bash
bun run l10n extract            # heavy: exports both apps through xcodebuild; refreshes catalogs and context
bun run l10n status
bun run l10n export --lang fa --out /tmp/fa.json     # what fa still needs, with usage locations
# translate into the import format (see translations.ts), following GLOSSARY.md
bun run l10n import /tmp/fa-done.json
bun run l10n check              # every shipped language complete and well-formed
```

`export --lang en` lists keys with numbers that still need English plural forms.

`extract` caches context under `scripts/l10n/.cache/` and DerivedData under
`~/Library/Caches/inline-l10n/`.

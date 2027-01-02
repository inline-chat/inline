// Where Inline's strings live and which languages ship.
//
// Package code (InlineKit, InlineUI, …) keeps plain `Text("…")` and `String(localized:)`, which look
// strings up in the running app's main bundle. So every app and extension catalog below also carries
// the keys of the package targets it links; `extract` merges them in as "manual" entries.

import path from "node:path"

export const REPO_ROOT = path.resolve(import.meta.dir, "../..")
export const APPLE_ROOT = path.join(REPO_ROOT, "apple")
export const CACHE_DIR = path.join(import.meta.dir, ".cache")

/** Languages we translate and ship, besides English (the source). */
export const LANGUAGES = ["zh-Hans", "zh-Hant", "ja", "ko", "es", "fr", "de", "pt-BR", "ar", "fa"] as const
export type Language = (typeof LANGUAGES)[number]

export const LANGUAGE_NAMES: Record<Language, string> = {
  "zh-Hans": "Simplified Chinese",
  "zh-Hant": "Traditional Chinese (Taiwan)",
  ja: "Japanese",
  ko: "Korean",
  es: "Spanish",
  fr: "French",
  de: "German",
  "pt-BR": "Brazilian Portuguese",
  ar: "Arabic",
  fa: "Persian (Farsi)",
}

const KIT = ["InlineKit/Sources/InlineKit", "InlineKit/Sources/RealtimeV2"]
const UI = ["InlineUI/Sources/InlineUI", "InlineUI/Sources/InlineTheme", "InlineUI/Sources/Invite", "InlineUI/Sources/Translation"]

export type CatalogConfig = {
  /** Short name used in reports. */
  name: string
  /** Path relative to apple/. */
  path: string
  /** Package target source dirs (relative to apple/) whose strings this bundle must also carry. */
  packages: string[]
}

export const CATALOGS: CatalogConfig[] = [
  {
    name: "ios",
    path: "InlineIOS/Localizable.xcstrings",
    packages: [
      ...KIT,
      ...UI,
      "InlineIOSUI/Sources/InlineIOSUI",
      "InlineIOSUI/Sources/InlineAppIntents",
      "InlineIOSUI/Sources/InlineSiriEntities",
      "InlineIOSUI/Sources/Onborading",
    ],
  },
  { name: "ios-infoplist", path: "InlineIOS/InfoPlist.xcstrings", packages: [] },
  {
    name: "mac",
    path: "InlineMac/Localizable.xcstrings",
    packages: [
      ...KIT,
      "InlineKit/Sources/InlineDotVoice",
      ...UI,
      "InlineMacUI/Sources/InlineMacUI",
      "MemojiKit/Sources/MemojiPickerUI",
      "InlineIOSUI/Sources/InlineAppIntents",
      "InlineIOSUI/Sources/InlineSiriEntities",
    ],
  },
  { name: "mac-infoplist", path: "InlineMac/InfoPlist.xcstrings", packages: [] },
  { name: "share", path: "InlineShareExtension/Localizable.xcstrings", packages: [...KIT, "InlineKit/Sources/InlineShare", "InlineUI/Sources/InlineUI"] },
  { name: "widget", path: "InlineWidgetExtension/Localizable.xcstrings", packages: ["InlineKit/Sources/InlineWidgetUI"] },
]

/**
 * Siri example phrases, one `<language>.lproj/AppIntentVocabulary.plist` per language. App Store Connect
 * warns (ITMS-90626) for every shipped language without phrases for each SiriKit intent we support.
 */
export const SIRI_VOCABULARY = {
  root: "InlineIOS/Siri",
  intents: ["INShareFocusStatusIntent"],
}

/**
 * Keys that are not Swift literals: server push text the apps look up by key (pushText.ts).
 * `extract` adds them to these catalogs as manual entries.
 */
export const MANUAL_SOURCES = [
  {
    module: "server/src/modules/notifications/pushText.ts",
    export: "PUSH_TEXT",
    catalogs: ["ios", "mac"],
    comment: "Notification text sent by the server; the app shows it translated.",
  },
]

/**
 * Code the export build doesn't compile, read from source instead (see conditional.ts).
 * `#if SPARKLE` is the direct macOS release's updater; Debug builds leave it out.
 */
export const CONDITIONAL_SOURCES = [
  {
    condition: "SPARKLE",
    roots: ["InlineMac"],
    catalogs: ["mac"],
    /** Interpolated expressions that are integers (%lld), not strings (%@). */
    integers: ["progress"],
    comment: "Software update UI in the direct macOS release.",
  },
]

/**
 * Schemes `extract` exports. Their builds cover the apps, their extensions and linked packages.
 * No `-sdk`: the export builds every target in the project, so each must build for its own platform
 * (forcing iphonesimulator builds the macOS-only packages for iOS and fails).
 */
export const EXPORT_SCHEMES: { name: string; scheme: string; sdk?: string }[] = [
  // One export covers the whole project (every app, extension and local package), whichever scheme.
  { name: "all", scheme: "Inline (iOS)" },
]

/** Exported package targets we don't ship strings for: vendored code with its own translations, dev tools. */
export const UNSHIPPED_PACKAGES = ["MCEmojiPicker/Sources/MCEmojiPicker", "InlineMacUI/Sources/MacDevtools"]

/** Source dirs whose strings are developer-only and never shipped to translators. */
export const DEV_ONLY_PATHS = [
  "InlineMac/Features/Playground/",
  "InlineMacUI/Sources/MacDevtools/",
  "InlineDevCompanion/",
  "/Debug",
  "DebugSheet",
  "Diagnostics",
  "Features/Developer/",
  "Tests/",
  "Lab/",
]

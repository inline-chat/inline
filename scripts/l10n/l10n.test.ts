import { describe, expect, it } from "bun:test"
import { serialize } from "./catalog.ts"
import { describe as describeArgs, parseFormat, pluralCategories } from "./format.ts"
import { conditionalKeys } from "./conditional.ts"
import { findUnlocalized, isProse } from "./literals.ts"
import { buildLocalization, siriPhraseProblems } from "./translations.ts"

describe("catalog serialization", () => {
  it("writes Xcode's layout", () => {
    expect(serialize({ version: "1.0", strings: { b: {}, a: { comment: "x" } }, sourceLanguage: "en" })).toBe(
      '{\n  "sourceLanguage" : "en",\n  "strings" : {\n    "a" : {\n      "comment" : "x"\n    },\n    "b" : {\n\n    }\n  },\n  "version" : "1.0"\n}',
    )
  })
})

describe("format specifiers", () => {
  it("numbers implicit and positional arguments", () => {
    expect(describeArgs(parseFormat("%@ has %lld members").args)).toBe("1:object, 2:int")
    expect(describeArgs(parseFormat("%2$lld members in %1$@").args)).toBe("1:object, 2:int")
    expect(parseFormat("%#@chats@ and %#@folders@").tokens).toEqual(["chats", "folders"])
  })

  it("knows each language's plural forms", () => {
    expect([...pluralCategories("ar")].sort()).toEqual(["few", "many", "one", "other", "two", "zero"])
    expect(pluralCategories("ja")).toEqual(["other"])
  })
})

describe("translation validation", () => {
  it("accepts reordered arguments and rejects dropped ones", () => {
    expect(buildLocalization("k", "%@ invited %@", "de", { key: "k", value: "%2$@ wurde von %1$@ eingeladen" })).toEqual({
      stringUnit: { state: "translated", value: "%2$@ wurde von %1$@ eingeladen" },
    })
    expect(buildLocalization("k", "%@ invited %@", "de", { key: "k", value: "%1$@ hat eingeladen" })).toBe("drops argument 2 (object)")
    expect(buildLocalization("k", "Sent %lld", "de", { key: "k", value: "Gesendet %@" })).toBe("argument 1 is object but the source has int")
  })

  it("requires every plural form of the language", () => {
    expect(buildLocalization("%lld members", "%lld members", "ar", { key: "k", plural: { one: "عضو", other: "%lld عضو" } })).toBe(
      "plural misses plural forms zero, two, few, many",
    )
    expect(buildLocalization("%lld members", "%lld members", "ja", { key: "k", plural: { other: "%lld人のメンバー" } })).toEqual({
      variations: { plural: { other: { stringUnit: { state: "translated", value: "%lld人のメンバー" } } } },
    })
  })

  it("builds substitutions for sentences with two numbers", () => {
    const result = buildLocalization("k", "Cleaned up %lld chats and deleted %lld empty folders", "en", {
      key: "k",
      value: "Cleaned up %#@chats@ and deleted %#@folders@",
      substitutions: {
        chats: { argNum: 1, plural: { one: "%arg chat", other: "%arg chats" } },
        folders: { argNum: 2, plural: { one: "%arg empty folder", other: "%arg empty folders" } },
      },
    })
    expect(typeof result).toBe("object")
  })
})

describe("unlocalized literal scanner", () => {
  const find = (source: string) => findUnlocalized("A.swift", source, new Set()).map((finding) => finding.sink)

  it("finds AppKit, UIKit and toast strings", () => {
    expect(find('let item = NSMenuItem(title: "Copy Link", action: nil, keyEquivalent: "")')).toEqual(["NSMenuItem(title:)"])
    expect(find('label.stringValue = isOn ? "Enabled" : "Disabled"')).toEqual([".stringValue =", ".stringValue ="])
    expect(find('ToastCenter.shared.showError("Could not send")')).toEqual(["showError(…)"])
    expect(find('var title: String {\n  switch self {\n  case .a: "Close Chat"\n  }\n}')).toEqual(["title result"])
    expect(find('func typingText(for peer: Peer, length: Length = .full) -> String? {\n  return "Someone is typing..."\n}')).toEqual(["typingText result"])
  })

  it("flags literals that miss the compiler: String overloads, helpers, field labels", () => {
    // the compiler extracts Text("…"); one it did not extract went through the String overload
    expect(findUnlocalized("A.swift", 'Text("Hello there")', new Set(["A.swift:1:6"]))).toEqual([])
    expect(find('Text(name ?? "Unknown Chat")')).toEqual(["Text(String overload)"])
    expect(find('tile(isOn ? "Following" : "Follow", systemImage: "eye")')).toEqual(["tile(…)", "tile(…)"])
    expect(find('PeerInfoIOSFieldRow(label: "bio", value: bio)')).toEqual(["PeerInfoIOSFieldRow(label:)"])
    expect(find('trace(reason: "settled")')).toEqual([])
    expect(find('#if SPARKLE\nText(isOn ? "Ready" : later)\n#endif')).toEqual([])
  })

  it("reads keys from code the export does not compile", () => {
    const source = [
      "#if SPARKLE",
      'Text("Version \\(info.version)")',
      'let a = String(localized: "Downloading… \\(progress)%")',
      'log("not a key")',
      "#else",
      'Text("Not shipped")',
      "#endif",
      'Text("Outside")',
    ].join("\n")
    expect(conditionalKeys(source, "SPARKLE", new Set(["progress"]))).toEqual(["Version %@", "Downloading… %lld%%"])
  })

  it("leaves identifiers, logs and localized strings alone", () => {
    expect(find('Log.shared.error("Failed to load")')).toEqual([])
    expect(find('NSImage(systemSymbolName: "chevron.right", accessibilityDescription: nil)')).toEqual([])
    expect(find('item.title = String(localized: "Copy")')).toEqual([])
    expect(find('let id = "settings-general"')).toEqual([])
    expect(find('var displayName: String { // l10n-ignore: brands\n  switch self {\n  case .a: "YouTube"\n  }\n}')).toEqual([])
    expect(find('#Preview("Field") {\n  GrayTextField(title: "Your Email")\n}')).toEqual([])
    expect(find('#Preview { Text("x") }\nlet item = NSMenuItem(title: "Copy Link", action: nil, keyEquivalent: "")')).toEqual(["NSMenuItem(title:)"])
    expect(find('@available(*, unavailable, message: "Use the realtime connection instead")\nfunc a() {}')).toEqual([])
  })

  it("recognizes prose", () => {
    expect(isProse('"Open Inline"')).toBe(true)
    expect(isProse('"chat.inline.app"')).toBe(false)
    expect(isProse('"\\(name)"')).toBe(false)
    expect(isProse('"\\(rate.formatted(.number.precision(.fractionLength(0 ... 2))))×"')).toBe(false)
    expect(isProse('"Reconnecting \\(count(of: (a)))"')).toBe(true)
  })
})

describe("siri example phrases", () => {
  it("exist for every shipped language", async () => {
    expect(await siriPhraseProblems()).toEqual([])
  })

  it("are reported when a language has none", async () => {
    const problems = await siriPhraseProblems("/nonexistent")
    expect(problems).toHaveLength(11)
    expect(problems).toContain("fr: no Siri example phrase for INShareFocusStatusIntent in InlineIOS/Siri")
  })
})

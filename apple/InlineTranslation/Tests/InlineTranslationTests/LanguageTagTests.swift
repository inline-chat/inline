import Foundation
import Testing
@testable import InlineTranslation

@Suite("LanguageTag")
struct LanguageTagTests {
  @Test("drops regions and lowercases", arguments: [
    ("en-US", "en"), ("EN", "en"), ("fa_IR", "fa"), ("pt-BR", "pt"), ("de-CH", "de"),
  ])
  func normalizes(raw: String, expected: String) {
    #expect(LanguageTag(raw)?.identifier == expected)
  }

  @Test("keeps the Chinese script, inferring it from the region", arguments: [
    ("zh-Hans", "zh-Hans"), ("zh-Hant", "zh-Hant"), ("zh-TW", "zh-Hant"), ("zh-HK", "zh-Hant"),
    ("zh-Hant-TW", "zh-Hant"), ("zh-CN", "zh-Hans"), ("zh", "zh-Hans"), ("zh-Hans-HK", "zh-Hans"),
  ])
  func chineseScripts(raw: String, expected: String) {
    #expect(LanguageTag(raw)?.identifier == expected)
  }

  @Test("maps legacy and three-letter codes", arguments: [
    ("iw", "he"), ("in", "id"), ("no", "nb"), ("fil", "tl"), ("pes", "fa"), ("arb", "ar"), ("cmn", "zh-Hans"),
  ])
  func aliases(raw: String, expected: String) {
    #expect(LanguageTag(raw)?.identifier == expected)
  }

  @Test("codes without a language are nil", arguments: ["", "  ", "und", "zxx", "mul"])
  func noLanguage(raw: String) {
    #expect(LanguageTag(raw) == nil)
  }

  @Test("knows each language's script")
  func scripts() {
    #expect(LanguageTag.persian.script == .arabic)
    #expect(LanguageTag.traditionalChinese.script == .han)
    #expect(LanguageTag.korean.script == .hangul)
    #expect(LanguageTag("ru")?.script == .cyrillic)
    #expect(LanguageTag.english.script == .latin)
  }

  @Test("round-trips through Codable")
  func codable() throws {
    let data = try JSONEncoder().encode([LanguageTag.persian, .traditionalChinese])
    #expect(String(decoding: data, as: UTF8.self) == #"["fa","zh-Hant"]"#)
    #expect(try JSONDecoder().decode([LanguageTag].self, from: data) == [.persian, .traditionalChinese])
  }
}

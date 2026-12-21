import Foundation

/// A normalized language: a lowercase base code, plus the script for Chinese
/// (`en`, `fa`, `zh-Hans`, `zh-Hant`). Regions are dropped: `en-US` reads as `en`.
public struct LanguageTag: Hashable, Sendable, Codable, Comparable, CustomStringConvertible {
  public let identifier: String

  /// Returns nil for empty input and for codes that name no language (`und`, `zxx`, `mul`).
  public init?(_ raw: String) {
    let parts = raw
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .replacingOccurrences(of: "_", with: "-")
      .split(separator: "-")
      .map(String.init)
    guard let first = parts.first?.lowercased(), !first.isEmpty else { return nil }
    guard !["und", "zxx", "mul", "mis"].contains(first) else { return nil }

    let base = Self.aliases[first] ?? first
    if base == "zh" {
      let rest = parts.dropFirst().map { $0.lowercased() }
      let traditional = rest.contains("hant") || (!rest.contains("hans") && rest.contains { ["tw", "hk", "mo"].contains($0) })
      identifier = traditional ? "zh-Hant" : "zh-Hans"
    } else {
      identifier = base
    }
  }

  /// The base language code, without script.
  public var languageCode: String {
    String(identifier.prefix { $0 != "-" })
  }

  /// The writing system this language is normally written in.
  public var script: WritingScript {
    Self.scripts[languageCode] ?? .latin
  }

  /// The language's name in `locale`, falling back to the identifier.
  public func localizedName(in locale: Locale = .current) -> String {
    locale.localizedString(forIdentifier: identifier) ?? identifier
  }

  public var description: String { identifier }

  public static func < (lhs: LanguageTag, rhs: LanguageTag) -> Bool {
    lhs.identifier < rhs.identifier
  }

  public init(from decoder: any Decoder) throws {
    let raw = try decoder.singleValueContainer().decode(String.self)
    guard let tag = LanguageTag(raw) else {
      throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "No language: \(raw)"))
    }
    self = tag
  }

  public func encode(to encoder: any Encoder) throws {
    var container = encoder.singleValueContainer()
    try container.encode(identifier)
  }

  // Legacy and three-letter codes that detectors and locales produce.
  private static let aliases: [String: String] = [
    "iw": "he", "in": "id", "ji": "yi", "jw": "jv", "no": "nb", "fil": "tl",
    "eng": "en", "pes": "fa", "prs": "fa", "fas": "fa", "per": "fa",
    "arb": "ar", "ara": "ar", "urd": "ur", "cmn": "zh", "zho": "zh", "chi": "zh",
    "deu": "de", "ger": "de", "fra": "fr", "fre": "fr", "spa": "es", "por": "pt",
    "rus": "ru", "ukr": "uk", "jpn": "ja", "kor": "ko", "tur": "tr", "ita": "it",
    "nld": "nl", "dut": "nl", "hin": "hi", "heb": "he", "tgl": "tl", "vie": "vi",
    "ind": "id", "pol": "pl", "swe": "sv",
  ]

  private static let scripts: [String: WritingScript] = [
    "ar": .arabic, "fa": .arabic, "ur": .arabic, "ps": .arabic, "ckb": .arabic, "sd": .arabic, "ug": .arabic,
    "zh": .han, "ja": .han, "ko": .hangul,
    "ru": .cyrillic, "uk": .cyrillic, "be": .cyrillic, "bg": .cyrillic, "mk": .cyrillic, "kk": .cyrillic,
    "ky": .cyrillic, "mn": .cyrillic, "tg": .cyrillic,
    "he": .hebrew, "yi": .hebrew,
    "hi": .devanagari, "mr": .devanagari, "ne": .devanagari,
    "el": .greek, "th": .thai,
  ]
}

public extension LanguageTag {
  static let english = LanguageTag("en")!
  static let persian = LanguageTag("fa")!
  static let arabic = LanguageTag("ar")!
  static let urdu = LanguageTag("ur")!
  static let japanese = LanguageTag("ja")!
  static let korean = LanguageTag("ko")!
  static let simplifiedChinese = LanguageTag("zh-Hans")!
  static let traditionalChinese = LanguageTag("zh-Hant")!
}

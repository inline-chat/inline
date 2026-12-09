import Foundation

/// The writing systems the detector tells apart.
public enum WritingScript: String, Sendable, Hashable, CaseIterable {
  case latin, arabic, han, kana, hangul, cyrillic, hebrew, devanagari, greek, thai, other

  /// Chinese, Japanese or Korean.
  public var isCJK: Bool { self == .han || self == .kana || self == .hangul }

  init(_ scalar: Unicode.Scalar) {
    switch scalar.value {
      case 0x41 ... 0x5A, 0x61 ... 0x7A, 0xC0 ... 0x24F, 0x1E00 ... 0x1EFF: self = .latin
      case 0x600 ... 0x6FF, 0x750 ... 0x77F, 0x8A0 ... 0x8FF, 0xFB50 ... 0xFDFF, 0xFE70 ... 0xFEFF: self = .arabic
      case 0x3040 ... 0x30FF, 0x31F0 ... 0x31FF, 0xFF66 ... 0xFF9F: self = .kana
      case 0x1100 ... 0x11FF, 0x3130 ... 0x318F, 0xAC00 ... 0xD7AF: self = .hangul
      case 0x3400 ... 0x4DBF, 0x4E00 ... 0x9FFF, 0xF900 ... 0xFAFF, 0x20000 ... 0x2FA1F: self = .han
      case 0x400 ... 0x52F, 0x1C80 ... 0x1C8F: self = .cyrillic
      case 0x590 ... 0x5FF, 0xFB1D ... 0xFB4F: self = .hebrew
      case 0x900 ... 0x97F: self = .devanagari
      case 0x370 ... 0x3FF, 0x1F00 ... 0x1FFF: self = .greek
      case 0xE00 ... 0xE7F: self = .thai
      default: self = .other
    }
  }
}

/// Message text reduced to the words a language detector should see.
///
/// Code, links, emails, mentions, commands, paths and emoji are removed, because
/// they carry no language and push detectors toward wrong guesses.
public struct PreparedText: Sendable, Hashable {
  /// The remaining prose, single-spaced.
  public let text: String
  /// Letters in `text`.
  public let letterCount: Int
  /// Words in `text` that contain at least one letter.
  public let wordCount: Int
  /// Letters per script.
  public let scriptCounts: [WritingScript: Int]

  public init(_ raw: String) {
    var words: [Substring] = []
    var letters = 0
    var counts: [WritingScript: Int] = [:]
    var scalars = String.UnicodeScalarView()

    for token in Self.removingCode(from: raw).split(whereSeparator: { $0.isWhitespace }) {
      guard !Self.carriesNoLanguage(token) else { continue }
      var cleaned = String.UnicodeScalarView()
      var tokenLetters = 0
      for scalar in token.unicodeScalars where !Self.isEmojiOrJoiner(scalar) {
        cleaned.append(scalar)
        if scalar.properties.isAlphabetic {
          tokenLetters += 1
          counts[WritingScript(scalar), default: 0] += 1
        }
      }
      guard !cleaned.isEmpty else { continue }
      if !scalars.isEmpty { scalars.append(" ") }
      scalars.append(contentsOf: cleaned)
      if tokenLetters > 0 { words.append(token) }
      letters += tokenLetters
    }

    text = String(scalars)
    letterCount = letters
    wordCount = words.count
    scriptCounts = counts
  }

  /// The script with the most letters, or nil when there are none.
  public var dominantScript: WritingScript? {
    scriptCounts.max { $0.value < $1.value || ($0.value == $1.value && $0.key.rawValue > $1.key.rawValue) }?.key
  }

  /// Letters in Chinese, Japanese or Korean scripts.
  public var cjkLetterCount: Int {
    scriptCounts.reduce(0) { $1.key.isCJK ? $0 + $1.value : $0 }
  }

  public func count(_ script: WritingScript) -> Int { scriptCounts[script] ?? 0 }

  // MARK: - Cleaning

  /// Drops fenced code blocks and inline code spans.
  static func removingCode(from text: String) -> String {
    guard text.contains("`") else { return text }
    let outsideFences = text.components(separatedBy: "```").enumerated().filter { $0.offset.isMultiple(of: 2) }.map(\.element)
    return outsideFences.joined(separator: " ")
      .components(separatedBy: "`").enumerated().filter { $0.offset.isMultiple(of: 2) }.map(\.element)
      .joined(separator: " ")
  }

  /// Links, emails, mentions, hashtags, commands, paths and identifiers.
  static func carriesNoLanguage(_ token: Substring) -> Bool {
    guard let first = token.first else { return true }
    if first == "@" || first == "#" || first == "/" || first == "$" || first == "~" { return true }
    if token.contains("://") || token.hasPrefix("www.") { return true }
    guard token.allSatisfy(\.isASCII) else { return false }
    if token.contains("@"), token.contains(".") { return true }
    if token.contains("_") || token.contains("/") || token.contains("=") { return true }
    return looksLikeDomain(token)
  }

  /// `inline.chat`, `api.inline.chat/v1`, `file.swift`: a dot between letters, ending in a 2+ letter label.
  private static func looksLikeDomain(_ token: Substring) -> Bool {
    let trimmed = token.trimmingCharacters(in: CharacterSet(charactersIn: ".,;:!?)(\"'"))
    let labels = trimmed.split(separator: ".", omittingEmptySubsequences: false)
    guard labels.count >= 2, labels.allSatisfy({ !$0.isEmpty }) else { return false }
    guard let last = labels.last, last.count >= 2, last.allSatisfy(\.isLetter) else { return false }
    return labels.first?.contains(where: \.isLetter) == true
  }

  private static func isEmojiOrJoiner(_ scalar: Unicode.Scalar) -> Bool {
    switch scalar.value {
      case 0x200D, 0xFE0E, 0xFE0F, 0x20E3: return true // ZWJ and variation selectors; keep ZWNJ (Persian)
      case 0x1F3FB ... 0x1F3FF: return true // skin tones
      default: return scalar.value > 0x7F && scalar.properties.isEmoji && !scalar.properties.isAlphabetic
    }
  }
}

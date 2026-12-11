import Foundation

/// Why a language counts as readable. A language with several sources shows its first.
public enum ReadingLanguageSource: Int, Sendable, Hashable, Comparable {
  /// The language messages are translated into.
  case target
  /// Listed in the system's preferred languages.
  case system
  /// The user added it ("I read this").
  case chosen
  /// The user writes in it.
  case learned

  /// Everything but the target can be removed; change the target to stop reading it.
  public var isRemovable: Bool {
    self != .target
  }

  public static func < (lhs: Self, rhs: Self) -> Bool {
    lhs.rawValue < rhs.rawValue
  }
}

public struct ReadingLanguageEntry: Sendable, Hashable, Identifiable {
  public let language: LanguageTag
  public let source: ReadingLanguageSource

  public var id: String { language.identifier }

  public init(language: LanguageTag, source: ReadingLanguageSource) {
    self.language = language
    self.source = source
  }
}

public extension ReadingLanguagesStore {
  /// Every readable language once, by source: target, system order, then added
  /// and learned languages by name.
  var entries: [ReadingLanguageEntry] {
    let current = current
    var seen = Set<LanguageTag>()
    var entries: [ReadingLanguageEntry] = []
    func add(_ languages: [LanguageTag], _ source: ReadingLanguageSource) {
      for language in languages where seen.insert(language).inserted {
        entries.append(ReadingLanguageEntry(language: language, source: source))
      }
    }
    let byName = { (languages: Set<LanguageTag>) in
      languages.sorted { $0.localizedName().localizedStandardCompare($1.localizedName()) == .orderedAscending }
    }
    add([current.target], .target)
    add(systemReadingLanguages.filter(current.canRead), .system)
    add(byName(chosenLanguages), .chosen)
    add(byName(learnedLanguages), .learned)
    return entries
  }

  /// Removes any language but the target.
  func remove(_ entry: ReadingLanguageEntry) {
    guard entry.source.isRemovable else { return }
    removeLanguage(entry.language)
  }
}

public extension LanguageTag {
  /// Widely used languages, offered when adding a language the user reads.
  static let common: [LanguageTag] = [
    "ar", "bn", "cs", "da", "de", "el", "en", "es", "fa", "fi", "fr", "he", "hi", "hu", "id", "it",
    "ja", "ko", "ms", "nb", "nl", "pl", "pt", "ro", "ru", "sv", "th", "tl", "tr", "uk", "ur", "vi",
    "zh-Hans", "zh-Hant",
  ].compactMap(LanguageTag.init)
}

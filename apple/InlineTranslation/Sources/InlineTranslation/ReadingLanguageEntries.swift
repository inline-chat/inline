import Foundation

/// Why a language counts as readable. A language with several sources shows its first.
public enum ReadingLanguageSource: Int, Sendable, Hashable, Comparable {
  /// The language messages are translated into.
  case target
  /// Listed in the system's preferred languages.
  case system
  /// An enabled keyboard is in it.
  case keyboard
  /// The user added it ("I read this").
  case chosen
  /// The user writes in it.
  case learned

  /// Only languages the app added on the user's behalf, or the user added, can be removed here;
  /// the rest come from the system settings.
  public var isRemovable: Bool {
    self == .chosen || self == .learned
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
  /// Every readable language once, by source: target, system order, keyboard order, then added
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
    add(systemReadingLanguages, .system)
    add(inputReadingLanguages, .keyboard)
    add(byName(chosenLanguages), .chosen)
    add(byName(learnedLanguages), .learned)
    return entries
  }

  /// Removes a language the user added or the app learned. Others are left alone.
  func remove(_ entry: ReadingLanguageEntry) {
    switch entry.source {
      case .chosen:
        removeChosenLanguage(entry.language)
        // Otherwise it would come straight back as learned.
        if learnedLanguages.contains(entry.language) { forgetLearnedLanguage(entry.language) }
      case .learned:
        forgetLearnedLanguage(entry.language)
      case .target, .system, .keyboard:
        break
    }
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

import Foundation

/// One readable language. Every language but the translation target can be removed;
/// change the target to stop reading it.
public struct ReadingLanguageEntry: Sendable, Hashable, Identifiable {
  public let language: LanguageTag
  public let isRemovable: Bool

  public var id: String { language.identifier }

  public init(language: LanguageTag, isRemovable: Bool) {
    self.language = language
    self.isRemovable = isRemovable
  }
}

public extension ReadingLanguagesStore {
  /// Every readable language once: the target, system languages in order, then added languages by name.
  var entries: [ReadingLanguageEntry] {
    let current = current
    var seen = Set<LanguageTag>()
    var entries: [ReadingLanguageEntry] = []
    func add(_ languages: [LanguageTag], removable: Bool) {
      for language in languages where seen.insert(language).inserted {
        entries.append(ReadingLanguageEntry(language: language, isRemovable: removable))
      }
    }
    let byName = { (languages: Set<LanguageTag>) in
      languages.sorted { $0.localizedName().localizedStandardCompare($1.localizedName()) == .orderedAscending }
    }
    add([current.target], removable: false)
    add(systemReadingLanguages.filter(current.canRead), removable: true)
    add(byName(chosenLanguages), removable: true)
    return entries
  }

  /// Removes any language but the target.
  func remove(_ entry: ReadingLanguageEntry) {
    guard entry.isRemovable else { return }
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

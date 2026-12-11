import Foundation
import Testing
@testable import InlineTranslation

@Suite("ReadingLanguagesStore")
struct ReadingLanguagesStoreTests {
  private func makeStore(
    system: [String] = ["en-US", "fa-IR"],
    seed: [String: Any] = [:]
  ) -> ReadingLanguagesStore {
    let defaults = UserDefaults(suiteName: "test.\(UUID().uuidString)")!
    for (key, value) in seed { defaults.set(value, forKey: key) }
    return ReadingLanguagesStore(defaults: defaults, learnThreshold: 3, systemLanguages: { system })
  }

  @Test("every system language is readable; the first is the target")
  func systemLanguages() {
    let reading = makeStore().current
    #expect(reading.target == .english)
    #expect(reading.readable == [.english, .persian])
  }

  @Test("a custom target from the old preference key carries over")
  func legacyTarget() {
    let store = makeStore(seed: ["preferred_translation_language": "zh-Hant"])
    #expect(store.current.target == .traditionalChinese)
    #expect(store.current.canRead(.traditionalChinese))
    #expect(store.current.canRead(.english))
  }

  @Test("chosen languages are readable and persist")
  func chosen() {
    let defaults = UserDefaults(suiteName: "test.\(UUID().uuidString)")!
    let store = ReadingLanguagesStore(defaults: defaults, systemLanguages: { ["en"] })
    store.addChosenLanguage(.arabic)
    #expect(store.current.canRead(.arabic))

    let reopened = ReadingLanguagesStore(defaults: defaults, systemLanguages: { ["en"] })
    #expect(reopened.chosenLanguages == [.arabic])
    reopened.removeLanguage(.arabic)
    #expect(!reopened.current.canRead(.arabic))
  }

  @Test("a language becomes readable after the user writes enough messages in it")
  func learned() {
    let store = makeStore(system: ["en"])
    store.recordWrittenMessage("1:1", in: .traditionalChinese)
    store.recordWrittenMessage("1:2", in: .traditionalChinese)
    store.recordWrittenMessage("1:2", in: .traditionalChinese) // same message again
    #expect(!store.current.canRead(.traditionalChinese))
    store.recordWrittenMessage("1:3", in: .traditionalChinese)
    #expect(store.current.canRead(.traditionalChinese))
    #expect(store.learnedLanguages == [.traditionalChinese])
  }

  @Test("the same messages seen after a relaunch don't count twice")
  func learnedAcrossLaunches() {
    let defaults = UserDefaults(suiteName: "test.\(UUID().uuidString)")!
    let first = ReadingLanguagesStore(defaults: defaults, learnThreshold: 3, systemLanguages: { ["en"] })
    first.recordWrittenMessage("1:1", in: .persian)
    first.recordWrittenMessage("1:2", in: .persian)
    let relaunched = ReadingLanguagesStore(defaults: defaults, learnThreshold: 3, systemLanguages: { ["en"] })
    relaunched.recordWrittenMessage("1:1", in: .persian)
    relaunched.recordWrittenMessage("1:2", in: .persian)
    #expect(!relaunched.current.canRead(.persian))
    relaunched.recordWrittenMessage("1:3", in: .persian)
    #expect(relaunched.current.canRead(.persian))
  }

  @Test("posts a change notification when the readable set changes")
  func notifies() async {
    let store = makeStore(system: ["en"])
    let notified = Counter()
    let token = NotificationCenter.default.addObserver(
      forName: ReadingLanguagesStore.didChangeNotification, object: store, queue: nil
    ) { _ in notified.increment() }
    defer { NotificationCenter.default.removeObserver(token) }

    store.addChosenLanguage(.persian)
    store.recordWrittenMessage("1:1", in: .german)  // below threshold: no change
    #expect(notified.value == 1)
  }

  @Test("a removed learned language stays removed until the user adds it")
  func forgetLearned() {
    let store = makeStore(system: ["en"])
    for id in 1...3 { store.recordWrittenMessage("1:\(id)", in: .german) }
    #expect(store.current.canRead(.german))

    store.removeLanguage(.german)
    #expect(!store.current.canRead(.german))
    #expect(store.learnedLanguages.isEmpty)
    // Reopening the chat records the same and newer messages; still not learned.
    for id in 1...6 { store.recordWrittenMessage("1:\(id)", in: .german) }
    #expect(!store.current.canRead(.german))

    store.addChosenLanguage(.german)
    #expect(store.current.canRead(.german))
  }

  @Test("removal persists across launches")
  func removalPersists() {
    let defaults = UserDefaults(suiteName: "test.\(UUID().uuidString)")!
    let first = ReadingLanguagesStore(defaults: defaults, learnThreshold: 3, systemLanguages: { ["en"] })
    for id in 1...3 { first.recordWrittenMessage("1:\(id)", in: .german) }
    first.removeLanguage(.german)

    let relaunched = ReadingLanguagesStore(defaults: defaults, learnThreshold: 3, systemLanguages: { ["en"] })
    for id in 4...6 { relaunched.recordWrittenMessage("1:\(id)", in: .german) }
    #expect(!relaunched.current.canRead(.german))
  }

  @Test("an English system user reading Chinese can stop reading English, and writing English doesn't undo it")
  func removeSystemLanguage() {
    let defaults = UserDefaults(suiteName: "test.\(UUID().uuidString)")!
    let store = ReadingLanguagesStore(defaults: defaults, learnThreshold: 3, systemLanguages: { ["en-US", "fr-FR"] })
    store.setCustomTarget(.simplifiedChinese)
    store.removeLanguage(.english)
    #expect(store.current.readable == [.simplifiedChinese, LanguageTag("fr")!])
    for id in 1...3 { store.recordWrittenMessage("1:\(id)", in: .english) }
    #expect(!store.current.canRead(.english))

    let relaunched = ReadingLanguagesStore(defaults: defaults, learnThreshold: 3, systemLanguages: { ["en-US", "fr-FR"] })
    #expect(!relaunched.current.canRead(.english))
    relaunched.addChosenLanguage(.english)
    #expect(relaunched.current.canRead(.english))
  }

  @Test("the target stays readable even when removed")
  func targetStays() {
    let store = makeStore(system: ["en"])
    store.removeLanguage(.english)
    #expect(store.current.canRead(.english))
  }

  @Test("duplicate system languages collapse")
  func duplicates() {
    #expect(makeStore(system: ["en-US", "en-GB", "zh-TW", "zh-Hant-HK"]).systemReadingLanguages == [.english, .traditionalChinese])
  }
}

private extension LanguageTag {
  static let german = LanguageTag("de")!
}

final class Counter: @unchecked Sendable {
  private let lock = NSLock()
  private var count = 0
  var value: Int { lock.withLock { count } }
  func increment() { lock.withLock { count += 1 } }
}

@Suite("ReadingLanguagesStore entries")
struct ReadingLanguageEntriesTests {
  private func makeStore(system: [String], target: String? = nil) -> ReadingLanguagesStore {
    let defaults = UserDefaults(suiteName: "test.\(UUID().uuidString)")!
    if let target { defaults.set(target, forKey: "preferred_translation_language") }
    return ReadingLanguagesStore(defaults: defaults, learnThreshold: 2, systemLanguages: { system })
  }

  @Test("each language appears once, under its first source, target first")
  @MainActor
  func order() {
    let store = makeStore(system: ["en-US", "fa-IR"], target: "zh-Hant")
    store.addChosenLanguage(.english)
    store.addChosenLanguage(.japanese)
    store.addChosenLanguage(.korean)
    for id in 1...2 { store.recordWrittenMessage("1:\(id)", in: LanguageTag("de")!) }

    let entries = store.entries
    #expect(entries.map(\.language.identifier) == ["zh-Hant", "en", "fa", "ja", "ko", "de"])
    #expect(entries.map(\.source) == [.target, .system, .system, .chosen, .chosen, .learned])
    #expect(entries.map(\.source.isRemovable) == [false, true, true, true, true, true])
  }

  @Test("removing any language but the target makes it unreadable and drops its row")
  func remove() {
    let store = makeStore(system: ["en", "fa"])
    let german = LanguageTag("de")!
    store.addChosenLanguage(german)
    for id in 1...2 { store.recordWrittenMessage("1:\(id)", in: german) }
    store.addChosenLanguage(.korean)

    store.remove(ReadingLanguageEntry(language: german, source: .chosen))
    #expect(!store.current.canRead(german))
    store.remove(ReadingLanguageEntry(language: .korean, source: .chosen))
    #expect(!store.current.canRead(.korean))
    store.remove(ReadingLanguageEntry(language: .persian, source: .system))
    #expect(!store.current.canRead(.persian))
    // The target can't be removed; change it instead.
    store.remove(ReadingLanguageEntry(language: .english, source: .target))
    #expect(store.current.canRead(.english))
    #expect(store.entries.map(\.language) == [.english])
  }

  @Test("common languages are valid and distinct")
  func common() {
    #expect(LanguageTag.common.count == 34)
    #expect(Set(LanguageTag.common).count == LanguageTag.common.count)
  }
}

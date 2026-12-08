import Foundation
import Testing
@testable import InlineTranslation

@Suite("ReadingLanguagesStore")
struct ReadingLanguagesStoreTests {
  private func makeStore(
    system: [String] = ["en-US", "fa-IR"],
    input: [String] = [],
    seed: [String: Any] = [:]
  ) -> ReadingLanguagesStore {
    let defaults = UserDefaults(suiteName: "test.\(UUID().uuidString)")!
    for (key, value) in seed { defaults.set(value, forKey: key) }
    return ReadingLanguagesStore(defaults: defaults, learnThreshold: 3, systemLanguages: { system }, inputLanguages: { input })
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
    let store = ReadingLanguagesStore(defaults: defaults, systemLanguages: { ["en"] }, inputLanguages: { [] })
    store.addChosenLanguage(.arabic)
    #expect(store.current.canRead(.arabic))

    let reopened = ReadingLanguagesStore(defaults: defaults, systemLanguages: { ["en"] }, inputLanguages: { [] })
    #expect(reopened.chosenLanguages == [.arabic])
    reopened.removeChosenLanguage(.arabic)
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

    store.resetLearnedLanguages()
    #expect(!store.current.canRead(.traditionalChinese))
  }

  @Test("the same messages seen after a relaunch don't count twice")
  func learnedAcrossLaunches() {
    let defaults = UserDefaults(suiteName: "test.\(UUID().uuidString)")!
    let first = ReadingLanguagesStore(defaults: defaults, learnThreshold: 3, systemLanguages: { ["en"] }, inputLanguages: { [] })
    first.recordWrittenMessage("1:1", in: .persian)
    first.recordWrittenMessage("1:2", in: .persian)
    let relaunched = ReadingLanguagesStore(defaults: defaults, learnThreshold: 3, systemLanguages: { ["en"] }, inputLanguages: { [] })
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

  @Test("enabled keyboards are readable; non-languages like emoji are skipped")
  @MainActor
  func keyboards() {
    let store = makeStore(system: ["en"], input: ["fa-IR", "emoji", "en-US", "fa"])
    #expect(store.inputReadingLanguages == [.persian, .english])
    #expect(store.current.canRead(.persian))
    #expect(store.current.target == .english)
  }

  @Test("a keyboard change updates the readable set and notifies")
  @MainActor
  func keyboardChange() {
    let keyboards = Box(["en-US"])
    let defaults = UserDefaults(suiteName: "test.\(UUID().uuidString)")!
    let store = ReadingLanguagesStore(defaults: defaults, systemLanguages: { ["en"] }, inputLanguages: { keyboards.value })
    #expect(!store.current.canRead(.persian))

    let notified = Counter()
    let token = NotificationCenter.default.addObserver(
      forName: ReadingLanguagesStore.didChangeNotification, object: store, queue: nil
    ) { _ in notified.increment() }
    defer { NotificationCenter.default.removeObserver(token) }

    store.refreshInputLanguages()  // unchanged
    #expect(notified.value == 0)
    keyboards.value = ["en-US", "fa-IR"]
    store.refreshInputLanguages()
    #expect(notified.value == 1)
    #expect(store.current.canRead(.persian))
  }

  @Test("a forgotten learned language stays forgotten until the user adds it")
  func forgetLearned() {
    let store = makeStore(system: ["en"])
    for id in 1...3 { store.recordWrittenMessage("1:\(id)", in: .german) }
    #expect(store.current.canRead(.german))

    store.forgetLearnedLanguage(.german)
    #expect(!store.current.canRead(.german))
    #expect(store.learnedLanguages.isEmpty)
    // Reopening the chat records the same and newer messages; still not learned.
    for id in 1...6 { store.recordWrittenMessage("1:\(id)", in: .german) }
    #expect(!store.current.canRead(.german))

    store.addChosenLanguage(.german)
    #expect(store.current.canRead(.german))
  }

  @Test("forgetting persists, and a reset starts learning again")
  func forgetPersistsAndReset() {
    let defaults = UserDefaults(suiteName: "test.\(UUID().uuidString)")!
    let first = ReadingLanguagesStore(defaults: defaults, learnThreshold: 3, systemLanguages: { ["en"] }, inputLanguages: { [] })
    for id in 1...3 { first.recordWrittenMessage("1:\(id)", in: .german) }
    first.forgetLearnedLanguage(.german)

    let relaunched = ReadingLanguagesStore(defaults: defaults, learnThreshold: 3, systemLanguages: { ["en"] }, inputLanguages: { [] })
    for id in 4...6 { relaunched.recordWrittenMessage("1:\(id)", in: .german) }
    #expect(!relaunched.current.canRead(.german))

    relaunched.resetLearnedLanguages()
    for id in 4...6 { relaunched.recordWrittenMessage("1:\(id)", in: .german) }
    #expect(relaunched.current.canRead(.german))
  }

  @Test("duplicate system languages collapse")
  func duplicates() {
    #expect(makeStore(system: ["en-US", "en-GB", "zh-TW", "zh-Hant-HK"]).systemReadingLanguages == [.english, .traditionalChinese])
  }
}

private extension LanguageTag {
  static let german = LanguageTag("de")!
}

final class Box<Value>: @unchecked Sendable {
  private let lock = NSLock()
  private var stored: Value
  init(_ value: Value) { stored = value }
  var value: Value {
    get { lock.withLock { stored } }
    set { lock.withLock { stored = newValue } }
  }
}

final class Counter: @unchecked Sendable {
  private let lock = NSLock()
  private var count = 0
  var value: Int { lock.withLock { count } }
  func increment() { lock.withLock { count += 1 } }
}

@Suite("ReadingLanguagesStore entries")
struct ReadingLanguageEntriesTests {
  private func makeStore(system: [String], input: [String] = [], target: String? = nil) -> ReadingLanguagesStore {
    let defaults = UserDefaults(suiteName: "test.\(UUID().uuidString)")!
    if let target { defaults.set(target, forKey: "preferred_translation_language") }
    return ReadingLanguagesStore(defaults: defaults, learnThreshold: 2, systemLanguages: { system }, inputLanguages: { input })
  }

  @Test("each language appears once, under its first source, target first")
  @MainActor
  func order() {
    let store = makeStore(system: ["en-US", "fa-IR"], input: ["fa", "ja"], target: "zh-Hant")
    store.addChosenLanguage(.english)
    store.addChosenLanguage(.korean)
    for id in 1...2 { store.recordWrittenMessage("1:\(id)", in: LanguageTag("de")!) }

    let entries = store.entries
    #expect(entries.map(\.language.identifier) == ["zh-Hant", "en", "fa", "ja", "ko", "de"])
    #expect(entries.map(\.source) == [.target, .system, .system, .keyboard, .chosen, .learned])
    #expect(entries.map(\.source.isRemovable) == [false, false, false, false, true, true])
  }

  @Test("removing an added or learned language makes it unreadable and keeps it gone")
  func remove() {
    let store = makeStore(system: ["en"])
    let german = LanguageTag("de")!
    store.addChosenLanguage(german)
    for id in 1...2 { store.recordWrittenMessage("1:\(id)", in: german) }
    store.addChosenLanguage(.korean)

    store.remove(ReadingLanguageEntry(language: german, source: .chosen))
    #expect(!store.current.canRead(german))
    store.remove(ReadingLanguageEntry(language: .korean, source: .chosen))
    #expect(!store.current.canRead(.korean))
    // System languages can't be removed here.
    store.remove(ReadingLanguageEntry(language: .english, source: .system))
    #expect(store.current.canRead(.english))
  }

  @Test("common languages are valid and distinct")
  func common() {
    #expect(LanguageTag.common.count == 34)
    #expect(Set(LanguageTag.common).count == LanguageTag.common.count)
  }
}

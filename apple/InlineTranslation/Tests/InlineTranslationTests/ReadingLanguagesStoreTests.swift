import Foundation
import Testing
@testable import InlineTranslation

@Suite("ReadingLanguagesStore")
struct ReadingLanguagesStoreTests {
  private func makeStore(system: [String] = ["en-US", "fa-IR"], seed: [String: Any] = [:]) -> ReadingLanguagesStore {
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

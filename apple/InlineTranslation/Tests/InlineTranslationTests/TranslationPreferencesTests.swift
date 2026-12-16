import Foundation
import Testing
@testable import InlineTranslation

@Suite("TranslationPreferencesStore")
struct TranslationPreferencesStoreTests {
  private func makeDefaults() -> UserDefaults {
    UserDefaults(suiteName: "test.\(UUID().uuidString)")!
  }

  @Test("mode defaults to suggest and persists")
  func mode() {
    let defaults = makeDefaults()
    let store = TranslationPreferencesStore(defaults: defaults)
    #expect(store.mode == .suggest)
    store.setMode(.automatic)
    #expect(TranslationPreferencesStore(defaults: defaults).mode == .automatic)
  }

  @Test("an unknown stored mode falls back to suggest")
  func unknownMode() {
    let defaults = makeDefaults()
    defaults.set("sometimes", forKey: "translation.mode")
    #expect(TranslationPreferencesStore(defaults: defaults).mode == .suggest)
  }

  @Test("prompted languages persist, notify once, and reset")
  func prompted() {
    let defaults = makeDefaults()
    let store = TranslationPreferencesStore(defaults: defaults)
    let notified = Counter()
    let token = NotificationCenter.default.addObserver(
      forName: TranslationPreferencesStore.didChangeNotification, object: store, queue: nil
    ) { _ in notified.increment() }
    defer { NotificationCenter.default.removeObserver(token) }

    store.markPrompted(.persian)
    store.markPrompted(.persian)
    #expect(notified.value == 1)
    #expect(TranslationPreferencesStore(defaults: defaults).promptedLanguages == [.persian])

    store.resetPrompts()
    #expect(store.promptedLanguages.isEmpty)
    #expect(TranslationPreferencesStore(defaults: defaults).promptedLanguages.isEmpty)
  }

  @Test("automatically enabled chats persist and the oldest are dropped past the limit")
  func autoEnabled() {
    let defaults = makeDefaults()
    let store = TranslationPreferencesStore(defaults: defaults)
    store.markAutoEnabled(chat: "user_1")
    #expect(TranslationPreferencesStore(defaults: defaults).wasAutoEnabled(chat: "user_1"))
    #expect(!store.wasAutoEnabled(chat: "user_2"))

    for id in 2...TranslationPreferencesStore.autoEnabledLimit + 1 {
      store.markAutoEnabled(chat: "user_\(id)")
    }
    #expect(!store.wasAutoEnabled(chat: "user_1"))
    #expect(store.wasAutoEnabled(chat: "user_2"))
  }
}

@Suite("ChatTranslationSuggestion")
struct ChatTranslationSuggestionTests {
  private let englishReader = ReadingLanguages(target: .english)
  private let persianChat = ChatLanguageAssessment(
    foreignLanguage: .persian, foreignCount: 8, consideredCount: 10, suggestsTranslation: true
  )

  private func action(
    _ assessment: ChatLanguageAssessment? = nil,
    mode: TranslationMode = .suggest,
    isEnabled: Bool = false,
    reading: ReadingLanguages? = nil,
    prompted: Set<LanguageTag> = [],
    dismissed: Bool = false,
    autoEnabled: Bool = false
  ) -> ChatTranslationAction {
    ChatTranslationSuggestion.action(
      for: assessment ?? persianChat,
      context: .init(
        mode: mode,
        isEnabled: isEnabled,
        reading: reading ?? englishReader,
        promptedLanguages: prompted,
        isDismissedInChat: dismissed,
        wasAutoEnabled: autoEnabled
      )
    )
  }

  @Test("suggest mode asks once per language")
  func suggest() {
    #expect(action() == .prompt(.persian))
    #expect(action(prompted: [.persian]) == .none)
    #expect(action(prompted: [.japanese]) == .prompt(.persian))
  }

  @Test("closing the prompt in a chat silences that chat")
  func dismissed() {
    #expect(action(dismissed: true) == .none)
  }

  @Test("automatic mode enables once, then respects the user turning it off")
  func automatic() {
    #expect(action(mode: .automatic) == .enable(.persian))
    #expect(action(mode: .automatic, autoEnabled: true) == .none)
    // Turning translation off in a chat (or closing its prompt) stays respected after switching to automatic.
    #expect(action(mode: .automatic, dismissed: true) == .none)
  }

  @Test("off mode, an enabled chat, a readable language, or a mostly readable chat do nothing")
  func quiet() {
    #expect(action(mode: .off) == .none)
    #expect(action(isEnabled: true) == .none)
    #expect(action(mode: .automatic, isEnabled: true) == .none)
    #expect(action(reading: ReadingLanguages(target: .english, readable: [.persian])) == .none)
    let mixed = ChatLanguageAssessment(foreignLanguage: .persian, foreignCount: 1, consideredCount: 10, suggestsTranslation: false)
    #expect(action(mixed) == .none)
    #expect(action(mixed, mode: .automatic) == .none)
    #expect(action(ChatLanguageAssessment.none) == .none)
  }

  @Test("the toolbar button shows for enabled or foreign chats, never in off mode unless enabled")
  func button() {
    func shows(_ assessment: ChatLanguageAssessment?, mode: TranslationMode = .suggest, isEnabled: Bool = false, reading: ReadingLanguages? = nil) -> Bool {
      ChatTranslationSuggestion.showsButton(
        for: assessment,
        context: .init(mode: mode, isEnabled: isEnabled, reading: reading ?? englishReader)
      )
    }
    #expect(shows(persianChat))
    // Still shown after the one-time prompt was used up.
    #expect(ChatTranslationSuggestion.showsButton(
      for: persianChat,
      context: .init(mode: .suggest, isEnabled: false, reading: englishReader, promptedLanguages: [.persian])
    ))
    #expect(!shows(nil))
    #expect(!shows(ChatLanguageAssessment.none))
    #expect(!shows(persianChat, mode: .off))
    #expect(shows(nil, mode: .off, isEnabled: true))
    #expect(!shows(persianChat, reading: ReadingLanguages(target: .english, readable: [.persian])))
  }

  @Test func dismissingInAChatMovesTheButtonToTheMenu() {
    let dismissed = ChatTranslationSuggestion.Context(
      mode: .suggest, isEnabled: false, reading: englishReader, isDismissedInChat: true
    )
    #expect(!ChatTranslationSuggestion.showsButton(for: persianChat, context: dismissed))
    #expect(!ChatTranslationSuggestion.showsButton(for: persianChat, context: { var c = dismissed; c.mode = .automatic; return c }()))
    // Turning translation back on from the menu brings the button back while it's on.
    #expect(ChatTranslationSuggestion.showsButton(for: persianChat, context: { var c = dismissed; c.isEnabled = true; return c }()))
  }
}

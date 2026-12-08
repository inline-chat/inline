import Foundation
import Synchronization

/// The language messages are translated into, and every language the user reads.
public struct ReadingLanguages: Sendable, Hashable {
  /// Translation target.
  public let target: LanguageTag
  /// Languages that never need translating. Always contains `target`.
  public let readable: Set<LanguageTag>

  public init(target: LanguageTag, readable: Set<LanguageTag> = []) {
    self.target = target
    self.readable = readable.union([target])
  }

  public func canRead(_ language: LanguageTag) -> Bool {
    readable.contains(language)
  }

  /// Whether the user reads any language written in `script`.
  public func readsScript(_ script: WritingScript) -> Bool {
    let script = script == .kana ? .han : script
    return readable.contains { $0.script == script }
  }
}

/// Where the user's languages come from, persisted per device.
///
/// Readable languages are the union of: the translation target, every language in the
/// system's preferred languages, the enabled keyboards' languages, languages the user marked
/// with "I read this", and languages the user writes in (learned after a few confident messages).
public final class ReadingLanguagesStore: @unchecked Sendable {
  public static let shared = ReadingLanguagesStore()

  /// Posted after any change, on the thread that made it. Observe with `queue: .main` for UI.
  public static let didChangeNotification = Notification.Name("InlineTranslation.ReadingLanguagesDidChange")

  /// Messages the user must write in a language before it counts as readable.
  public let learnThreshold: Int

  private let defaults: UserDefaults
  private let systemLanguages: @Sendable () -> [String]
  private let inputLanguages: @MainActor @Sendable () -> [String]
  private let state: Mutex<State>
  /// Set once in init, removed in deinit.
  private nonisolated(unsafe) var observers: [(center: NotificationCenter, token: any NSObjectProtocol)] = []

  private struct State {
    var customTarget: LanguageTag?
    var chosen: Set<LanguageTag>
    /// Distinct messages the user wrote per language, kept only up to the threshold.
    var written: [LanguageTag: Set<String>]
    /// Learned languages the user removed; never learned again unless chosen.
    var ignored: Set<LanguageTag>
    /// Enabled keyboards, read on the main thread.
    var input: [LanguageTag] = []
    var cached: ReadingLanguages?
  }

  // `preferred_translation_language` predates this store; keep reading it so existing choices carry over.
  enum Keys {
    static let customTarget = "preferred_translation_language"
    static let chosen = "translation.readable_languages"
    static let written = "translation.written_language_messages"
    static let ignored = "translation.ignored_learned_languages"
  }

  public init(
    defaults: UserDefaults = .standard,
    learnThreshold: Int = 5,
    systemLanguages: @escaping @Sendable () -> [String] = { Locale.preferredLanguages },
    inputLanguages: @escaping @MainActor @Sendable () -> [String] = { InputLanguages.current() }
  ) {
    self.defaults = defaults
    self.learnThreshold = learnThreshold
    self.systemLanguages = systemLanguages
    self.inputLanguages = inputLanguages
    let customTarget = defaults.string(forKey: Keys.customTarget).flatMap(LanguageTag.init)
    let chosen = Set((defaults.stringArray(forKey: Keys.chosen) ?? []).compactMap(LanguageTag.init))
    var written: [LanguageTag: Set<String>] = [:]
    for (code, ids) in (defaults.dictionary(forKey: Keys.written) as? [String: [String]]) ?? [:] {
      if let tag = LanguageTag(code) { written[tag, default: []].formUnion(ids) }
    }
    let ignored = Set((defaults.stringArray(forKey: Keys.ignored) ?? []).compactMap(LanguageTag.init))
    state = Mutex(State(customTarget: customTarget, chosen: chosen, written: written, ignored: ignored))
    // System languages and keyboards can change while the app runs.
    let locale = NotificationCenter.default.addObserver(
      forName: NSLocale.currentLocaleDidChangeNotification, object: nil, queue: nil
    ) { [weak self] _ in
      self?.state.withLock { $0.cached = nil }
      self?.notify()
    }
    var tokens: [(center: NotificationCenter, token: any NSObjectProtocol)] = [(NotificationCenter.default, locale)]
    for (center, name) in InputLanguages.changeNotifications {
      let token = center.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
        MainActor.assumeIsolated { self?.refreshInputLanguages() }
      }
      tokens.append((center, token))
    }
    observers = tokens
    if Thread.isMainThread {
      MainActor.assumeIsolated { refreshInputLanguages() }
    } else {
      Task { @MainActor [weak self] in self?.refreshInputLanguages() }
    }
  }

  deinit {
    for observer in observers {
      observer.center.removeObserver(observer.token)
    }
  }

  /// The current languages. Cheap: cached until something changes.
  public var current: ReadingLanguages {
    state.withLock { state in
      if let cached = state.cached { return cached }
      let value = compute(state)
      state.cached = value
      return value
    }
  }

  /// The target the user picked, if any; otherwise the first system language is used.
  public var customTarget: LanguageTag? {
    state.withLock(\.customTarget)
  }

  /// Languages the user marked as readable.
  public var chosenLanguages: Set<LanguageTag> {
    state.withLock(\.chosen)
  }

  /// Languages learned from what the user writes.
  public var learnedLanguages: Set<LanguageTag> {
    state.withLock { learned(in: $0) }
  }

  /// Languages of the enabled keyboards, normalized, in order.
  public var inputReadingLanguages: [LanguageTag] {
    state.withLock(\.input)
  }

  /// Languages from the system settings, normalized, in order.
  public var systemReadingLanguages: [LanguageTag] {
    var seen = Set<LanguageTag>()
    return systemLanguages().compactMap(LanguageTag.init).filter { seen.insert($0).inserted }
  }

  public func setCustomTarget(_ language: LanguageTag?) {
    update { $0.customTarget = language } persist: { defaults, state in
      defaults.set(state.customTarget?.identifier, forKey: Keys.customTarget)
    }
  }

  /// "I read this language."
  public func addChosenLanguage(_ language: LanguageTag) {
    update {
      $0.chosen.insert(language)
      $0.ignored.remove(language)
    } persist: { defaults, state in
      defaults.set(state.chosen.map(\.identifier).sorted(), forKey: Keys.chosen)
      defaults.set(state.ignored.map(\.identifier).sorted(), forKey: Keys.ignored)
    }
  }

  public func removeChosenLanguage(_ language: LanguageTag) {
    update { $0.chosen.remove(language) } persist: { defaults, state in
      defaults.set(state.chosen.map(\.identifier).sorted(), forKey: Keys.chosen)
    }
  }

  /// Counts a confident message the user wrote. Repeats of the same `messageID` count once,
  /// across launches, so reopening a chat never inflates the count.
  public func recordWrittenMessage(_ messageID: String, in language: LanguageTag) {
    enum Change { case none, counted, learned }
    let change = state.withLock { state -> Change in
      guard !state.ignored.contains(language) else { return .none }
      var ids = state.written[language, default: []]
      guard ids.count < learnThreshold, ids.insert(messageID).inserted else { return .none }
      state.written[language] = ids
      guard ids.count == learnThreshold else { return .counted }
      state.cached = nil
      return .learned
    }
    guard change != .none else { return }
    persistWritten()
    // Only a newly learned language changes what the user reads.
    if change == .learned { notify() }
  }

  /// Re-reads the enabled keyboards. Runs on its own when they change.
  @MainActor
  public func refreshInputLanguages() {
    var seen = Set<LanguageTag>()
    let input = inputLanguages().filter(InputLanguages.isLanguage).compactMap(LanguageTag.init).filter { seen.insert($0).inserted }
    let changed = state.withLock { state -> Bool in
      guard state.input != input else { return false }
      state.input = input
      state.cached = nil
      return true
    }
    if changed { notify() }
  }

  /// Stops treating a learned language as readable. It isn't learned again unless the user
  /// adds it with "I read this".
  public func forgetLearnedLanguage(_ language: LanguageTag) {
    update {
      $0.written[language] = nil
      $0.ignored.insert(language)
    } persist: { [self] defaults, state in
      persistWritten()
      defaults.set(state.ignored.map(\.identifier).sorted(), forKey: Keys.ignored)
    }
  }

  /// Forgets learned languages and starts learning again (chosen ones stay).
  public func resetLearnedLanguages() {
    update {
      $0.written = [:]
      $0.ignored = []
    } persist: { defaults, _ in
      defaults.removeObject(forKey: Keys.written)
      defaults.removeObject(forKey: Keys.ignored)
    }
  }

  // MARK: - Private

  private func compute(_ state: State) -> ReadingLanguages {
    let system = systemReadingLanguages
    let target = state.customTarget ?? system.first ?? .english
    let learned = learned(in: state)
    return ReadingLanguages(target: target, readable: Set(system).union(state.input).union(state.chosen).union(learned))
  }

  private func learned(in state: State) -> Set<LanguageTag> {
    Set(state.written.filter { $0.value.count >= learnThreshold }.keys).subtracting(state.ignored)
  }

  private func update(_ change: (inout State) -> Void, persist: (UserDefaults, State) -> Void) {
    let snapshot = state.withLock { state -> State in
      change(&state)
      state.cached = nil
      return state
    }
    persist(defaults, snapshot)
    notify()
  }

  private func persistWritten() {
    let written = state.withLock { $0.written }
    defaults.set(Dictionary(uniqueKeysWithValues: written.map { ($0.key.identifier, $0.value.sorted()) }), forKey: Keys.written)
  }

  private func notify() {
    NotificationCenter.default.post(name: Self.didChangeNotification, object: self)
  }
}

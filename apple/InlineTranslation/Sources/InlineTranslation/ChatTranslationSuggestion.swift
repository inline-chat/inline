/// What to do for a chat after assessing its languages.
public enum ChatTranslationAction: Sendable, Hashable {
  case none
  /// Ask once whether to translate messages in this language.
  case prompt(LanguageTag)
  /// Turn translation on (automatic mode).
  case enable(LanguageTag)
}

/// The one place that decides between asking, translating on its own, and staying quiet.
public enum ChatTranslationSuggestion {
  public struct Context: Sendable {
    public var mode: TranslationMode
    public var isEnabled: Bool
    public var reading: ReadingLanguages
    public var promptedLanguages: Set<LanguageTag>
    /// The user closed the prompt or turned translation off in this chat.
    public var isDismissedInChat: Bool
    /// Automatic mode already turned this chat on once; the user may have turned it off since.
    public var wasAutoEnabled: Bool

    public init(
      mode: TranslationMode,
      isEnabled: Bool,
      reading: ReadingLanguages,
      promptedLanguages: Set<LanguageTag> = [],
      isDismissedInChat: Bool = false,
      wasAutoEnabled: Bool = false
    ) {
      self.mode = mode
      self.isEnabled = isEnabled
      self.reading = reading
      self.promptedLanguages = promptedLanguages
      self.isDismissedInChat = isDismissedInChat
      self.wasAutoEnabled = wasAutoEnabled
    }
  }

  public static func action(for assessment: ChatLanguageAssessment, context: Context) -> ChatTranslationAction {
    guard !context.isEnabled,
          assessment.suggestsTranslation,
          let language = assessment.foreignLanguage,
          // "I read X" may have arrived after the assessment.
          !context.reading.canRead(language)
    else { return .none }

    switch context.mode {
      case .off:
        return .none
      case .automatic:
        // Once on, or once the user turned it off here, it's the user's call.
        return context.wasAutoEnabled || context.isDismissedInChat ? .none : .enable(language)
      case .suggest:
        guard !context.isDismissedInChat, !context.promptedLanguages.contains(language) else { return .none }
        return .prompt(language)
    }
  }

  /// Whether the chat's translate button belongs in the toolbar rather than only the chat menu.
  /// Once the user dismissed translation in a chat, the button leaves it; the menu keeps the action.
  public static func showsButton(for assessment: ChatLanguageAssessment?, context: Context) -> Bool {
    if context.isEnabled { return true }
    guard context.mode != .off,
          !context.isDismissedInChat,
          let assessment,
          assessment.suggestsTranslation,
          let language = assessment.foreignLanguage
    else { return false }
    return !context.reading.canRead(language)
  }
}

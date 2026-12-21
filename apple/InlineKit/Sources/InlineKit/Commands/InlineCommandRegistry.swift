import Foundation

public enum InlineCommandAction: Hashable, Sendable {
  case collapseHistory
  case createSubthread
  case renameThread
}

public struct InlineCommandDefinition: Identifiable, Hashable, Sendable {
  public let command: String
  public let description: String
  public let action: InlineCommandAction
  /// Commands with a hint take an argument (`/rename New title`); the rest reject one.
  public let argsHint: ComposeCommandArgsHint?

  public var id: String { command }

  public init(
    command: String,
    description: String,
    action: InlineCommandAction,
    argsHint: ComposeCommandArgsHint? = nil
  ) {
    self.command = command
    self.description = description
    self.action = action
    self.argsHint = argsHint
  }
}

/// An app command typed in compose, with whatever followed its name.
public struct InlineCommandInvocation: Hashable, Sendable {
  public let action: InlineCommandAction
  /// Trimmed text after the command; empty when there is none.
  public let argument: String
}

/// The argument placeholder a command shows after its name, as bots publish it in
/// `BotCommand.args_hint`. A hint that starts with `<` is required, anything else is optional.
public struct ComposeCommandArgsHint: Hashable, Sendable {
  public let text: String

  public init?(_ raw: String?) {
    let text = (raw ?? "").split(whereSeparator: \.isWhitespace).joined(separator: " ")
    guard !text.isEmpty else { return nil }
    self.text = text
  }

  /// `<instruction>`: sending the bare command can't work, so compose asks for it instead.
  public var isRequired: Bool { text.hasPrefix("<") }

  /// What compose draws after the caret: a single `<name>` or `[name]` loses its brackets, and
  /// richer usage (`[model] [--provider name]`) stays as the bot wrote it.
  public var placeholder: String {
    guard let first = text.first, let last = text.last,
          (first == "<" && last == ">") || (first == "[" && last == "]")
    else { return text }
    let inner = text.dropFirst().dropLast()
    guard !inner.isEmpty, !inner.contains(where: { "<>[]".contains($0) }) else { return text }
    return String(inner)
  }
}

/// The single semantic boundary for app-owned slash commands. UI surfaces ask this registry what
/// to present and what local action to run; they never turn an app command into outgoing chat text.
public enum InlineCommandRegistry {
  public static let commands: [InlineCommandDefinition] = [
    InlineCommandDefinition(
      command: "rename",
      description: String(localized: "Rename this thread."),
      action: .renameThread,
      argsHint: ComposeCommandArgsHint("[title]")
    ),
    InlineCommandDefinition(
      command: "clear",
      description: String(localized: "Collapse history for you — nothing is deleted."),
      action: .collapseHistory
    ),
    InlineCommandDefinition(
      command: "thread",
      description: String(localized: "Create and open a subthread."),
      action: .createSubthread
    ),
  ]

  /// App commands that can run in `peer`. Only threads can be renamed, so DMs don't offer `/rename`.
  public static func commands(for peer: Peer?) -> [InlineCommandDefinition] {
    guard let peer, peer.asThreadId() == nil else { return commands }
    return commands.filter { $0.action != .renameThread }
  }

  public static func action(forStandaloneText text: String) -> InlineCommandAction? {
    invocation(forStandaloneText: text).flatMap { $0.argument.isEmpty ? $0.action : nil }
  }

  /// The app command `text` runs, if it is one: `/clear`, or `/rename New title` for commands that
  /// take an argument. Anything after a command without an argument hint makes it ordinary text.
  public static func invocation(forStandaloneText text: String) -> InlineCommandInvocation? {
    guard let parsed = ComposeLeadingCommand(text), parsed.bot == nil,
          let command = commands.first(where: { $0.command == parsed.name })
    else { return nil }
    guard parsed.argument.isEmpty || command.argsHint != nil else { return nil }
    return InlineCommandInvocation(action: command.action, argument: parsed.argument)
  }

  /// Whether compose holding `text` may run `action`: the typed command itself, or the bare
  /// `/partial` query the picker was opened from.
  public static func canRun(_ action: InlineCommandAction, fromText text: String) -> Bool {
    if invocation(forStandaloneText: text)?.action == action { return true }
    guard let command = ComposeLeadingCommand(text) else { return false }
    return command.argument.isEmpty
  }

  public static func command(named name: String) -> InlineCommandDefinition? {
    commands.first { $0.command == name.lowercased() }
  }
}

/// A slash command at the very start of compose text: `/name`, `/name@bot`, and what follows.
public struct ComposeLeadingCommand: Hashable, Sendable {
  /// Lowercased command name without the slash.
  public let name: String
  /// Lowercased bot target after `@`, if any.
  public let bot: String?
  /// Trimmed text after the command.
  public let argument: String
  /// Whether whitespace follows the command, so the caret has left the name.
  public let hasTrailingSpace: Bool

  public init?(_ text: String) {
    let trimmedLeading = text.drop(while: { $0.isWhitespace })
    guard trimmedLeading.first == "/" else { return nil }
    let token = trimmedLeading.dropFirst().prefix(while: { !$0.isWhitespace })
    guard !token.isEmpty else { return nil }
    let rest = trimmedLeading.dropFirst(token.count + 1)
    let lowered = token.lowercased()
    if let at = lowered.firstIndex(of: "@") {
      name = String(lowered[..<at])
      bot = String(lowered[lowered.index(after: at)...])
    } else {
      name = lowered
      bot = nil
    }
    guard !name.isEmpty else { return nil }
    argument = rest.trimmingCharacters(in: .whitespacesAndNewlines)
    hasTrailingSpace = rest.first?.isWhitespace == true
  }
}

/// One shared availability rule for opening the slash-command picker from Compose.
/// Reply context is intentionally absent: commands can target a replied-to message.
public enum ComposeCommandLaunchState: Equatable, Sendable {
  case empty
  case text
  case blocked

  public init(
    text: String,
    isEditing: Bool,
    isForwarding: Bool,
    hasAttachments: Bool,
    hasPendingAttachments: Bool,
    isVoiceActive: Bool
  ) {
    if isEditing || isForwarding || hasAttachments || hasPendingAttachments || isVoiceActive {
      self = .blocked
    } else if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      self = .empty
    } else {
      self = .text
    }
  }

  public var isEnabled: Bool {
    self != .blocked
  }
}

public enum ComposeCommandSuggestion: Identifiable, Hashable, Sendable {
  case bot(PeerBotCommandSuggestion)
  case inline(InlineCommandDefinition)

  public var id: String {
    switch self {
    case let .bot(command): "bot-\(command.id)"
    case let .inline(command): "inline-\(command.id)"
    }
  }

  public var argsHint: ComposeCommandArgsHint? {
    switch self {
    case let .bot(command): command.argsHint
    case let .inline(command): command.argsHint
    }
  }

  /// Commands that take arguments go into compose on Return so they can be filled in; the rest
  /// send (or run) straight away.
  public var insertsOnSelection: Bool { argsHint != nil }
}

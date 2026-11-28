import Foundation
import InlineProtocol
import Testing

@testable import InlineKit

@Suite("Compose command argument hints")
struct ComposeCommandArgsHintTests {
  @Test("a leading < marks a required argument, and single tokens lose their brackets")
  func parsesHints() throws {
    #expect(ComposeCommandArgsHint(nil) == nil)
    #expect(ComposeCommandArgsHint("  \n") == nil)

    let required = try #require(ComposeCommandArgsHint(" <instruction> "))
    #expect(required.isRequired)
    #expect(required.placeholder == "instruction")

    let optional = try #require(ComposeCommandArgsHint("[model]"))
    #expect(!optional.isRequired)
    #expect(optional.placeholder == "model")

    let usage = try #require(ComposeCommandArgsHint("[model]  [--provider name]"))
    #expect(usage.text == "[model] [--provider name]")
    #expect(usage.placeholder == "[model] [--provider name]")
  }

  @Test("leading commands split name, bot, and argument")
  func parsesLeadingCommand() throws {
    let command = try #require(ComposeLeadingCommand("  /Queue@Claude  ship it \n"))
    #expect(command.name == "queue")
    #expect(command.bot == "claude")
    #expect(command.argument == "ship it")
    #expect(command.hasTrailingSpace)

    #expect(ComposeLeadingCommand("/queue")?.hasTrailingSpace == false)
    #expect(ComposeLeadingCommand("hello /queue") == nil)
    #expect(ComposeLeadingCommand("/") == nil)
    #expect(ComposeLeadingCommand("/@bot") == nil)
  }

  @Test("only commands with a hint take arguments")
  func appCommandInvocations() {
    #expect(InlineCommandRegistry.invocation(forStandaloneText: "/rename  Launch plan ")
      == InlineCommandInvocation(action: .renameThread, argument: "Launch plan"))
    #expect(InlineCommandRegistry.invocation(forStandaloneText: "/clear")?.action == .collapseHistory)
    #expect(InlineCommandRegistry.invocation(forStandaloneText: "/clear everything") == nil)
    #expect(InlineCommandRegistry.invocation(forStandaloneText: "/rename@bot title") == nil)
    #expect(InlineCommandRegistry.action(forStandaloneText: "/rename title") == nil)
    #expect(InlineCommandRegistry.action(forStandaloneText: " /rename ") == .renameThread)

    // The picker runs a command while compose still holds the partial query.
    #expect(InlineCommandRegistry.canRun(.collapseHistory, fromText: "/cl"))
    #expect(InlineCommandRegistry.canRun(.renameThread, fromText: "/rename Launch"))
    #expect(!InlineCommandRegistry.canRun(.collapseHistory, fromText: "/clear everything"))
    #expect(!InlineCommandRegistry.canRun(.collapseHistory, fromText: "hello"))
  }

  @Test("suggestions insert on Return only when they take arguments")
  func selectionBehavior() {
    let queue = Self.command("queue", hint: "<instruction>")
    let status = Self.command("status", hint: nil)
    #expect(ComposeCommandSuggestion.bot(queue).insertsOnSelection)
    #expect(!ComposeCommandSuggestion.bot(status).insertsOnSelection)
    let rename = InlineCommandRegistry.command(named: "rename")!
    let clear = InlineCommandRegistry.command(named: "clear")!
    #expect(ComposeCommandSuggestion.inline(rename).insertsOnSelection)
    #expect(!ComposeCommandSuggestion.inline(clear).insertsOnSelection)
    #expect(Self.command("ambiguous", hint: "[x]").markedAmbiguous().argsHint?.text == "[x]")
  }

  @MainActor
  @Test("compose finds pending and missing hints from the peer's catalog")
  func viewModelLookups() async {
    let viewModel = PeerBotCommandsViewModel(
      peer: .thread(id: 100),
      fetcher: { _ in
        [
          Self.group(botId: 1, username: "claude", commands: [
            ("queue", "Queue work", "<instruction>"),
            ("model", "Choose the model", "[model]"),
            ("status", "Show status", nil),
          ]),
          Self.group(botId: 2, username: "codex", commands: [
            ("queue", "Queue work", "<task>"),
          ]),
        ]
      },
      userInfoResolver: { _, user in UserInfo(user: User(from: user)) },
      store: PeerBotCommandsStore()
    )
    await viewModel.ensureLoaded()

    #expect(viewModel.pendingArgsHint(in: "/queue ")?.text == "<instruction>")
    #expect(viewModel.pendingArgsHint(in: "/queue@codex ")?.text == "<task>")
    #expect(viewModel.pendingArgsHint(in: "/queue") == nil)
    #expect(viewModel.pendingArgsHint(in: "/queue now") == nil)
    #expect(viewModel.pendingArgsHint(in: "/status ") == nil)
    #expect(viewModel.pendingArgsHint(in: "/rename ")?.text == "[title]")

    #expect(viewModel.missingRequiredArgsHint(in: "/queue")?.text == "<instruction>")
    #expect(viewModel.missingRequiredArgsHint(in: " /queue \n")?.text == "<instruction>")
    #expect(viewModel.missingRequiredArgsHint(in: "/queue ship it") == nil)
    #expect(viewModel.missingRequiredArgsHint(in: "/model") == nil)
    #expect(viewModel.missingRequiredArgsHint(in: "/unknown") == nil)
  }

  @MainActor
  @Test("message taps look up whether a command takes arguments")
  func messageTapLookup() {
    let peer = Peer.thread(id: 300)
    let store = PeerBotCommandsStore()
    store.store([
      Self.group(botId: 7, username: "claude", commands: [
        ("queue", "Queue work", "<instruction>"),
        ("status", "Show status", nil),
      ]),
    ], for: peer, at: Date())

    #expect(store.commandTakesArguments("/queue", peer: peer))
    #expect(store.commandTakesArguments("/queue@claude", peer: peer))
    #expect(!store.commandTakesArguments("/queue@codex", peer: peer))
    #expect(!store.commandTakesArguments("/status", peer: peer))
    #expect(!store.commandTakesArguments("/queue now", peer: peer))
    #expect(!store.commandTakesArguments("/queue", peer: .thread(id: 301)))
  }

  private static func command(_ name: String, hint: String?) -> PeerBotCommandSuggestion {
    var user = InlineProtocol.User()
    user.id = 1
    user.username = "claude"
    return PeerBotCommandSuggestion(
      command: name,
      description: name,
      normalizedCommand: name,
      botId: 1,
      botUsername: "claude",
      botDisplayName: "Claude",
      botUserInfo: UserInfo(user: User(from: user)),
      isAmbiguous: false,
      argsHint: ComposeCommandArgsHint(hint)
    )
  }

  private nonisolated static func group(
    botId: Int64,
    username: String,
    commands: [(String, String, String?)]
  ) -> PeerBotCommands {
    var bot = InlineProtocol.User()
    bot.id = botId
    bot.username = username
    bot.firstName = username.capitalized
    var group = PeerBotCommands()
    group.bot = bot
    group.commands = commands.map { command, description, hint in
      var item = BotCommand()
      item.command = command
      item.description_p = description
      if let hint { item.argsHint = hint }
      return item
    }
    return group
  }
}

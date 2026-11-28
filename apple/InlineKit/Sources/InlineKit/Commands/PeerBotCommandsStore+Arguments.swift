import Foundation

public extension PeerBotCommandsStore {
  /// Whether the cached catalog for `peer` says `command` (`/queue`, `/queue@bot`) takes arguments.
  /// A message tap on such a command fills compose instead of sending it bare, which could only get
  /// the bot's usage back. Unknown commands, or ones already carrying text, send as before.
  func commandTakesArguments(_ command: String, peer: Peer) -> Bool {
    guard let parsed = ComposeLeadingCommand(command), parsed.argument.isEmpty,
          let groups = entry(for: peer)?.groups
    else { return false }
    for group in groups {
      if let bot = parsed.bot, group.bot.username.lowercased() != bot { continue }
      guard let item = group.commands.first(where: { $0.command.lowercased() == parsed.name }) else { continue }
      return item.hasArgsHint && ComposeCommandArgsHint(item.argsHint) != nil
    }
    return false
  }
}

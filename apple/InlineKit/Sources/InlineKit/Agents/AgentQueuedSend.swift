import Auth
import Foundation
import InlineProtocol

/// "Send after this turn": the message goes out as the agent's own `/queue`,
/// so the agent takes it once it is done with what it works on.
public enum AgentQueuedSend {
  private static let command = "/queue"

  /// The agent a message in this chat can wait for. None while nobody works,
  /// none with two at work, as the person would have to say which, and none
  /// that this person may not send into its turn or that isn't known to have
  /// `/queue`: Inline refuses a command its bot doesn't have. Rights that
  /// aren't loaded yet count as given; the bridge decides.
  @MainActor
  public static func agent(
    in peer: Peer,
    store: AgentWorkStateStore = .shared,
    access: (Int64) -> AgentGrantAccess? = { AgentGrantStore.shared.access(botUserID: $0) },
    commands: PeerBotCommandsStore = .shared
  ) -> Int64? {
    guard let agent = agentAtWork(in: peer, store: store),
          access(agent)?.satisfies(.steer) ?? true,
          commands.offers(String(command.dropFirst()), from: agent, in: peer)
    else { return nil }
    return agent
  }

  @MainActor
  private static func agentAtWork(in peer: Peer, store: AgentWorkStateStore) -> Int64? {
    let atWork = store.states(peer: peer).filter { state in
      switch state.runState {
      case .working, .waiting(.approval), .waiting(.question), .waiting(.dialog): true
      default: false
      }
    }
    return atWork.count == 1 ? atWork[0].key.botUserID : nil
  }

  /// Calls `then` once `agent(in:)` can answer: at once when nobody works or the commands of the
  /// agent at work are here, otherwise after they were fetched.
  @MainActor
  public static func whenKnown(
    in peer: Peer,
    store: AgentWorkStateStore = .shared,
    commands: PeerBotCommandsStore = .shared,
    load: @escaping @MainActor (Peer) async -> Void = { await PeerBotCommandsViewModel(peer: $0).refresh() },
    then: @escaping @MainActor () -> Void
  ) {
    guard let agent = agentAtWork(in: peer, store: store), !commands.knows(agent, in: peer) else { return then() }
    Task {
      await load(peer)
      then()
    }
  }

  /// The menu item, by the agent's name.
  @MainActor
  public static func title(for agent: Int64) -> String {
    let name = ObjectCache.shared.getCachedUser(id: agent)?.user.firstName
    return name.map { String(localized: "Send after \($0)’s turn") } ?? String(localized: "Send after this turn")
  }

  /// Whether this message can wait: it has words, isn't a command, and a plain
  /// Send would not go to somebody else, by the names it starts with or as a
  /// reply to `author`.
  public static func canWait(
    _ text: String,
    entities: MessageEntities,
    replyTo author: Int64? = nil,
    for agent: Int64,
    viewer: Int64? = Auth.shared.getCurrentUserId()
  ) -> Bool {
    guard author == nil || author == agent || author == viewer else { return false }
    var rest = text.utf16.startIndex
    // The names it starts with, read as the bridge reads them.
    for entity in entities.entities.sorted(by: { $0.offset < $1.offset }) {
      let start = String.Index(utf16Offset: Int(entity.offset), in: text)
      guard start >= rest, text[rest ..< start].allSatisfy({ $0.isWhitespace || ",:;&".contains($0) }) else { break }
      switch entity.entity {
      case let .mention(mention)? where mention.userID == agent: break
      case .mention?, .groupMention?: return false
      default: continue
      }
      rest = text.utf16.index(start, offsetBy: Int(entity.length), limitedBy: text.endIndex) ?? text.endIndex
    }
    let words = text[rest...].trimmingCharacters(in: .whitespacesAndNewlines)
    return !words.isEmpty && ComposeLeadingCommand(words) == nil
  }

  /// The message with the command in front, everything in it moved along. As it is when it waits for nobody.
  public static func message(
    _ text: String,
    entities: MessageEntities,
    for agent: Int64?
  ) -> (text: String, entities: MessageEntities) {
    guard let agent else { return (text, entities) }
    let length = Int64(command.utf16.count)
    var entities = entities
    for index in entities.entities.indices { entities.entities[index].offset += length + 1 }
    entities.entities.insert(.with {
      $0.type = .botCommand
      $0.length = length
      $0.botCommand = .with { $0.botUserID = agent }
    }, at: 0)
    return ("\(command) \(text)", entities)
  }
}

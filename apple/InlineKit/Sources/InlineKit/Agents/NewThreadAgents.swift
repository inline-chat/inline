import Combine
import Foundation

/// The agents a new thread's first message goes to, besides the one the thread is made with. They show their own
/// usual model; it can be changed once the thread is there.
@MainActor
public final class NewThreadAgents: ObservableObject {
  public struct Agent: Identifiable, Equatable {
    public let userInfo: UserInfo
    public let modelTitle: String
    public let reasoningTitle: String?

    public var id: Int64 { userInfo.id }
  }

  @Published public private(set) var others: [Agent] = []

  private var botUserIDs: [Int64] = []
  private var asked: Set<Int64> = []

  public init() {}

  /// The bots a new thread's first message is for, as in an open chat. `knownBotUserIDs` are bots the caller lists
  /// that this device may not have saved yet.
  public static func addressed(_ names: AgentComposeNames, knownBotUserIDs: Set<Int64>) -> [Int64] {
    let users = ObjectCache.shared.get(names.all.map { .user($0) })
    return AgentComposeRule.addressedBotUserIDs(
      names: names,
      replyToUserID: nil,
      followingBotUserIDs: [],
      isBot: { knownBotUserIDs.contains($0) || users.user($0)?.user.bot == true }
    )
  }

  /// Whether the person owns this bot. Only its owner can make a thread with its model and folder.
  public static func isOwned(_ botUserID: Int64) -> Bool {
    AgentGrantStore.shared.access(botUserID: botUserID)?.isOwner == true
  }

  public func update(_ botUserIDs: [Int64]) {
    guard botUserIDs != self.botUserIDs else { return }
    self.botUserIDs = botUserIDs
    show()
    for id in botUserIDs where asked.insert(id).inserted {
      Task { [weak self] in
        if (try? await AgentConfigurationCatalogStore.shared.refresh(botUserID: id)) != nil {
          self?.show()
        } else {
          // Asked again when the names next change.
          self?.asked.remove(id)
        }
      }
    }
  }

  private func show() {
    let next = botUserIDs.compactMap { id -> Agent? in
      guard AgentGrantStore.shared.access(botUserID: id)?.canMessage != false,
            let userInfo = ObjectCache.shared.getCachedUser(id: id),
            let catalog = AgentConfigurationCatalogStore.shared.cachedSnapshot(botUserID: id),
            let modelTitle = catalog.modelTitle(forModelID: catalog.defaultModelID)
      else { return nil }
      let reasoningID = catalog.defaultReasoningEffortID(forModelID: catalog.defaultModelID)
      return Agent(
        userInfo: userInfo,
        modelTitle: modelTitle,
        reasoningTitle: catalog.reasoning?.first { $0.id == reasoningID }?.label
      )
    }
    if others != next { others = next }
  }
}

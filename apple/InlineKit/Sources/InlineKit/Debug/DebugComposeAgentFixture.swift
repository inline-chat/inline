#if DEBUG
import Foundation
import GRDB
import InlineProtocol

/// Debug builds only: makes `DebugChatFixture`'s thread an Agent thread, so
/// the production Compose shows its agent card signed out. The Agent's
/// catalog is cached locally (the network refresh fails quietly), and
/// `working` adds a running turn for the Stop capsule.
public extension DebugChatFixture {
  static let composeAgentBotUserID: Int64 = 20

  func seedComposeAgent(working: Bool) throws {
    let botUserID = Self.composeAgentBotUserID
    let context = InlineProtocol.AgentThreadContext.with {
      // No model or reasoning picked, so Compose names the harness's own.
      $0.botUserID = botUserID
    }
    let catalog = InlineProtocol.AgentConfigurationCatalog.with {
      $0.projects = .with {
        $0.options = [
          .with { $0.id = "inline"; $0.label = "inline"; $0.description_p = "~/dev/inline" },
          .with { $0.id = "secret-sauce"; $0.label = "secret-sauce"; $0.description_p = "~/dev/secret-sauce" },
        ]
        $0.defaultProjectID = "inline"
      }
      $0.reasoning = .with {
        $0.options = [
          .with { $0.id = "low"; $0.label = "Low" },
          .with { $0.id = "medium"; $0.label = "Medium" },
          .with { $0.id = "high"; $0.label = "High" },
          .with { $0.id = "max"; $0.label = "Max" },
        ]
      }
      $0.models = .with {
        $0.options = [
          .with {
            // As the bridge lists Claude's: the default is a real model, and
            // only its own effort is known.
            $0.id = "opus"; $0.label = "Opus 5.6"; $0.description_p = "For complex work and everyday tasks"
            $0.defaultReasoningEffortID = "medium"
          },
          .with {
            $0.id = "claude-opus-5-5"; $0.label = "Opus 5.5"
            $0.description_p = "For complex work and everyday tasks"
          },
          .with {
            $0.id = "sonnet"; $0.label = "Sonnet 5.6"; $0.description_p = "Most efficient for simpler tasks"
          },
          .with {
            $0.id = "haiku"; $0.label = "Haiku 5.5"; $0.description_p = "Fastest for quick answers"
            $0.reasoningEffortIds = ["low", "medium"]
          },
        ]
        $0.defaultModelID = "opus"
      }
    }
    let payload = try catalog.serializedData()
    let contextData = try context.serializedData()
    let chatId = chatId
    try database.dbWriter.write { db in
      if try User.fetchOne(db, id: botUserID) == nil {
        var bot = User(id: botUserID, email: nil, firstName: "Dena's Claude", lastName: nil)
        bot.bot = true
        try bot.insert(db)
      }
      try Chat.filter(id: chatId).updateAll(db, Chat.Columns.agentContext.set(to: contextData))
      try StoredAgentConfigurationCatalog(botUserId: botUserID, payload: payload, fetchedAt: Date()).save(db)
    }
    guard working else { return }
    AgentWorkStateStore.shared.apply(AgentWorkState(
      key: .init(peer: peer, botUserID: botUserID),
      sessionID: 9_001,
      runState: .working,
      startedAt: Date().addingTimeInterval(-27),
      updatedAt: Date(),
      revision: 1
    ))
  }
}
#endif

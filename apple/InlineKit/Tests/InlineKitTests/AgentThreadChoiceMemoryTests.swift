import Foundation
import InlineProtocol
import Testing

@testable import InlineKit

@Suite("Agent thread choice memory")
struct AgentThreadChoiceMemoryTests {
  private func defaults() -> UserDefaults {
    let name = "AgentThreadChoiceMemoryTests.\(UUID().uuidString)"
    let defaults = UserDefaults(suiteName: name)!
    defaults.removePersistentDomain(forName: name)
    return defaults
  }

  @Test("a new thread's preset carries the person's last choices")
  func newThreadContext() {
    let defaults = defaults()
    let memory = AgentThreadChoiceMemory(userID: 1, defaults: defaults)
    memory.save(
      AgentThreadChoices(projectID: "inline", modelID: "opus", reasoningID: "high"),
      botUserID: 7,
      agentID: nil
    )

    let context = memory.context(botUserID: 7)
    #expect(context.botUserID == 7)
    #expect(!context.hasAgentID)
    #expect(context.configuration.projectID == "inline")
    #expect(context.configuration.modelID == "opus")
    #expect(context.configuration.reasoningEffortID == "high")
  }

  @Test("choices are kept per account and per Agent")
  func scoped() {
    let defaults = defaults()
    AgentThreadChoiceMemory(userID: 1, defaults: defaults)
      .save(AgentThreadChoices(modelID: "opus"), botUserID: 7, agentID: nil)

    #expect(AgentThreadChoiceMemory(userID: 2, defaults: defaults).choices(botUserID: 7, agentID: nil).isEmpty)
    #expect(AgentThreadChoiceMemory(userID: 1, defaults: defaults).choices(botUserID: 8, agentID: nil).isEmpty)
    #expect(AgentThreadChoiceMemory(userID: 1, defaults: defaults).choices(botUserID: 7, agentID: 3).isEmpty)
  }

  @Test("picking the defaults is remembered and sends no configuration")
  func defaultsStick() {
    let defaults = defaults()
    defaults.set("old", forKey: "ios.newThread.agentConfiguration.1.7.0.model")
    let memory = AgentThreadChoiceMemory(userID: 1, defaults: defaults)
    memory.save(AgentThreadChoices(), botUserID: 7, agentID: nil)

    #expect(memory.choices(botUserID: 7, agentID: nil).isEmpty)
    #expect(!memory.context(botUserID: 7).hasConfiguration)
  }

  @Test("Claude's old \"default\" entry reads as no model choice")
  func oldDefaultEntry() {
    let memory = AgentThreadChoiceMemory(userID: 1, defaults: defaults())
    memory.save(AgentThreadChoices(modelID: "default", reasoningID: "high"), botUserID: 7, agentID: nil)

    #expect(memory.choices(botUserID: 7, agentID: nil) == AgentThreadChoices(reasoningID: "high"))
    #expect(!memory.context(botUserID: 7).configuration.hasModelID)
  }

  @Test("an update changes one choice and keeps the others")
  func update() {
    let memory = AgentThreadChoiceMemory(userID: 1, defaults: defaults())
    memory.save(AgentThreadChoices(projectID: "inline", modelID: "opus"), botUserID: 7, agentID: nil)
    memory.update(botUserID: 7, agentID: nil) { $0.reasoningID = "max" }

    #expect(
      memory.choices(botUserID: 7, agentID: nil)
        == AgentThreadChoices(projectID: "inline", modelID: "opus", reasoningID: "max")
    )
  }

  @Test("choices the new-thread Composes kept before still load")
  func legacy() {
    let defaults = defaults()
    defaults.set("inline", forKey: "macos.allChats.newThread.agentConfiguration.1.7.2.project")
    defaults.set("xhigh", forKey: "macos.allChats.newThread.agentConfiguration.1.7.2.reasoning")

    #expect(
      AgentThreadChoiceMemory(userID: 1, defaults: defaults).choices(botUserID: 7, agentID: 2)
        == AgentThreadChoices(projectID: "inline", reasoningID: "xhigh")
    )
  }

  @Test("a thread preset reads back as choices")
  func fromConfiguration() {
    let configuration = InlineProtocol.AgentThreadConfiguration.with { $0.modelID = "sol" }
    #expect(AgentThreadChoices(configuration) == AgentThreadChoices(modelID: "sol"))
  }
}

import Foundation
@testable import InlineKit
import InlineProtocol
import Testing

@Suite("Agent Settings layout")
struct BotChatSettingsLayoutTests {
  private typealias Item = BotChatSettingsModel.Item

  private func item(
    _ id: String,
    label: String? = nil,
    disabledReason: String? = nil,
    control: BotChatSettingsModel.Control = .button()
  ) -> Item {
    Item(
      id: id,
      label: label,
      description: nil,
      isDisabled: disabledReason != nil,
      disabledReason: disabledReason,
      control: control
    )
  }

  private func document(_ sections: [(String, [Item])]) -> BotChatSettingsModel.Document {
    .init(
      version: 1,
      revision: "r",
      sections: sections.map { .init(id: $0.0, title: $0.0.capitalized, description: nil, items: $0.1) }
    )
  }

  private var model: Item {
    item("agent.model", label: "Model", control: .select(value: "a", options: []))
  }

  @Test("moves usage windows and context into meters, compact beside context")
  func meters() {
    let now = Date(timeIntervalSince1970: 1_000_000)
    let layout = BotChatSettingsLayout(
      document: document([
        ("usage", [
          item("account.usage.window:300:42:1003600:0", label: "5-hour limit", control: .info(text: "42% used", tone: .neutral)),
          item("account.usage.window:10080:95:0:1", label: "Weekly", control: .info(text: "95% used", tone: .warning)),
        ]),
        ("agent", [model]),
        ("session", [
          item("session.context:120000:200000", label: "Context window", control: .info(text: "60% full", tone: .neutral)),
          item("session.compact", label: "Compact context"),
        ]),
      ]),
      now: now
    )

    #expect(layout.sections.map(\.id) == ["agent"])
    #expect(layout.meters.map(\.title) == ["5-hour limit", "Weekly", "Context"])
    #expect(layout.meters.map(\.value) == ["42%", "95%", "60%"])
    #expect(layout.meters[0].detail != nil)
    #expect(layout.meters[1].detail == nil)
    #expect(layout.meters[1].isHigh)
    #expect(layout.meters[2].detail == "120k / 200k")
    #expect(layout.contextAction?.id == "session.compact")
  }

  @Test("keeps compact in its section until context is reported")
  func compactWithoutContext() {
    let layout = BotChatSettingsLayout(document: document([("session", [item("session.compact", label: "Compact context")])]))

    #expect(layout.contextAction == nil)
    #expect(layout.sections.first?.items.map(\.id) == ["session.compact"])
    #expect(!layout.hasUsage)
  }

  @Test("hides what another source shows and drops emptied sections")
  func hiding() {
    let layout = BotChatSettingsLayout(
      document: document([
        ("agent", [model, item("agent.permissions", label: "Permissions", control: .select(value: "a", options: []))]),
        ("workspace", [item("workspace.folder", label: "Folder", control: .info(text: "inline", tone: .neutral))]),
      ]),
      hiding: ["agent.model", "workspace.folder"]
    )

    #expect(layout.sections.map(\.id) == ["agent"])
    #expect(layout.sections.first?.items.map(\.id) == ["agent.permissions"])
  }

  @Test("one access note when every locked choice shares a reason")
  func accessNote() {
    let reason = "Only Mo can change this."
    let shared = BotChatSettingsLayout(document: document([
      ("agent", [item("a", disabledReason: reason), item("b", disabledReason: reason)]),
      ("usage", [item("account.usage.window:300:10:0:0", label: "5-hour limit", control: .info(text: "10%", tone: .neutral))]),
    ]))
    let distinct = BotChatSettingsLayout(document: document([
      ("agent", [item("a", disabledReason: reason), item("b", disabledReason: "Another reason.")]),
    ]))
    let mostly = BotChatSettingsLayout(document: document([
      ("agent", [item("a", disabledReason: reason), item("b", disabledReason: reason)]),
      ("workspace", [item("folder", disabledReason: "The folder is fixed.")]),
    ]))
    let single = BotChatSettingsLayout(document: document([
      ("workspace", [item("folder", disabledReason: "The folder is fixed.")]),
    ]))

    #expect(shared.accessNote == reason)
    #expect(distinct.accessNote == nil)
    #expect(mostly.accessNote == reason)
    #expect(single.accessNote == nil)
  }

  @Test("keeps a v1 usage summary out of the choices")
  func usageSummary() {
    let layout = BotChatSettingsLayout(document: document([
      ("account.usage", [item("account.usage", label: "Usage", control: .info(text: "12% used", tone: .neutral))]),
    ]))

    #expect(layout.sections.isEmpty)
    #expect(layout.usageSummary?.id == "account.usage")
    #expect(layout.hasUsage)
  }

  // MARK: Defaults

  private static let clears = ComposeAgentSettingsItem.defaultValue

  /// Opus by default at medium, and Fable, which names no level.
  private func catalog() throws -> AgentConfigurationCatalogSnapshot {
    try .init(protocolCatalog: .with {
      $0.models = .with {
        $0.defaultModelID = "opus"
        $0.options = [
          .with {
            $0.id = "opus"
            $0.label = "Opus 5.6"
            $0.reasoningEffortIds = ["low", "medium"]
            $0.defaultReasoningEffortID = "medium"
          },
          .with {
            $0.id = "fable"
            $0.label = "Fable 5.2"
            $0.reasoningEffortIds = ["low", "medium"]
          },
        ]
      }
      $0.reasoning = .with {
        $0.options = ["low", "medium"].map { level in .with { $0.id = level; $0.label = level } }
      }
    })
  }

  private func choices(
    model: String = clears,
    level: String = clears,
    catalog: AgentConfigurationCatalogSnapshot?,
    byName: Bool = false
  ) -> [String: (value: String, options: [BotChatSettingsModel.SelectOption])] {
    func select(_ id: String, _ value: String, _ options: [(String, String)]) -> Item {
      item(id, control: .select(value: value, options: ([(Self.clears, "Default")] + options).map {
        .init(value: $0.0, label: $0.1, description: nil, isDisabled: false)
      }))
    }
    let layout = BotChatSettingsLayout(
      document: document([("agent", [
        select("agent.model", model, [("fable", "Fable 5.2"), ("opus", "Opus 5.6")]),
        select("agent.reasoning", level, [("low", "low"), ("medium", "medium")]),
        select("other", Self.clears, []),
      ])]),
      catalog: catalog,
      sendsDefaultsByName: byName
    )
    var choices: [String: (value: String, options: [BotChatSettingsModel.SelectOption])] = [:]
    for item in layout.sections.flatMap(\.items) {
      if case let .select(value, options) = item.control { choices[item.id] = (value, options) }
    }
    return choices
  }

  private func shown(_ choice: (value: String, options: [BotChatSettingsModel.SelectOption])?) -> String? {
    choice?.options.first { $0.value == choice?.value }?.label
  }

  @Test("a thread without a pick shows the model and level it runs")
  func namesDefaults() throws {
    let choices = try choices(catalog: catalog())
    let model = try #require(choices["agent.model"])

    #expect(shown(model) == "Opus 5.6")
    #expect(shown(choices["agent.reasoning"]) == "medium")
    // One row for it, in its place, that still goes back to the default.
    #expect(model.options.map(\.label) == ["Fable 5.2", "Opus 5.6"])
    #expect(model.options.map(\.value) == ["fable", Self.clears])
    #expect(model.options.map(\.isDefault) == [false, true])
    // Another bot's own select isn't touched.
    #expect(shown(choices["other"]) == "Default")
  }

  @Test("the default picked by name is the same row")
  func defaultPickedByName() throws {
    let choices = try choices(model: "opus", level: "medium", catalog: catalog())
    #expect(shown(choices["agent.model"]) == "Opus 5.6")
    #expect(shown(choices["agent.reasoning"]) == "medium")
  }

  @Test("a pick stays, and a level its model doesn't name is the agent's to decide")
  func picks() throws {
    let choices = try choices(model: "fable", catalog: catalog())
    #expect(shown(choices["agent.model"]) == "Fable 5.2")
    #expect(shown(choices["agent.reasoning"]) == "Automatic")
    #expect(choices["agent.reasoning"]?.options.map(\.value) == [Self.clears, "low", "medium"])
  }

  @Test("without a catalog nothing is guessed")
  func noCatalog() {
    let choices = choices(catalog: nil)
    #expect(shown(choices["agent.model"]) == "Automatic")
    #expect(choices["agent.model"]?.options.count == 3)
  }

  @Test("an older bridge gets the default by name")
  func olderBridge() throws {
    let choices = try choices(catalog: catalog(), byName: true)
    #expect(shown(choices["agent.model"]) == "Opus 5.6")
    #expect(choices["agent.model"]?.options.map(\.value) == ["fable", "opus"])
    #expect(choices["agent.reasoning"]?.options.map(\.value) == ["low", "medium"])
  }
}

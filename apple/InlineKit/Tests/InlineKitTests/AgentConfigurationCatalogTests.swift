import Foundation
import InlineProtocol
import Testing

@testable import InlineKit

@Suite("Agent configuration catalog")
struct AgentConfigurationCatalogTests {
  @Test("catalog sections remain independently optional")
  func optionalSections() throws {
    let snapshot = try AgentConfigurationCatalogSnapshot(
      protocolCatalog: InlineProtocol.AgentConfigurationCatalog()
    )

    #expect(snapshot.projects == nil)
    #expect(snapshot.models == nil)
    #expect(snapshot.reasoning == nil)
    #expect(!snapshot.canSelectFolder)
  }

  @Test("typed choices preserve labels descriptions and model reasoning support")
  func typedChoices() throws {
    let catalog = InlineProtocol.AgentConfigurationCatalog.with {
      $0.projects = .with {
        $0.options = [
          .with {
            $0.id = "workspace-1"
            $0.label = "Inline"
            $0.description_p = "Local · Mo's Mac"
          }
        ]
        $0.canSelectFolder = true
        $0.defaultProjectID = "workspace-1"
      }
      $0.models = .with {
        $0.options = [
          .with {
            $0.id = "gpt-5.6-sol"
            $0.label = "5.6 Sol"
            $0.reasoningEffortIds = ["high"]
            $0.defaultReasoningEffortID = "high"
          }
        ]
        $0.defaultModelID = "gpt-5.6-sol"
      }
      $0.reasoning = .with {
        $0.options = [
          .with {
            $0.id = "high"
            $0.label = "High"
          }
        ]
      }
    }

    let snapshot = try AgentConfigurationCatalogSnapshot(protocolCatalog: catalog)

    #expect(snapshot.projects?.first?.label == "Inline")
    #expect(snapshot.projects?.first?.description == "Local · Mo's Mac")
    #expect(snapshot.models?.first?.reasoningEffortIDs == ["high"])
    #expect(snapshot.models?.first?.defaultReasoningEffortID == "high")
    #expect(snapshot.reasoning?.first?.label == "High")
    #expect(snapshot.defaultProjectID == "workspace-1")
    #expect(snapshot.defaultModelID == "gpt-5.6-sol")
    #expect(snapshot.defaultReasoningEffortID(forModelID: "gpt-5.6-sol") == "high")
    #expect(snapshot.automaticModelTitle == "Use default — 5.6 Sol")
    #expect(snapshot.canSelectFolder)
  }

  @Test("duplicate provider IDs are rejected")
  func rejectsDuplicates() {
    let catalog = InlineProtocol.AgentConfigurationCatalog.with {
      $0.projects = .with {
        $0.options = [
          .with {
            $0.id = "same"
            $0.label = "One"
          },
          .with {
            $0.id = "same"
            $0.label = "Two"
          },
        ]
      }
    }

    #expect(throws: AgentConfigurationCatalogError.self) {
      try AgentConfigurationCatalogSnapshot(protocolCatalog: catalog)
    }
  }

  @Test("missing default metadata keeps model and compatible reasoning choices available")
  func missingDefaultMetadata() throws {
    let catalog = InlineProtocol.AgentConfigurationCatalog.with {
      $0.models = .with {
        $0.options = [
          .with {
            $0.id = "gpt-6.1-sol"
            $0.label = "GPT-6.1 Sol"
            $0.reasoningEffortIds = ["high", "ultra"]
          },
          .with {
            $0.id = "future-model"
            $0.label = "Future model"
            $0.reasoningEffortIds = ["high", "future-effort"]
          },
        ]
      }
      $0.reasoning = .with {
        $0.options = [
          .with {
            $0.id = "high"
            $0.label = "High"
          },
          .with {
            $0.id = "ultra"
            $0.label = "Ultra"
          },
          .with {
            $0.id = "future-effort"
            $0.label = "Future effort"
          },
        ]
      }
    }
    let snapshot = try AgentConfigurationCatalogSnapshot(protocolCatalog: catalog)

    #expect(snapshot.defaultModelID == nil)
    #expect(snapshot.modelTitle(forModelID: nil) == "Automatic")
    #expect(snapshot.automaticModelTitle == "Use default")
    #expect(snapshot.reasoningOptions(forModelID: nil)?.map(\.id) == ["high"])
    #expect(snapshot.modelTitle(forModelID: "gpt-6.1-sol") == "GPT-6.1 Sol")
    #expect(snapshot.reasoningOptions(forModelID: "future-model")?.map(\.id) == ["high", "future-effort"])
    #expect(snapshot.modelTitle(forModelID: "uncatalogued-model") == "uncatalogued-model")
    #expect(snapshot.reasoningOptions(forModelID: "uncatalogued-model") == nil)
    #expect(snapshot.automaticReasoningTitle(forModelID: "uncatalogued-model") == "Use default")
    #expect(snapshot.compatibleReasoningEffortID("ultra", forModelID: nil) == nil)
    #expect(snapshot.compatibleReasoningEffortID("high", forModelID: nil) == "high")
    #expect(snapshot.compatibleReasoningEffortID(nil, forModelID: nil) == nil)
    #expect(snapshot.compatibleReasoningEffortID("future-effort", forModelID: "future-model") == "future-effort")
  }

  @Test("missing default metadata does not invent choices for an empty catalog")
  func emptyCatalogChoices() throws {
    let snapshot = try AgentConfigurationCatalogSnapshot(
      protocolCatalog: InlineProtocol.AgentConfigurationCatalog()
    )
    #expect(snapshot.modelTitle(forModelID: nil) == nil)
    #expect(snapshot.automaticModelTitle == nil)
    #expect(snapshot.reasoningOptions(forModelID: nil) == nil)
    #expect(snapshot.automaticReasoningTitle(forModelID: nil) == nil)
  }

  @Test("reasoning reset remains available when automatic models share no choices")
  func disjointReasoningChoices() throws {
    let catalog = InlineProtocol.AgentConfigurationCatalog.with {
      $0.models = .with {
        $0.options = [
          .with {
            $0.id = "one"
            $0.label = "One"
            $0.reasoningEffortIds = ["high"]
          },
          .with {
            $0.id = "two"
            $0.label = "Two"
            $0.reasoningEffortIds = ["low"]
          },
        ]
      }
      $0.reasoning = .with {
        $0.options = [
          .with {
            $0.id = "high"
            $0.label = "High"
          },
          .with {
            $0.id = "low"
            $0.label = "Low"
          },
        ]
      }
    }
    let snapshot = try AgentConfigurationCatalogSnapshot(protocolCatalog: catalog)
    #expect(snapshot.reasoningOptions(forModelID: nil)?.isEmpty == true)
    #expect(snapshot.automaticReasoningTitle(forModelID: nil) == "Use default")
    #expect(snapshot.compatibleReasoningEffortID("high", forModelID: nil) == nil)
  }

  @Test("a thread names its reasoning level only when the level is known")
  @MainActor
  func reasoningLevelTitle() throws {
    let database = AppDatabase.shared
    try #require(!database.isPersistent)
    let botUserID: Int64 = 56_001
    let catalog = InlineProtocol.AgentConfigurationCatalog.with {
      $0.models = .with {
        $0.options = [
          .with { $0.id = "opus"; $0.label = "Opus 5.6"; $0.defaultReasoningEffortID = "medium" },
          .with { $0.id = "sonnet"; $0.label = "Sonnet 5.6" },
        ]
        $0.defaultModelID = "opus"
      }
      $0.reasoning = .with {
        $0.options = [
          .with { $0.id = "medium"; $0.label = "Medium" },
          .with { $0.id = "high"; $0.label = "High" },
        ]
      }
    }
    let payload = try catalog.serializedData()
    try database.dbWriter.write { db in
      try StoredAgentConfigurationCatalog(botUserId: botUserID, payload: payload, fetchedAt: Date()).save(db)
    }

    func titles(modelID: String?, reasoningID: String?) -> [String?] {
      let context = InlineProtocol.AgentThreadContext.with {
        $0.botUserID = botUserID
        if let modelID { $0.configuration.modelID = modelID }
        if let reasoningID { $0.configuration.reasoningEffortID = reasoningID }
      }
      let chat = Chat(
        id: 56_002, date: Date(), type: .thread, title: "Agent", spaceId: nil,
        agentContext: Chat.serializedAgentContext(context)
      )
      let model = AgentThreadToolbarModel(peer: .thread(id: 56_002))
      model.apply(.init(chat: chat, bot: User(id: botUserID, email: nil, firstName: "Agent")))
      defer { model.cancel() }
      return [model.modelTitle, model.reasoningLevelTitle, model.reasoningTitle]
    }

    #expect(titles(modelID: nil, reasoningID: nil) == ["Opus 5.6", "Medium", "Medium"])
    #expect(titles(modelID: "sonnet", reasoningID: nil) == ["Sonnet 5.6", nil, "Automatic"])
    #expect(titles(modelID: "sonnet", reasoningID: "high") == ["Sonnet 5.6", "High", "High"])
  }

  /// A thread at High, open in the toolbar.
  @MainActor
  private func openThread(
    botUserID: Int64,
    defaultID: String,
    bridgeVersion: String?,
    modelID: String? = "other"
  ) throws -> AgentThreadToolbarModel {
    let database = AppDatabase.shared
    try #require(!database.isPersistent)
    let catalog = InlineProtocol.AgentConfigurationCatalog.with {
      $0.reasoning = .with {
        $0.options = [
          .with { $0.id = "medium"; $0.label = "Medium" },
          .with { $0.id = "high"; $0.label = "High" },
        ]
      }
      $0.models = .with {
        $0.options = [
          .with { $0.id = defaultID; $0.label = "The default"; $0.defaultReasoningEffortID = "medium" },
          .with { $0.id = "other"; $0.label = "Another"; $0.defaultReasoningEffortID = "medium" },
          .with { $0.id = "third"; $0.label = "A third"; $0.defaultReasoningEffortID = "medium" },
        ]
        $0.defaultModelID = defaultID
      }
    }
    let payload = try catalog.serializedData()
    try database.dbWriter.write { db in
      try StoredAgentConfigurationCatalog(botUserId: botUserID, payload: payload, fetchedAt: Date()).save(db)
    }
    AgentWorkStateStore.shared.apply(runtime: .with {
      $0.botUserID = botUserID
      if let bridgeVersion { $0.bridgeVersion = bridgeVersion }
    })
    let context = InlineProtocol.AgentThreadContext.with {
      $0.botUserID = botUserID
      if let modelID { $0.configuration.modelID = modelID }
      $0.configuration.reasoningEffortID = "high"
    }
    let chat = Chat(
      id: botUserID, date: Date(), type: .thread, title: "Agent", spaceId: nil,
      agentContext: Chat.serializedAgentContext(context)
    )
    let model = AgentThreadToolbarModel(peer: .thread(id: botUserID))
    model.apply(.init(chat: chat, bot: User(id: botUserID, email: nil, firstName: "Agent")))
    model.canEdit = true
    return model
  }

  @Test("picking the default clears the choice, whatever ID the agent gives its default", arguments: [
    "default", "gpt-6.1-sol",
  ])
  @MainActor
  func pickingTheDefaultClears(defaultID: String) throws {
    let model = try openThread(botUserID: 56_003, defaultID: defaultID, bridgeVersion: "0.7.27")
    defer { model.cancel() }

    #expect(model.modelTitle == "Another")
    // The model it already runs keeps its level; another starts at its own.
    #expect(model.contextSelectingModel("other")?.configuration == model.context?.configuration)
    #expect(model.contextSelectingModel("third")?.configuration == .with { $0.modelID = "third" })
    #expect(model.contextSelectingModel(defaultID)?.hasConfiguration == false)
    #expect(model.contextSelectingModel(nil)?.hasConfiguration == false)
    #expect(model.contextSelectingReasoning(nil)?.configuration == .with { $0.modelID = "other" })

    // A thread pinned to the default follows it again after a tap, at its level.
    let pinned = try openThread(
      botUserID: 56_008, defaultID: defaultID, bridgeVersion: "0.7.27", modelID: defaultID
    )
    defer { pinned.cancel() }
    #expect(pinned.contextSelectingModel(defaultID)?.configuration == .with { $0.reasoningEffortID = "high" })
  }

  @Test("a bridge that can't go back to its defaults gets the model and level by name", arguments: ["0.7.26", nil])
  @MainActor
  func olderBridgeGetsTheDefaultByName(bridgeVersion: String?) throws {
    let model = try openThread(botUserID: 56_005, defaultID: "gpt-6.1-sol", bridgeVersion: bridgeVersion)
    defer { model.cancel() }

    func named(_ id: String) -> InlineProtocol.AgentThreadConfiguration {
      .with { $0.modelID = id; $0.reasoningEffortID = "medium" }
    }
    #expect(model.contextSelectingModel("gpt-6.1-sol")?.configuration == named("gpt-6.1-sol"))
    #expect(model.contextSelectingModel(nil)?.configuration == named("gpt-6.1-sol"))
    #expect(model.contextSelectingModel("third")?.configuration == named("third"))
    #expect(model.contextSelectingModel("other")?.configuration == model.context?.configuration)
    #expect(model.contextSelectingReasoning(nil)?.configuration == named("other"))

    // With nothing picked it may run another model, so a tap on the default
    // names it there too. The level stays.
    for modelID in ["gpt-6.1-sol", nil] {
      let onDefault = try openThread(
        botUserID: 56_006, defaultID: "gpt-6.1-sol", bridgeVersion: bridgeVersion, modelID: modelID
      )
      defer { onDefault.cancel() }
      #expect(onDefault.contextSelectingModel(nil)?.configuration == .with {
        $0.modelID = "gpt-6.1-sol"
        $0.reasoningEffortID = "high"
      })
    }
  }

  @Test("the next new thread takes the model and level a person picked, not a level that came with the model")
  @MainActor
  func remembersPicks() throws {
    let model = try openThread(botUserID: 56_007, defaultID: "gpt-6.1-sol", bridgeVersion: nil)
    defer { model.cancel() }

    func named(_ id: String) -> InlineProtocol.AgentThreadConfiguration {
      .with { $0.modelID = id; $0.reasoningEffortID = "medium" }
    }
    func remembered(
      _ configuration: InlineProtocol.AgentThreadConfiguration,
      keepsDefaultModel: Bool = false
    ) -> AgentThreadChoices {
      AgentThreadChoices(configuration, catalog: model.catalog, keepsDefaultModel: keepsDefaultModel)
    }
    #expect(remembered(named("gpt-6.1-sol")).isEmpty)
    #expect(remembered(named("gpt-6.1-sol"), keepsDefaultModel: true) == AgentThreadChoices(modelID: "gpt-6.1-sol"))
    #expect(remembered(named("third")) == AgentThreadChoices(modelID: "third"))
    #expect(remembered(.with { $0.reasoningEffortID = "high" }) == AgentThreadChoices(reasoningID: "high"))
    #expect(
      remembered(.with { $0.modelID = "third"; $0.reasoningEffortID = "high" })
        == AgentThreadChoices(modelID: "third", reasoningID: "high")
    )
  }

  @Test("default IDs must resolve to compatible typed choices")
  func rejectsInvalidDefaults() {
    let missingProject = InlineProtocol.AgentConfigurationCatalog.with {
      $0.projects = .with {
        $0.options = [
          .with {
            $0.id = "one"
            $0.label = "One"
          }
        ]
        $0.defaultProjectID = "missing"
      }
    }
    #expect(throws: AgentConfigurationCatalogError.self) {
      try AgentConfigurationCatalogSnapshot(protocolCatalog: missingProject)
    }

    let incompatibleReasoning = InlineProtocol.AgentConfigurationCatalog.with {
      $0.models = .with {
        $0.options = [
          .with {
            $0.id = "model"
            $0.label = "Model"
            $0.reasoningEffortIds = ["low"]
            $0.defaultReasoningEffortID = "high"
          }
        ]
        $0.defaultModelID = "model"
      }
      $0.reasoning = .with {
        $0.options = [
          .with {
            $0.id = "low"
            $0.label = "Low"
          },
          .with {
            $0.id = "high"
            $0.label = "High"
          },
        ]
      }
    }
    #expect(throws: AgentConfigurationCatalogError.self) {
      try AgentConfigurationCatalogSnapshot(protocolCatalog: incompatibleReasoning)
    }
  }
}

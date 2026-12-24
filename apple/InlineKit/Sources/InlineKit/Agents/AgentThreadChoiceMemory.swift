import Auth
import Foundation
import InlineProtocol

/// The project, model and reasoning a person last picked for an Agent.
/// Absent means the Agent's own default.
public struct AgentThreadChoices: Codable, Equatable, Sendable {
  public var projectID: String?
  public var modelID: String?
  public var reasoningID: String?

  public init(projectID: String? = nil, modelID: String? = nil, reasoningID: String? = nil) {
    self.projectID = projectID
    self.modelID = modelID
    self.reasoningID = reasoningID
  }

  public init(_ configuration: InlineProtocol.AgentThreadConfiguration) {
    projectID = configuration.hasProjectID ? configuration.projectID : nil
    modelID = configuration.hasModelID ? configuration.modelID : nil
    reasoningID = configuration.hasReasoningEffortID ? configuration.reasoningEffortID : nil
  }

  /// What the person picked in a thread. A model's usual level is no pick:
  /// an older bridge gets it by name with the model. Neither is the Agent's
  /// default model, but for an older bridge.
  init(
    _ configuration: InlineProtocol.AgentThreadConfiguration,
    catalog: AgentConfigurationCatalogSnapshot?,
    keepsDefaultModel: Bool
  ) {
    self.init(configuration)
    if reasoningID == catalog?.defaultReasoningEffortID(forModelID: modelID ?? catalog?.defaultModelID) {
      reasoningID = nil
    }
    if !keepsDefaultModel, modelID == catalog?.defaultModelID { modelID = nil }
  }

  /// A saved model as a choice. Claude's bridge used to list its default as a
  /// model called "default"; picking that was no choice of a model.
  static func pickedModelID(_ id: String?) -> String? {
    id == "default" ? nil : id
  }

  public var isEmpty: Bool {
    projectID == nil && modelID == nil && reasoningID == nil
  }

  /// The thread preset these choices make, nil when all are the defaults.
  public var configuration: InlineProtocol.AgentThreadConfiguration? {
    guard !isEmpty else { return nil }
    return .with {
      if let projectID { $0.projectID = projectID }
      if let modelID { $0.modelID = modelID }
      if let reasoningID { $0.reasoningEffortID = reasoningID }
    }
  }
}

/// A person's last Agent choices on this device, kept per account and per
/// Agent. Every pick updates it: a new thread's Compose, a thread's chain or
/// its toolbar. Every new Agent thread starts from it, however it starts.
/// It lives in the person's app, not the bridge, so people who share an
/// Agent never change each other's choices.
public struct AgentThreadChoiceMemory {
  private let defaults: UserDefaults
  private let account: String

  public init(userID: Int64? = Auth.shared.getCurrentUserId(), defaults: UserDefaults = .standard) {
    self.defaults = defaults
    account = userID.map(String.init) ?? "signed-out"
  }

  public func choices(botUserID: Int64, agentID: Int64?) -> AgentThreadChoices {
    let key = key(botUserID: botUserID, agentID: agentID)
    var choices: AgentThreadChoices
    if let data = defaults.data(forKey: key),
       let saved = try? JSONDecoder().decode(AgentThreadChoices.self, from: data)
    {
      choices = saved
    } else {
      choices = legacyChoices(botUserID: botUserID, agentID: agentID) ?? AgentThreadChoices()
    }
    choices.modelID = AgentThreadChoices.pickedModelID(choices.modelID)
    return choices
  }

  public func save(_ choices: AgentThreadChoices, botUserID: Int64, agentID: Int64?) {
    guard let data = try? JSONEncoder().encode(choices) else { return }
    defaults.set(data, forKey: key(botUserID: botUserID, agentID: agentID))
  }

  public func update(botUserID: Int64, agentID: Int64?, _ change: (inout AgentThreadChoices) -> Void) {
    var choices = choices(botUserID: botUserID, agentID: agentID)
    change(&choices)
    save(choices, botUserID: botUserID, agentID: agentID)
  }

  /// A new thread's Agent preset: the Agent, with the person's last choices.
  public func context(botUserID: Int64, agentID: Int64? = nil) -> InlineProtocol.AgentThreadContext {
    let configuration = choices(botUserID: botUserID, agentID: agentID).configuration
    return .with {
      $0.botUserID = botUserID
      if let agentID { $0.agentID = agentID }
      if let configuration { $0.configuration = configuration }
    }
  }

  private func key(botUserID: Int64, agentID: Int64?) -> String {
    "agent.threadChoices.\(account).\(botUserID).\(agentID ?? 0)"
  }

  /// What the new-thread Composes kept before this memory, each its own.
  private func legacyChoices(botUserID: Int64, agentID: Int64?) -> AgentThreadChoices? {
    for platform in ["ios.newThread", "macos.allChats.newThread"] {
      let prefix = "\(platform).agentConfiguration.\(account).\(botUserID).\(agentID ?? 0)"
      let choices = AgentThreadChoices(
        projectID: defaults.string(forKey: "\(prefix).project"),
        modelID: defaults.string(forKey: "\(prefix).model"),
        reasoningID: defaults.string(forKey: "\(prefix).reasoning")
      )
      if !choices.isEmpty { return choices }
    }
    return nil
  }
}

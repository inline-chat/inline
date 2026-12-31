import Foundation
import GRDB
import InlineProtocol

public struct AgentConfigurationOption: Identifiable, Equatable, Sendable {
  public let id: String
  public let label: String
  public let description: String?

  public init(id: String, label: String, description: String?) {
    self.id = id
    self.label = label
    self.description = description
  }
}

/// Codex's Persistent mode is one of a model's reasoning levels but no further
/// step of effort: the Agent works until the task is done. Pickers set it apart.
public enum AgentPersistentMode {
  public static let reasoningID = "persistent"
}

public struct AgentModelConfigurationOption: Identifiable, Equatable, Sendable {
  public let id: String
  public let label: String
  public let description: String?
  public let reasoningEffortIDs: [String]
  public let defaultReasoningEffortID: String?

  public init(
    id: String,
    label: String,
    description: String?,
    reasoningEffortIDs: [String] = [],
    defaultReasoningEffortID: String? = nil
  ) {
    self.id = id
    self.label = label
    self.description = description
    self.reasoningEffortIDs = reasoningEffortIDs
    self.defaultReasoningEffortID = defaultReasoningEffortID
  }
}

public struct AgentConfigurationCatalogSnapshot: Equatable, Sendable {
  public let projects: [AgentConfigurationOption]?
  public let defaultProjectID: String?
  public let models: [AgentModelConfigurationOption]?
  public let defaultModelID: String?
  public let reasoning: [AgentConfigurationOption]?
  public let canSelectFolder: Bool

  public init(protocolCatalog: InlineProtocol.AgentConfigurationCatalog) throws {
    projects = try Self.projectOptions(
      protocolCatalog.hasProjects ? protocolCatalog.projects.options : nil)
    reasoning = try Self.reasoningOptions(
      protocolCatalog.hasReasoning ? protocolCatalog.reasoning.options : nil)
    canSelectFolder =
      protocolCatalog.hasProjects
      && protocolCatalog.projects.hasCanSelectFolder
      && protocolCatalog.projects.canSelectFolder

    let reasoningIDs = Set(reasoning?.map(\.id) ?? [])
    if protocolCatalog.hasModels {
      var ids = Set<String>()
      models = try protocolCatalog.models.options.map { option in
        let id = try Self.identifier(option.id)
        guard ids.insert(id).inserted else { throw AgentConfigurationCatalogError.invalidCatalog }
        let label = try Self.label(option.label)
        let reasoningEffortIDs = try option.reasoningEffortIds.map(Self.identifier)
        guard Set(reasoningEffortIDs).count == reasoningEffortIDs.count,
          reasoningEffortIDs.allSatisfy(reasoningIDs.contains)
        else { throw AgentConfigurationCatalogError.invalidCatalog }
        let defaultReasoningEffortID =
          try option.hasDefaultReasoningEffortID
          ? Self.identifier(option.defaultReasoningEffortID)
          : nil
        if let defaultReasoningEffortID {
          guard reasoningIDs.contains(defaultReasoningEffortID),
            reasoningEffortIDs.isEmpty || reasoningEffortIDs.contains(defaultReasoningEffortID)
          else { throw AgentConfigurationCatalogError.invalidCatalog }
        }
        return AgentModelConfigurationOption(
          id: id,
          label: label,
          description: option.hasDescription_p ? Self.description(option.description_p) : nil,
          reasoningEffortIDs: reasoningEffortIDs,
          defaultReasoningEffortID: defaultReasoningEffortID
        )
      }
    } else {
      models = nil
    }

    defaultProjectID = try Self.defaultID(
      protocolCatalog.hasProjects && protocolCatalog.projects.hasDefaultProjectID
        ? protocolCatalog.projects.defaultProjectID
        : nil,
      in: projects?.map(\.id)
    )
    defaultModelID = try Self.defaultID(
      protocolCatalog.hasModels && protocolCatalog.models.hasDefaultModelID
        ? protocolCatalog.models.defaultModelID
        : nil,
      in: models?.map(\.id)
    )
  }

  public func defaultReasoningEffortID(forModelID modelID: String?) -> String? {
    guard let modelID else { return nil }
    return models?.first(where: { $0.id == modelID })?.defaultReasoningEffortID
  }

  public func modelTitle(forModelID modelID: String?) -> String? {
    if let modelID {
      return models?.first(where: { $0.id == modelID })?.label ?? modelID
    }
    return models?.isEmpty == false ? String(localized: "Automatic") : nil
  }

  public var automaticModelTitle: String? {
    guard models?.isEmpty == false else { return nil }
    guard let defaultModelID,
      let label = models?.first(where: { $0.id == defaultModelID })?.label
    else { return String(localized: "Use default") }
    return String(localized: "Use default — \(label)")
  }

  public func automaticReasoningTitle(forModelID modelID: String?) -> String? {
    guard let reasoning else { return nil }
    if let defaultID = defaultReasoningEffortID(forModelID: modelID),
      let label = reasoning.first(where: { $0.id == defaultID })?.label
    {
      return String(localized: "Use default — \(label)")
    }
    return String(localized: "Use default")
  }

  public func compatibleReasoningEffortID(_ reasoningID: String?, forModelID modelID: String?) -> String? {
    guard let reasoningID, let options = reasoningOptions(forModelID: modelID) else { return reasoningID }
    return options.contains(where: { $0.id == reasoningID }) ? reasoningID : nil
  }

  public func reasoningOptions(forModelID modelID: String?) -> [AgentConfigurationOption]? {
    guard let reasoning else { return nil }
    guard let models else { return reasoning }
    if let modelID {
      guard let model = models.first(where: { $0.id == modelID }) else { return nil }
      guard !model.reasoningEffortIDs.isEmpty else { return reasoning }
      let supported = Set(model.reasoningEffortIDs)
      return reasoning.filter { supported.contains($0.id) }
    }
    // A failed default lookup must not hide valid choices or guess a model.
    // Offer only efforts compatible with every possible automatic model.
    return reasoning.filter { option in
      !models.isEmpty && models.allSatisfy {
        $0.reasoningEffortIDs.isEmpty || $0.reasoningEffortIDs.contains(option.id)
      }
    }
  }

  private static func projectOptions(
    _ options: [InlineProtocol.AgentProjectOption]?
  ) throws -> [AgentConfigurationOption]? {
    guard let options else { return nil }
    var ids = Set<String>()
    return try options.map { option in
      let id = try identifier(option.id)
      guard ids.insert(id).inserted else { throw AgentConfigurationCatalogError.invalidCatalog }
      return try AgentConfigurationOption(
        id: id,
        label: label(option.label),
        description: option.hasDescription_p ? description(option.description_p) : nil
      )
    }
  }

  private static func reasoningOptions(
    _ options: [InlineProtocol.AgentReasoningEffortOption]?
  ) throws -> [AgentConfigurationOption]? {
    guard let options else { return nil }
    var ids = Set<String>()
    return try options.map { option in
      let id = try identifier(option.id)
      guard ids.insert(id).inserted else { throw AgentConfigurationCatalogError.invalidCatalog }
      return try AgentConfigurationOption(
        id: id,
        label: label(option.label),
        description: option.hasDescription_p ? description(option.description_p) : nil
      )
    }
  }

  private static func identifier(_ value: String) throws -> String {
    let value = value.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !value.isEmpty, value.utf8.count <= 256 else {
      throw AgentConfigurationCatalogError.invalidCatalog
    }
    return value
  }

  private static func defaultID(_ value: String?, in optionIDs: [String]?) throws -> String? {
    guard let value else { return nil }
    let id = try identifier(value)
    guard optionIDs?.contains(id) == true else {
      throw AgentConfigurationCatalogError.invalidCatalog
    }
    return id
  }

  private static func label(_ value: String) throws -> String {
    let value = value.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !value.isEmpty, value.utf8.count <= 256 else {
      throw AgentConfigurationCatalogError.invalidCatalog
    }
    return value
  }

  private static func description(_ value: String) -> String? {
    let value = value.trimmingCharacters(in: .whitespacesAndNewlines)
    return value.isEmpty ? nil : String(value.prefix(2_000))
  }
}

public enum AgentConfigurationCatalogError: Error {
  case invalidCatalog
  case invalidResponse
}

struct StoredAgentConfigurationCatalog: Codable, FetchableRecord, PersistableRecord {
  static let databaseTableName = "agentConfigurationCatalog"

  let botUserId: Int64
  let payload: Data
  let fetchedAt: Date
}

/// Bot-keyed durable cache for provider-published typed Agent choices. The
/// cached value is always returned before refresh so Compose never waits on a
/// provider round trip to render its picker.
@MainActor
public final class AgentConfigurationCatalogStore {
  private struct RefreshResult {
    let catalog: InlineProtocol.AgentConfigurationCatalog?
    let snapshot: AgentConfigurationCatalogSnapshot?
  }

  public static let shared = AgentConfigurationCatalogStore()

  private let database: AppDatabase
  private var inFlight: [Int64: Task<RefreshResult, Error>] = [:]
  private var generation: UInt = 0

  public init(database: AppDatabase = .shared) {
    self.database = database
  }

  public func cached(botUserID: Int64) async -> AgentConfigurationCatalogSnapshot? {
    do {
      return try await database.dbWriter.read { db in
        guard let record = try StoredAgentConfigurationCatalog.fetchOne(db, key: botUserID),
          let protocolCatalog = try? InlineProtocol.AgentConfigurationCatalog(
            serializedBytes: record.payload
          )
        else { return nil }
        return try AgentConfigurationCatalogSnapshot(protocolCatalog: protocolCatalog)
      }
    } catch {
      return nil
    }
  }

  /// Synchronous read of the durable cache for first-frame presentation. The
  /// row is tiny and keyed by primary key, so it is safe on the main thread.
  public func cachedSnapshot(botUserID: Int64) -> AgentConfigurationCatalogSnapshot? {
    try? database.reader.read { db -> AgentConfigurationCatalogSnapshot? in
      guard let record = try StoredAgentConfigurationCatalog.fetchOne(db, key: botUserID),
        let protocolCatalog = try? InlineProtocol.AgentConfigurationCatalog(
          serializedBytes: record.payload
        )
      else { return nil }
      return try AgentConfigurationCatalogSnapshot(protocolCatalog: protocolCatalog)
    }
  }

  public func refresh(
    botUserID: Int64,
    peer: Peer? = nil
  ) async throws -> AgentConfigurationCatalogSnapshot? {
    if let task = inFlight[botUserID] {
      let requestGeneration = generation
      let snapshot = try await task.value.snapshot
      guard generation == requestGeneration, !Task.isCancelled else {
        throw CancellationError()
      }
      return snapshot
    }
    let requestGeneration = generation
    let task = Task<RefreshResult, Error> {
      let response = try await Api.realtime.callRpcDirect(
        method: .getBotConfigurationCatalog,
        input: .getBotConfigurationCatalog(
          .with {
            $0.botUserID = botUserID
            if let peer { $0.peerID = peer.toInputPeer() }
          })
      )
      guard case .getBotConfigurationCatalog(let result)? = response else {
        throw AgentConfigurationCatalogError.invalidResponse
      }
      guard result.hasCatalog else {
        return RefreshResult(catalog: nil, snapshot: nil)
      }
      let snapshot = try AgentConfigurationCatalogSnapshot(protocolCatalog: result.catalog)
      return RefreshResult(catalog: result.catalog, snapshot: snapshot)
    }
    inFlight[botUserID] = task
    defer { inFlight[botUserID] = nil }
    let result = try await task.value
    guard generation == requestGeneration, !Task.isCancelled else {
      throw CancellationError()
    }
    if let catalog = result.catalog {
      let payload = try catalog.serializedData()
      try await database.dbWriter.write { db in
        try StoredAgentConfigurationCatalog(
          botUserId: botUserID,
          payload: payload,
          fetchedAt: Date()
        ).save(db)
      }
    } else {
      try await database.dbWriter.write { db in
        _ = try StoredAgentConfigurationCatalog.deleteOne(db, key: botUserID)
      }
    }
    guard generation == requestGeneration else { throw CancellationError() }
    return result.snapshot
  }

  public func clear() async {
    generation &+= 1
    inFlight.values.forEach { $0.cancel() }
    inFlight.removeAll()
    try? await database.dbWriter.write { db in
      _ = try StoredAgentConfigurationCatalog.deleteAll(db)
    }
  }
}

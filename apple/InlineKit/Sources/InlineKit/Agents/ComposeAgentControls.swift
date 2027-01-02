import Combine
import Foundation
import InlineProtocol
import Observation

/// One Agent's settings in one chat, for the row under the message box: its folder, context, model, reasoning,
/// permissions and usage. Shared by macOS and iOS. The output mode is never set here; it lives in the toolbar's
/// Agent Settings.
@MainActor
public final class ComposeAgentControls: ObservableObject, Identifiable {
  /// Where the row reads and writes this thread's Agent configuration.
  public enum Source: Equatable {
    /// The thread's server-side Agent preset (`Chat.agentContext`).
    case agentThread
    /// The Agent's own per-chat settings document, published by its bridge.
    case agentSettings
  }

  public nonisolated let botUserID: Int64
  public nonisolated var id: Int64 { botUserID }

  @Published public private(set) var botUserInfo: UserInfo?
  @Published public private(set) var catalog: AgentConfigurationCatalogSnapshot?

  private let peer: Peer
  private let threadModel: AgentThreadToolbarModel
  private let settings: BotChatSettingsCoordinator
  private let updateAgentContext: @Sendable (InlineProtocol.AgentThreadContext) async throws -> Void
  private var threadChanges: AnyCancellable?
  private var catalogTask: Task<Void, Never>?
  private var wasActive = false

  init(
    botUserID: Int64,
    peer: Peer,
    threadModel: AgentThreadToolbarModel,
    updateAgentContext: @escaping @Sendable (InlineProtocol.AgentThreadContext) async throws -> Void
  ) {
    self.botUserID = botUserID
    self.peer = peer
    self.threadModel = threadModel
    self.updateAgentContext = updateAgentContext
    settings = BotChatSettingsCoordinator(peer: peer)
    // First frame: the durable catalog cache and the user cache are both local.
    botUserInfo = ObjectCache.shared.getCachedUser(id: botUserID)
    catalog = AgentConfigurationCatalogStore.shared.cachedSnapshot(botUserID: botUserID)
  }

  /// An Agent before its thread exists: its account's usage, read through its DM.
  public convenience init(directMessageWith botUserID: Int64) {
    let peer = Peer.user(id: botUserID)
    self.init(
      botUserID: botUserID,
      peer: peer,
      threadModel: AgentThreadToolbarModel(peer: peer),
      updateAgentContext: { _ in }
    )
  }

  deinit {
    catalogTask?.cancel()
  }

  public func start() {
    threadChanges = threadModel.objectWillChange.sink { [weak self] in
      // The thread's preset and its catalog are this Agent's when the thread is bound to it.
      if self?.source == .agentThread { self?.objectWillChange.send() }
    }
    catalogTask = Task { @MainActor [weak self, peer, botUserID] in
      let refreshed = try? await AgentConfigurationCatalogStore.shared.refresh(botUserID: botUserID, peer: peer)
      guard let self, !Task.isCancelled, let refreshed else { return }
      catalog = refreshed
    }
    // The Agent's bridge publishes this chat's model, reasoning, folder, context and usage in its settings
    // document. Agent threads keep model and reasoning in the server preset.
    settings.selectComposeTarget(botUserID: botUserID)
    observeSettings()
  }

  public func stop() {
    threadChanges = nil
    catalogTask?.cancel()
    settings.cancel()
  }

  private func observeSettings() {
    withObservationTracking {
      _ = settings.selectedState
      _ = settings.isMutating
    } onChange: { [weak self] in
      Task { @MainActor [weak self] in
        guard let self else { return }
        if hasReportedUsage { AgentUsageReporters.insert(botUserID) }
        objectWillChange.send()
        observeSettings()
      }
    }
  }

  public func prepareUsage() {
    if settingsDocument == nil {
      settings.selectComposeTarget(botUserID: botUserID)
    } else {
      settings.refreshSelectedIfStale()
    }
  }

  /// A finished turn changes the context fill and usage: read them again.
  func workChanged(isActive: Bool) {
    if wasActive, !isActive, settingsDocument != nil { settings.refreshSelected() }
    wasActive = isActive
  }

  /// A change the person made is still on its way to the Agent.
  var isChangingSettings: Bool { settings.isMutating }

  private var source: Source {
    threadModel.context?.botUserID == botUserID ? .agentThread : .agentSettings
  }

  /// Whether the row has something to say about this Agent here.
  var hasRow: Bool {
    // Friendly mode is a composer for talking to people (Oct 26). The thread's override, else the agent's
    // default; both are synced and cached locally, so this is right on the first frame.
    guard AgentWorkStateStore.shared.outputMode(peer: peer, botUserID: botUserID) != .friendly else { return false }
    // Only harness Agents publish a configuration catalog; ordinary bots never get model controls.
    guard source == .agentThread || catalog?.models?.isEmpty == false
      || settingsDocument?.item(ComposeAgentSettingsItem.model) != nil
    else { return false }
    // A row with only the avatar says nothing: bots without settings or usage (Muse, Grok) keep the plain Compose.
    return projectTitle != nil || modelTitle != nil || reasoningTitle != nil || permissionTitle != nil || hasUsage
  }

  // MARK: Presentation

  public var settingsDocument: BotChatSettingsModel.Document? {
    settings.selectedState.document
  }

  public var settingsState: BotChatSettingsBotState {
    settings.selectedState
  }

  public var agentName: String {
    botUserInfo?.user.firstName ?? botUserInfo?.user.displayName ?? "Agent"
  }

  public var canEdit: Bool {
    switch source {
    case .agentThread: threadModel.canEdit && !threadModel.isUpdating
    case .agentSettings: settingsDocument != nil && settings.isMutating != true
    }
  }

  public var projectTitle: String? {
    switch source {
    case .agentThread:
      return threadModel.projectTitle
    case .agentSettings:
      return settingsDocument?.folderTitle
    }
  }

  /// Where the folder lives, for the read-only folder's tooltip.
  public var projectDetail: String? {
    guard source == .agentSettings else { return nil }
    return settingsDocument?.item(ComposeAgentSettingsItem.folder)?.description
  }

  public var projectOptions: [AgentConfigurationOption] {
    switch source {
    case .agentThread:
      return threadModel.canEditProject ? (threadModel.catalog?.projects ?? []) : []
    case .agentSettings:
      return settingsDocument?.folderOptions ?? []
    }
  }

  /// The Agent has no work in this chat yet, so its next message starts a
  /// session and the folder is still a real choice. iOS shows the folder in
  /// the row only then; afterwards it lives in the header.
  public var isBeforeFirstTurn: Bool {
    !AgentWorkStateStore.shared.states(peer: peer).contains { $0.key.botUserID == botUserID }
  }

  public var selectedProjectID: String? {
    switch source {
    case .agentThread:
      return threadModel.effectiveProjectID
    case .agentSettings:
      return settingsDocument?.selectedFolderID
    }
  }

  public var modelTitle: String? {
    switch source {
    case .agentThread:
      return threadModel.modelTitle
    case .agentSettings:
      return catalog?.modelTitle(forModelID: effectiveSettingsModelID) ?? selectedLabel(ComposeAgentSettingsItem.model)
    }
  }

  /// The model this thread runs: its choice, else the harness's default.
  private var effectiveSettingsModelID: String? {
    selectedValue(ComposeAgentSettingsItem.model) ?? catalog?.defaultModelID
  }

  public var modelOptions: [AgentModelConfigurationOption] {
    switch source {
    case .agentThread:
      return threadModel.catalog?.models ?? []
    case .agentSettings:
      return selectOptions(ComposeAgentSettingsItem.model).map {
        AgentModelConfigurationOption(id: $0.id, label: $0.label, description: $0.description)
      }
    }
  }

  public var selectedModelID: String? {
    switch source {
    case .agentThread: threadModel.explicitModelID
    case .agentSettings: selectedValue(ComposeAgentSettingsItem.model)
    }
  }

  /// The listed model that stands for the agent's default.
  public var defaultModelID: String? {
    let id = source == .agentThread ? threadModel.catalog?.defaultModelID : catalog?.defaultModelID
    return modelOptions.contains { $0.id == id } ? id : nil
  }

  public var automaticModelTitle: String? {
    switch source {
    case .agentThread: threadModel.automaticModelTitle
    case .agentSettings: settingsDocument == nil ? nil : catalog?.automaticModelTitle
    }
  }

  /// The level this thread runs at; nil while the harness picks one it hasn't
  /// named. Compose shows only this, never a word for "not known".
  public var reasoningLevelTitle: String? {
    switch source {
    case .agentThread:
      return threadModel.reasoningLevelTitle
    case .agentSettings:
      if let title = selectedLabel(ComposeAgentSettingsItem.reasoning) { return title }
      guard let id = catalog?.defaultReasoningEffortID(forModelID: effectiveSettingsModelID) else { return nil }
      return catalog?.reasoning?.first(where: { $0.id == id })?.label
    }
  }

  /// This thread runs in Persistent mode, by choice or by default.
  public var isPersistent: Bool {
    let id = switch source {
    case .agentThread: threadModel.effectiveReasoningID
    case .agentSettings:
      selectedReasoningID ?? catalog?.defaultReasoningEffortID(forModelID: effectiveSettingsModelID)
    }
    return id == AgentPersistentMode.reasoningID
  }

  public var reasoningTitle: String? {
    switch source {
    case .agentThread:
      return threadModel.reasoningTitle
    case .agentSettings:
      return reasoningLevelTitle ?? (reasoningOptions.isEmpty ? nil : String(localized: "Default"))
    }
  }

  public var reasoningOptions: [AgentConfigurationOption] {
    switch source {
    case .agentThread: threadModel.availableReasoningOptions ?? []
    case .agentSettings: selectOptions(ComposeAgentSettingsItem.reasoning)
    }
  }

  public var selectedReasoningID: String? {
    switch source {
    case .agentThread: threadModel.explicitReasoningID
    case .agentSettings: selectedValue(ComposeAgentSettingsItem.reasoning)
    }
  }

  public var automaticReasoningTitle: String? {
    switch source {
    case .agentThread: return threadModel.automaticReasoningTitle
    case .agentSettings:
      guard settingsDocument != nil else { return nil }
      if let title = catalog?.automaticReasoningTitle(forModelID: effectiveSettingsModelID) { return title }
      guard let item = settingsDocument?.item(ComposeAgentSettingsItem.reasoning),
            case let .select(_, options) = item.control else { return nil }
      return options.first {
        $0.value == ComposeAgentSettingsItem.defaultValue && !$0.isDisabled
      }?.label
    }
  }

  // MARK: Permissions

  // Both sources read and write permissions in the bridge's settings: the
  // machine that runs the Agent owns them, and the server preset has none.

  /// Auto and Full access, as the bridge offers them; empty hides the pill.
  public var permissionOptions: [AgentConfigurationOption] {
    selectOptions(ComposeAgentSettingsItem.permissions)
  }

  public var selectedPermissionID: String? {
    selectedValue(ComposeAgentSettingsItem.permissions)
  }

  public var permissionTitle: String? {
    guard !permissionOptions.isEmpty else { return nil }
    return selectedLabel(ComposeAgentSettingsItem.permissions)
  }

  public var permissionSymbol: String {
    ComposeAgentSettingsItem.permissionSymbol(selectedPermissionID)
  }

  public var canEditPermissions: Bool {
    settingsDocument != nil && settings.isMutating != true
  }

  // MARK: Writes (apply to this thread from the next message on)

  private var needsDefaultsByName: Bool {
    AgentWorkStateStore.shared.needsDefaultsByName(botUserID: botUserID)
  }

  public func selectProject(_ id: String?) {
    switch source {
    case .agentThread:
      guard let context = threadModel.contextSelectingProject(id) else { return }
      threadModel.performUpdate(context, using: updateAgentContext)
    case .agentSettings:
      guard let id, let itemID = settingsDocument?.folderItemID else { return }
      settings.invoke(itemID: itemID, value: .string(id))
      rememberChoice { $0.projectID = id }
    }
  }

  public func selectModel(_ id: String?) {
    switch source {
    case .agentThread:
      guard let context = threadModel.contextSelectingModel(id) else { return }
      threadModel.performUpdate(context, using: updateAgentContext)
    case .agentSettings:
      var id = id ?? defaultModelID
      if id == defaultModelID, !needsDefaultsByName { id = nil }
      guard id != selectedModelID else { return }
      settings.invoke(itemID: ComposeAgentSettingsItem.model, value: .string(id ?? ComposeAgentSettingsItem.defaultValue))
      rememberChoice {
        $0.modelID = id
        $0.reasoningID = nil
      }
    }
  }

  public func selectReasoning(_ id: String?) {
    switch source {
    case .agentThread:
      guard let context = threadModel.contextSelectingReasoning(id) else { return }
      threadModel.performUpdate(context, using: updateAgentContext)
    case .agentSettings:
      let usual = catalog?.defaultReasoningEffortID(forModelID: effectiveSettingsModelID)
      let value = id ?? (needsDefaultsByName ? usual : nil)
      settings.invoke(itemID: ComposeAgentSettingsItem.reasoning, value: .string(value ?? ComposeAgentSettingsItem.defaultValue))
      rememberChoice { $0.reasoningID = id }
    }
  }

  /// A pick in a chat the bridge keeps settings for (the Agent's DM, a
  /// thread without a preset) is also the person's choice for their next
  /// new thread with this Agent. Agent threads remember theirs in
  /// `AgentThreadToolbarModel.performUpdate`.
  private func rememberChoice(_ change: (inout AgentThreadChoices) -> Void) {
    AgentThreadChoiceMemory().update(botUserID: botUserID, agentID: nil, change)
  }

  /// Also the Agent's default for new threads, kept by its bridge.
  public func selectPermission(_ id: String?) {
    guard let id, id != selectedPermissionID else { return }
    settings.invoke(itemID: ComposeAgentSettingsItem.permissions, value: .string(id))
  }

  // MARK: Usage

  /// One usage limit, as the bridge publishes it.
  public struct UsageWindow: Identifiable, Equatable {
    public let id: String
    public let title: String
    public let usedPercent: Int
    public let resetsAt: Date?
  }

  /// How full this thread's context window is.
  public struct ContextFill: Equatable {
    public let used: Int
    public let window: Int
    public var fraction: Double { window > 0 ? min(1, Double(used) / Double(window)) : 0 }
  }

  /// 5-hour, weekly and other limits. Bridge v2 carries the numbers in each
  /// item's ID: `account.usage.window:<minutes>:<used %>:<resets at>:<index>`.
  public var usageWindows: [UsageWindow] {
    allItems.compactMap { item in
      let parts = item.id.split(separator: ":", omittingEmptySubsequences: false)
      guard parts.count >= 4, parts[0] == ComposeAgentSettingsItem.usageWindow,
            let used = Int(parts[2]), let resets = Int(parts[3])
      else { return nil }
      return UsageWindow(
        id: item.id,
        title: item.label ?? String(localized: "Limit"),
        usedPercent: min(100, max(0, used)),
        resetsAt: resets > 0 ? Date(timeIntervalSince1970: TimeInterval(resets)) : nil
      )
    }
  }

  /// `session.context:<used tokens>:<window>`, once a turn reported it.
  public var contextFill: ContextFill? {
    for item in allItems {
      let parts = item.id.split(separator: ":")
      guard parts.count == 3, parts[0] == ComposeAgentSettingsItem.context,
            let used = Int(parts[1]), let window = Int(parts[2]), window > 0
      else { continue }
      return ContextFill(used: used, window: window)
    }
    return nil
  }

  /// A v1 bridge's one-line usage summary.
  public var usageItem: BotChatSettingsModel.Item? {
    settingsDocument?.item(ComposeAgentSettingsItem.usage)
  }

  /// The Agent reports usage: this chat's settings carry it, or its bridge
  /// reported some before on this device, so the ring is part of the first
  /// frame. Bots whose bridge never reports usage (Muse, Grok) get no ring
  /// at all, not an empty or failing one.
  public var hasUsage: Bool {
    hasReportedUsage || isKnownUsageReporter
  }

  /// The account's limits, without this thread's context (the empty-page Compose).
  public var hasUsageLimits: Bool {
    !usageWindows.isEmpty || usageItem?.description != nil || isKnownUsageReporter
  }

  private var hasReportedUsage: Bool {
    contextFill != nil || !usageWindows.isEmpty || usageItem?.description != nil
  }

  private var isKnownUsageReporter: Bool {
    AgentUsageReporters.contains(botUserID)
  }

  private var allItems: [BotChatSettingsModel.Item] {
    settingsDocument?.sections.flatMap(\.items) ?? []
  }

  /// The harness's "Default" choice is the menu's "Use default — …" row,
  /// so it is left out of the options and reads as no selection.
  private func selectOptions(_ itemID: String) -> [AgentConfigurationOption] {
    guard case let .select(_, options)? = settingsDocument?.item(itemID)?.control else { return [] }
    return options.filter { !$0.isDisabled && $0.value != ComposeAgentSettingsItem.defaultValue }.map {
      AgentConfigurationOption(id: $0.value, label: $0.label, description: $0.description)
    }
  }

  private func selectedValue(_ itemID: String) -> String? {
    guard case let .select(value, _)? = settingsDocument?.item(itemID)?.control,
          value != ComposeAgentSettingsItem.defaultValue
    else { return nil }
    return value
  }

  private func selectedLabel(_ itemID: String) -> String? {
    guard let value = selectedValue(itemID),
          case let .select(_, options)? = settingsDocument?.item(itemID)?.control
    else { return nil }
    return options.first(where: { $0.value == value })?.label
  }
}

/// Item IDs the bridge publishes in its per-chat settings document.
public enum ComposeAgentSettingsItem {
  public static let model = "agent.model"
  public static let reasoning = "agent.reasoning"
  public static let permissions = "agent.permissions"
  public static let folder = "workspace.folder"
  public static let project = "workspace.project"
  public static let usage = "account.usage"
  public static let usageWindow = "account.usage.window"
  public static let context = "session.context"
  public static let compact = "session.compact"
  /// The select value meaning "the harness's own default".
  public static let defaultValue = "__inline_provider_default__"

  /// Claude's and Codex's Auto: the harness approves routine actions itself.
  public static let autoPermission = "auto"
  /// Claude's and Codex's Full access.
  public static let fullAccessPermissions: Set<String> = ["bypassPermissions", ":danger-full-access"]

  /// A shield for the permission pill: checked for Auto, slashed for Full access.
  public static func permissionSymbol(_ id: String?) -> String {
    guard let id else { return "shield" }
    if id == autoPermission { return "checkmark.shield" }
    if fullAccessPermissions.contains(id) { return "shield.slash" }
    return "shield"
  }
}

public extension BotChatSettingsModel.Document {
  func item(_ id: String) -> BotChatSettingsModel.Item? {
    for section in sections {
      if let item = section.items.first(where: { $0.id == id }) { return item }
    }
    return nil
  }

  /// The folder the Agent works in for this chat, as its bridge reports it.
  var folderTitle: String? {
    if let item = item(ComposeAgentSettingsItem.project), case let .select(value, options) = item.control {
      return options.first(where: { $0.value == value })?.label
    }
    let folder = item(ComposeAgentSettingsItem.folder)
    if let presentation = folder?.control.folderPresentation {
      return presentation.selectedFolder.label
    }
    // Bridge v2 shows its working folder read-only.
    if case let .info(text, _)? = folder?.control { return text }
    return nil
  }

  /// The folders the Agent can switch to; empty when the folder is read-only.
  var folderOptions: [AgentConfigurationOption] {
    if let item = item(ComposeAgentSettingsItem.project), case let .select(_, options) = item.control {
      return options.filter { !$0.isDisabled }.map {
        AgentConfigurationOption(id: $0.value, label: $0.label, description: $0.description)
      }
    }
    if let folder = item(ComposeAgentSettingsItem.folder)?.control.folderPresentation {
      return folder.recentFolders.filter { !$0.isDisabled }.map {
        AgentConfigurationOption(id: $0.value, label: $0.label, description: $0.parentHint)
      }
    }
    return []
  }

  var selectedFolderID: String? {
    if let item = item(ComposeAgentSettingsItem.project), case let .select(value, _) = item.control {
      return value
    }
    return item(ComposeAgentSettingsItem.folder)?.control.folderPresentation?.selectedFolder.value
  }

  /// The item a folder choice is written to.
  var folderItemID: String? {
    if item(ComposeAgentSettingsItem.project) != nil { return ComposeAgentSettingsItem.project }
    if item(ComposeAgentSettingsItem.folder) != nil { return ComposeAgentSettingsItem.folder }
    return nil
  }
}

public enum ComposeAgentTokens {
  /// "850", "439k", "1.2M".
  public static func text(_ tokens: Int) -> String {
    switch tokens {
    case ..<1000: "\(tokens)"
    case ..<1_000_000: "\(tokens / 1000)k"
    default: (Double(tokens) / 1_000_000).formatted(.number.precision(.fractionLength(0 ... 1))) + "M"
    }
  }
}

/// Agents whose bridge has reported usage or context on this device. A
/// chat's settings load after its first frame and are kept only in memory,
/// so this is what lets the ring show at once in every chat. Never cleared:
/// a bridge that reported usage once reports it again after a turn.
@MainActor
enum AgentUsageReporters {
  private static let defaultsKey = "compose.agentUsage.reporterBotIDs"
  private static var botUserIDs: Set<Int64> = Set(
    (UserDefaults.standard.array(forKey: defaultsKey) as? [NSNumber])?.map(\.int64Value) ?? []
  )

  static func contains(_ botUserID: Int64) -> Bool {
    botUserIDs.contains(botUserID)
  }

  static func insert(_ botUserID: Int64) {
    guard botUserIDs.insert(botUserID).inserted else { return }
    UserDefaults.standard.set(botUserIDs.map { NSNumber(value: $0) }, forKey: defaultsKey)
  }
}

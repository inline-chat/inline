import Auth
import Combine
import Foundation
import InlineProtocol

/// Where Agent control failures show; each app points this at its toasts.
@MainActor
public enum AgentControlErrors {
  public static var report: @MainActor (String) -> Void = { _ in }
  /// The bot's reply to a Stop ("Nothing is running."), as an informational toast.
  public static var notice: @MainActor (String) -> Void = { _ in }
}

/// The row under a chat's message box: which Agents get this message, with their settings. Shared by macOS and
/// iOS.
///
/// It is there whenever an Agent gets the message, and stays in a thread an Agent follows while you type names,
/// saying so when none will answer. Friendly mode shows nothing, and the plus menu can hide the row. A stop circle
/// sits beside the send button while an Agent's turn runs in this chat.
@MainActor
public final class ComposeAgentChainModel: ObservableObject {
  private static let hiddenDefaultsKey = "compose.agentControls.hidden"

  /// What the row shows, were it not hidden; nil for a chat or a message that has nothing to do with an Agent.
  @Published public private(set) var row: AgentComposeRule.Row?
  /// The row shows: there is one, and it isn't hidden from the plus menu.
  @Published public private(set) var isAvailable = false
  @Published public private(set) var isHidden: Bool
  /// The Agent work the stop circle controls: that of an Agent this message goes to, else any running in this chat.
  @Published public private(set) var runWork: AgentWorkState?
  /// The message starts with names, so it is for them alone.
  @Published private var startsWithNames = false
  /// More than one Agent is around, so a face alone doesn't say which.
  @Published public private(set) var showsNames = false

  public let peer: Peer
  public let chatID: Int64?
  public let threadModel: AgentThreadToolbarModel

  private let database: AppDatabase
  private let updateAgentContext: @Sendable (InlineProtocol.AgentThreadContext) async throws -> Void
  private let directMessageBotUserID: Int64?
  private let currentUserID: Int64?
  private var names = AgentComposeNames()
  private var replyToUserID: Int64?
  private var addressed: [Int64] = []
  /// The Agents this message goes to and those that follow the chat, so a row that goes quiet and comes back loads
  /// nothing again.
  private var controls: [Int64: ComposeAgentControls] = [:]
  private var controlChanges: [Int64: AnyCancellable] = [:]
  private var cancellables: Set<AnyCancellable> = []
  private let draftNotice = AgentDraftNotice()
  private var isStarted = false

  public init(
    peer: Peer,
    chatID: Int64?,
    peerUser: User?,
    database: AppDatabase,
    currentUserID: Int64? = Auth.shared.getCurrentUserId(),
    updateAgentContext: @escaping @Sendable (InlineProtocol.AgentThreadContext) async throws -> Void
  ) {
    self.peer = peer
    self.chatID = chatID
    self.database = database
    self.currentUserID = currentUserID
    self.updateAgentContext = updateAgentContext
    directMessageBotUserID = peerUser?.bot == true ? peerUser?.id : nil
    threadModel = AgentThreadToolbarModel(peer: peer)
    isHidden = UserDefaults.standard.bool(forKey: Self.hiddenDefaultsKey)
  }

  public func start() {
    guard !isStarted else { return }
    isStarted = true
    if peer.isThread {
      threadModel.start(database: database)
      // Fires before the thread's Agent, preset or followers change.
      threadModel.objectWillChange
        .sink { [weak self] in Task { @MainActor [weak self] in self?.resolve() } }
        .store(in: &cancellables)
    }
    let store = AgentWorkStateStore.shared
    Publishers.Merge3(
      store.$outputOverrides.map { _ in () },
      store.$defaultOutputModes.map { _ in () },
      AgentGrantStore.shared.$accessByBotUserID.map { _ in () }
    )
    .sink { [weak self] _ in
      Task { @MainActor [weak self] in self?.resolve() }
    }
    .store(in: &cancellables)
    store.objectWillChange
      .sink { [weak self] in
        // objectWillChange fires before the store changes.
        Task { @MainActor [weak self] in self?.refreshRunWork() }
      }
      .store(in: &cancellables)
    resolve()
    refreshRunWork()
  }

  public func stop() {
    isStarted = false
    cancellables.removeAll()
    controlChanges.removeAll()
    threadModel.cancel()
    for control in controls.values { control.stop() }
    controls.removeAll()
  }

  /// Called on every text change; it only looks at the names in it.
  public func updateDraft(_ text: NSAttributedString) {
    let next = AgentComposeNames(text)
    guard next != names else { return }
    names = next
    resolve()
  }

  public func updateReply(toUserID userID: Int64?) {
    // A reply to your own message says nothing about who it is for.
    let userID = userID == currentUserID ? nil : userID
    guard replyToUserID != userID else { return }
    replyToUserID = userID
    resolve()
  }

  /// From the plus menu; remembered for every chat.
  public func toggleHidden() {
    isHidden.toggle()
    UserDefaults.standard.set(isHidden, forKey: Self.hiddenDefaultsKey)
    refreshRow()
  }

  // MARK: Who answers

  /// The Agents that get this message and have settings here, in order.
  public var agents: [ComposeAgentControls] {
    guard case let .answers(ids)? = row else { return [] }
    return ids.compactMap { controls[$0] }
  }

  /// Whose thread it is while none of them answers.
  public var quietBotUserInfos: [UserInfo] {
    quietBotUserIDs.compactMap { ObjectCache.shared.getCachedUser(id: $0) }
  }

  private var quietBotUserIDs: [Int64] {
    switch row {
    case let .quiet(ids)?, let .noAccess(ids)?: ids
    case .answers?, nil: []
    }
  }

  /// Says that no Agent answers, in the row's words.
  public var quietText: String? {
    let names = quietBotUserInfos.map(\.user.shortDisplayName).formatted(.list(type: .and))
    guard !names.isEmpty else { return nil }
    switch row {
    case .quiet?: return String(localized: "\(names) won’t answer this")
    case .noAccess?: return String(localized: "\(names) won’t answer you")
    case .answers?, nil: return nil
    }
  }

  /// The same beside their faces, where there is no room for their names.
  public var quietShortText: String? {
    switch row {
    case .quiet?: String(localized: "Won’t answer this")
    case .noAccess?: String(localized: "Won’t answer you")
    case .answers?, nil: nil
    }
  }

  /// Why, and what changes it.
  public var quietDetail: String? {
    switch row {
    case .quiet?:
      if startsWithNames {
        return String(localized: "Your message starts with someone else’s name, so it’s only for them.")
      }
      return String(localized: "Your message replies to someone else, so it’s for them.")
    case let .noAccess(ids)?:
      let owners = ids.compactMap { AgentGrantStore.shared.access(botUserID: $0)?.ownerUserID }
        .compactMap { ObjectCache.shared.getCachedUser(id: $0)?.user.shortDisplayName }
      guard let owner = owners.first else { return String(localized: "You don’t have access to this agent.") }
      return String(localized: "It’s \(owner)’s agent, and you don’t have access to it. \(owner) can add you.")
    case .answers?, nil:
      return nil
    }
  }

  /// Who takes every message here: what the server says, else what this device knows.
  private var followingBotUserIDs: [Int64] {
    if let directMessageBotUserID { return [directMessageBotUserID] }
    let bound = threadModel.context?.botUserID
    guard let following = threadModel.followingBotUserIDs else { return [bound].compactMap(\.self) }
    // The Agent the thread was made for comes first.
    return following.filter { $0 == bound } + following.filter { $0 != bound }
  }

  private func resolve() {
    guard isStarted else { return }
    let following = followingBotUserIDs
    // These users are on this device, but their memory entries can still be
    // cold. Read them together before classifying them and showing their faces.
    let userIDs = names.all + [replyToUserID].compactMap(\.self) + following
    let users = ObjectCache.shared.get(userIDs.map { .user($0) })
    addressed = AgentComposeRule.addressedBotUserIDs(
      names: names,
      replyToUserID: replyToUserID,
      followingBotUserIDs: following,
      isBot: { following.contains($0) || users.user($0)?.user.bot == true }
    )
    // Nobody is added to a DM: a name there only mentions them.
    if let directMessageBotUserID { addressed.removeAll { $0 != directMessageBotUserID } }
    if startsWithNames != names.startsWithNames { startsWithNames = names.startsWithNames }
    updateControls(following: following)
    draftNotice.writing(to: addressed.filter(names.all.contains), in: peer)
    refreshRow()
    refreshRunWork()
  }

  private func updateControls(following: [Int64]) {
    let wanted = Set(addressed + following).filter(canAsk)
    // A change still on its way to its Agent is finished first: sending the message takes its name out of the draft.
    for (id, control) in controls where !wanted.contains(id) && !control.isChangingSettings {
      control.stop()
      controls[id] = nil
      controlChanges[id] = nil
    }
    for id in wanted where controls[id] == nil {
      let control = ComposeAgentControls(
        botUserID: id,
        peer: peer,
        threadModel: threadModel,
        updateAgentContext: updateAgentContext
      )
      controls[id] = control
      controlChanges[id] = control.objectWillChange.sink { [weak self] in
        Task { @MainActor [weak self] in self?.controlChanged() }
      }
      control.start()
    }
  }

  private func controlChanged() {
    guard isStarted else { return }
    updateControls(following: followingBotUserIDs)
    refreshRow()
  }

  /// Until the server has said no, they may: it decides when the message is sent.
  private func canAsk(_ botUserID: Int64) -> Bool {
    guard let access = AgentGrantStore.shared.access(botUserID: botUserID) else { return true }
    // In its DM a bot that wrote to them lately can be answered, with or without access.
    return peer.isThread ? access.canMessage != false : !access.isUnreachable
  }

  private func refreshRow() {
    let following = followingBotUserIDs
    let next = AgentComposeRule.row(
      addressed: addressed,
      following: following,
      canAsk: canAsk,
      hasRow: { controls[$0]?.hasRow == true }
    )
    if next != row { row = next }
    let available = next != nil && !isHidden
    if available != isAvailable { isAvailable = available }
    let around = Set(following + addressed + AgentWorkStateStore.shared.states(peer: peer).map(\.key.botUserID))
    if showsNames != (around.count > 1) { showsNames = around.count > 1 }
  }

  // MARK: Run state

  private func refreshRunWork() {
    let states = AgentWorkStateStore.shared.states(peer: peer)
    let next = Self.runWork(in: states, answering: addressed)
    if next != runWork {
      runWork = next
      if let next { AgentGrantStore.shared.ensureLoaded(botUserID: next.key.botUserID) }
    }
    for (id, control) in controls {
      control.workChanged(isActive: states.contains { $0.key.botUserID == id && $0.runState.isActive })
    }
  }

  /// The running work among a chat's agents that Stop controls. Work an older
  /// bridge paused isn't running: the next message goes on.
  static func runWork(in states: [AgentWorkState], answering: [Int64]) -> AgentWorkState? {
    let running = states.filter(\.runState.isActive)
    return running.first(where: { answering.contains($0.key.botUserID) }) ?? running.first
  }

  // MARK: Stop

  @Published public private(set) var isControlling = false

  public func runWorkName(_ work: AgentWorkState) -> String {
    ObjectCache.shared.getCachedUser(id: work.key.botUserID)?.user.firstName ?? String(localized: "Agent")
  }

  /// Nil when the viewer may stop this work; grants not loaded yet count as
  /// allowed and the server decides.
  public func controlDisabledReason(_ work: AgentWorkState) -> String? {
    let access = AgentGrantStore.shared.access(botUserID: work.key.botUserID)
    return MessageActionPresentation.disabledReason(
      requirement: .steer,
      access: access,
      ownerName: access.flatMap { ObjectCache.shared.getCachedUser(id: $0.ownerUserID)?.user.firstName },
      botName: runWorkName(work)
    )
  }

  /// Stops the running turn. The next message goes on in the same session.
  public func stopRun() {
    guard let work = runWork, !isControlling, work.runState != .stopping else { return }
    isControlling = true
    let pressedAt = Date()
    Task { @MainActor [weak self] in
      defer { self?.isControlling = false }
      do {
        let result = try await Api.realtime.callRpcDirect(
          method: .controlAgentSession,
          input: .controlAgentSession(.with {
            $0.agentSessionID = work.sessionID
            $0.op = .stop
          })
        )
        // The bot answers the control like a button: show what it said.
        if case let .controlAgentSession(control)? = result {
          MessageActionInteractionState.shared.expectControlAnswer(control.interactionID, pressedAt: pressedAt) { toast, alert in
            let text = toast ?? alert.map { [$0.title, $0.text].compactMap { $0 }.joined(separator: " ") }
            if let text, !text.isEmpty { AgentControlErrors.notice(text) }
          }
        }
      } catch {
        AgentControlErrors.report(error.localizedDescription)
      }
    }
  }
}

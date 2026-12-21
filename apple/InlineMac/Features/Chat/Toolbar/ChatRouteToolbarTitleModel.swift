import Auth
import Combine
import Foundation
import GRDB
import InlineKit
import InlineUI
import Logger
import Observation
import RealtimeV2

@MainActor
@Observable
final class ChatRouteToolbarTitleModel {
  enum Status: Equatable {
    case none
    case text(String)
    case typing(String)
    case working(String)
    case recordingVoice(String)
    case sending(SendingActivityGlyph.Kind, String)

    var text: String? {
      switch self {
      case .none:
        nil
      case let .text(text), let .typing(text), let .working(text), let .recordingVoice(text),
           let .sending(_, text):
        text
      }
    }

    var isTyping: Bool {
      if case .typing = self {
        return true
      }
      return false
    }

    var isWorking: Bool {
      if case .working = self { return true }
      return false
    }

    var isRecordingVoice: Bool {
      if case .recordingVoice = self {
        return true
      }
      return false
    }

    var sendingKind: SendingActivityGlyph.Kind? {
      if case let .sending(kind, _) = self { return kind }
      return nil
    }

    var usesAccentColor: Bool {
      isTyping || isWorking || isRecordingVoice || sendingKind != nil
    }
  }

  struct ParentThread: Equatable {
    let peer: Peer
    let title: String
    /// The parent's message this reply thread hangs off; opening the parent lands on it.
    let anchorMessageId: Int64?
  }

  struct SpaceLink: Equatable {
    let id: Int64
    let title: String
  }

  struct Breadcrumb: Equatable {
    let space: SpaceLink?
    let parentThread: ParentThread?

    var isEmpty: Bool {
      space == nil && parentThread == nil
    }
  }

  /// What the title shows on its first frame. A prepared chat open reads it with the rest of the
  /// chat off the main thread; otherwise the model reads it synchronously.
  struct Snapshot: Sendable {
    let chat: Chat?
    let userInfo: UserInfo?
    let parentChat: Chat?
    let parentUserInfo: UserInfo?
    let parentPeerUserId: Int64?
    let anchorText: String?
    /// The chat's own space, for the breadcrumb and window title.
    let space: Space?
  }

  let peer: Peer

  var title: String
  var windowTitle: String
  var iconPeer: ChatIcon.PeerType?
  var breadcrumb: Breadcrumb?
  var reference: ThreadReference?
  var status: Status = .none
  var badgeSpaceID: Int64?
  /// The DM peer whose name badges the title shows.
  var badgeUser: User?
  var showsInlineTeamBadge = false
  /// Seconds; nil when the chat has no auto-delete period. Shown as a badge on the avatar.
  var autoDeletePeriod: Int?
  var canRename = false
  var isEditingTitle = false
  var isSavingTitle = false
  var titleDraft = ""
  var emojiDraft = ""

  @ObservationIgnored private let db: AppDatabase
  @ObservationIgnored private let log = Log.scoped("ChatRouteToolbarTitle")
  @ObservationIgnored private var loadedChat: Chat?
  @ObservationIgnored private var loadedParentChat: Chat?
  @ObservationIgnored private var loadedParentUserInfo: UserInfo?
  @ObservationIgnored private var loadedParentPeerUserId: Int64?
  @ObservationIgnored private var loadedAnchorText: String?
  @ObservationIgnored private var loadedSpace: Space?
  @ObservationIgnored private var loadedUserInfo: UserInfo?
  /// A space read with a snapshot, used for the space observation's first value instead of a
  /// synchronous read.
  @ObservationIgnored private var seededSpace: Space?
  @ObservationIgnored private var contextSpaceId: Int64?
  @ObservationIgnored private var cancellables: Set<AnyCancellable> = []
  @ObservationIgnored private var parentChatCancellable: AnyCancellable?
  @ObservationIgnored private var spaceCancellable: AnyDatabaseCancellable?
  @ObservationIgnored private var observedParentChatId: Int64?
  @ObservationIgnored private var observedSpaceId: Int64?
  @ObservationIgnored private var snapshotTask: Task<Void, Never>?
  @ObservationIgnored private var renameEligibilityTask: Task<Void, Never>?
  @ObservationIgnored private var displayedConnectionState: RealtimeConnectionState? {
    didSet {
      guard oldValue != displayedConnectionState else { return }
      // Back online after time away: presence changes may have been missed.
      if displayedConnectionState == nil, peer.isPrivate {
        BotOnlineStatus.refreshIfBot(resolvedUserInfo()?.user)
      }
      refreshStatus()
    }
  }

  /// - Parameter initialSnapshot: The prepared chat open's snapshot. Without one, the first
  ///   snapshot is read synchronously so the title is right on the first frame.
  init(peer: Peer, db: AppDatabase, contextSpaceId: Int64? = nil, initialSnapshot: Snapshot? = nil) {
    let initialTitle = peer.isThread ? String(localized: "Chat") : String(localized: "Direct Message")
    self.peer = peer
    self.db = db
    self.contextSpaceId = contextSpaceId
    title = initialTitle
    windowTitle = initialTitle
    titleDraft = initialTitle

    if let initialSnapshot {
      apply(initialSnapshot)
    } else {
      loadInitialSnapshot()
    }
    observe()
    sync()
    if peer.isPrivate {
      BotOnlineStatus.refreshIfBot(resolvedUserInfo()?.user)
    }
    loadSnapshot()
    refreshRenameEligibility()
  }

  deinit {
    snapshotTask?.cancel()
    renameEligibilityTask?.cancel()
    parentChatCancellable?.cancel()
    spaceCancellable?.cancel()
    cancellables.removeAll()
  }

  /// Direct chat with a bot the current account owns. Its header title
  /// renames the bot itself.
  var isOwnedBotChat: Bool {
    guard let userId = peer.asUserId() else { return false }
    return SidebarAgents.shared.isOwnedBot(userId)
  }

  /// Whether the header title can be clicked to rename: threads the user may
  /// update, or the user's own bots.
  var canRenameTitle: Bool {
    peer.isThread ? canRename : isOwnedBotChat
  }

  func startEditingTitle() {
    guard canRenameTitle else { return }
    guard !isSavingTitle else { return }
    titleDraft = title
    emojiDraft = resolvedEmoji() ?? ""
    isEditingTitle = true
  }

  func cancelEditingTitle() {
    titleDraft = title
    emojiDraft = resolvedEmoji() ?? ""
    isEditingTitle = false
  }

  func commitTitleEdit() {
    guard isEditingTitle else { return }
    guard !isSavingTitle else { return }

    let trimmedTitle = titleDraft.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmedTitle.isEmpty else {
      cancelEditingTitle()
      return
    }

    if let botUserId = peer.asUserId() {
      commitBotRename(botUserId: botUserId, name: trimmedTitle)
      return
    }

    guard let chatId = peer.asThreadId() else {
      cancelEditingTitle()
      return
    }

    let nextEmoji = Self.normalizedEmoji(emojiDraft)
    let shouldUpdateTitle = trimmedTitle != title
    let shouldUpdateEmoji = nextEmoji != resolvedEmoji()

    if !shouldUpdateTitle && !shouldUpdateEmoji {
      cancelEditingTitle()
      return
    }

    if shouldUpdateTitle {
      title = trimmedTitle
      titleDraft = trimmedTitle
      refreshWindowTitle()
    }
    emojiDraft = nextEmoji ?? ""
    updateIconPeer(
      title: shouldUpdateTitle ? trimmedTitle : nil,
      emoji: nextEmoji,
      updatesEmoji: shouldUpdateEmoji
    )
    isEditingTitle = false
    isSavingTitle = true

    Task { [weak self] in
      guard let self else { return }
      defer { isSavingTitle = false }

      do {
        _ = try await Api.realtime.send(.updateChatInfo(
          chatID: chatId,
          title: shouldUpdateTitle ? trimmedTitle : nil,
          emoji: shouldUpdateEmoji ? (nextEmoji ?? "") : nil
        ))
      } catch {
        log.error("Failed to update chat info", error: error)
      }
    }
  }

  private func commitBotRename(botUserId: Int64, name: String) {
    guard isOwnedBotChat, name != title else {
      cancelEditingTitle()
      return
    }

    title = name
    titleDraft = name
    refreshWindowTitle()
    isEditingTitle = false
    isSavingTitle = true

    Task { [weak self] in
      guard let self else { return }
      defer { isSavingTitle = false }

      do {
        _ = try await Api.realtime.send(.updateBotProfile(botUserId: botUserId, name: name))
      } catch {
        log.error("Failed to rename bot", error: error)
        ToastCenter.shared.showError(String(localized: "Couldn’t rename bot. Please try again."))
        sync()
      }
    }
  }

  func update(contextSpaceId: Int64?) {
    guard self.contextSpaceId != contextSpaceId else { return }
    self.contextSpaceId = contextSpaceId
    updateSpaceSubscription()
    breadcrumb = resolvedBreadcrumb()
    refreshWindowTitle()
  }

  private func observe() {
    ComposeActions.shared.$actions
      .receive(on: DispatchQueue.main)
      .sink { [weak self] _ in
        self?.refreshStatus()
      }
      .store(in: &cancellables)

    if let userId = peer.asUserId() {
      ObjectCache.shared.getUserPublisher(id: userId)
        .receive(on: DispatchQueue.main)
        .sink { [weak self] _ in
          self?.sync()
        }
        .store(in: &cancellables)
    }

    if let chatId = peer.asThreadId() {
      ObjectCache.shared.getChatPublisher(id: chatId)
        .receive(on: DispatchQueue.main)
        .sink { [weak self] _ in
          self?.sync()
          self?.refreshRenameEligibility()
        }
        .store(in: &cancellables)
    } else if let chatId = loadedChat?.id {
      // A DM's own chat row carries settings such as its auto-delete period.
      ObjectCache.shared.getChatPublisher(id: chatId)
        .receive(on: DispatchQueue.main)
        .sink { [weak self] _ in
          self?.sync()
        }
        .store(in: &cancellables)
    }

    let stateObject = Api.realtime.stateObject
    displayedConnectionState = stateObject.displayedConnectionState

    stateObject.displayedConnectionStatePublisher
      .receive(on: DispatchQueue.main)
      .sink { [weak self] state in
        self?.displayedConnectionState = state
      }
      .store(in: &cancellables)
  }

  private func sync() {
    let nextTitle = resolvedTitle()
    if shouldApplyResolvedTitle(nextTitle) {
      title = nextTitle
    }
    if !isEditingTitle {
      titleDraft = title
      emojiDraft = resolvedEmoji() ?? ""
    }
    iconPeer = resolvedIconPeer()
    autoDeletePeriod = resolvedAutoDeletePeriod()
    showsInlineTeamBadge = resolvedInlineTeamBadgeVisibility()
    badgeSpaceID = contextSpaceId ?? resolvedChat()?.spaceId
    // Like Telegram, your own badges stay off your self-DM's title.
    badgeUser = peer.asUserId() == nil ? nil : resolvedUserInfo()?.user.nilIfCurrentUser
    updateParentChatSubscription()
    updateSpaceSubscription()
    breadcrumb = resolvedBreadcrumb()
    let chat = resolvedChat()
    reference = chat?.isReplyThread == true ? chat?.threadReference : nil
    refreshWindowTitle()
    refreshStatus()
  }

  private func refreshWindowTitle() {
    windowTitle = resolvedWindowTitle()
  }

  private func refreshStatus() {
    status = resolvedStatus()
  }

  private func resolvedWindowTitle() -> String {
    guard let space = loadedSpace else { return title }
    return "\(space.displayName) - \(title)"
  }

  private func resolvedTitle() -> String {
    if let user = resolvedUserInfo()?.user {
      return user.displayName
    }

    if let chat = resolvedChat() {
      return ReplyThreadTitleFallback.title(for: chat, anchorText: loadedAnchorText)
    }

    return peer.isThread ? String(localized: "Chat") : String(localized: "Direct Message")
  }

  private func resolvedInlineTeamBadgeVisibility() -> Bool {
    guard let peerUserID = peer.asUserId(),
          let user = resolvedUserInfo()?.user,
          user.id == peerUserID
    else { return false }

    return InlineTeamToolbarBadgeVisibility.shouldShow(
      for: user,
      includesDevelopmentPreview: Self.includesDevelopmentTeamBadgePreview
    )
  }

  private func shouldApplyResolvedTitle(_ nextTitle: String) -> Bool {
    guard ReplyThreadTitleFallback.isGenericFallback(nextTitle) else { return true }
    return title == String(localized: "Chat") || ReplyThreadTitleFallback.isGenericFallback(title)
  }

  private func resolvedIconPeer() -> ChatIcon.PeerType? {
    if let user = resolvedUserInfo() {
      return .user(user)
    }

    if let chat = resolvedChat() {
      return .chat(chat)
    }

    return nil
  }

  private func resolvedEmoji() -> String? {
    Self.normalizedEmoji(resolvedChat()?.emoji)
  }

  private func updateIconPeer(title: String?, emoji: String?, updatesEmoji: Bool) {
    guard var chat = resolvedChat() else { return }
    if let title {
      chat.title = title
    }
    if updatesEmoji {
      chat.emoji = emoji
    }
    loadedChat = chat
    iconPeer = .chat(chat)
  }

  private func resolvedStatus() -> Status {
    if let displayedConnectionState {
      return .text(displayedConnectionState.title.lowercased())
    }

    if let typingText = ComposeActions.shared.getTypingDisplayText(for: peer), !typingText.isEmpty {
      return .typing(Self.textForAnimatedStatus(typingText))
    }

    if let action = ComposeActions.shared.getComposeAction(for: peer)?.action, action != .typing {
      if action == .working {
        return .working("Working")
      }
      let activityText = ComposeActions.shared.getActivityDisplayText(for: peer) ?? action.toHumanReadable()
      if action == .recordingVoice {
        return .recordingVoice(Self.textForAnimatedStatus(activityText))
      }
      if let kind = SendingActivityGlyph.Kind(action) {
        return .sending(kind, Self.textForAnimatedStatus(activityText))
      }

      return .text(action.toHumanReadable())
    }

    if peer.isPrivate {
      if let user = resolvedUserInfo()?.user, let presence = BotOnlineStatus.subtitle(for: user) {
        return .text(presence)
      }
      if resolvedUserInfo()?.focus?.isActive() == true {
        return .text(Self.focusSubtitle(localTime: resolvedLocalTime()))
      }
      return resolvedLocalTime().map(Status.text) ?? .none
    }

    if resolvedChat() != nil {
      return .none
    }

    guard let user = resolvedUserInfo()?.user else { return .none }
    guard !user.isCurrentUser() else { return .none }

    guard let localTime = resolvedLocalTime(for: user) else {
      return .none
    }

    return .text(localTime)
  }

  /// "notifications silenced", with local time when that is shown too.
  static func focusSubtitle(localTime: String?) -> String {
    guard let localTime else { return String(localized: "notifications silenced") }
    return String(localized: "notifications silenced · \(localTime)")
  }

  private func resolvedUserInfo() -> UserInfo? {
    if let userId = peer.asUserId() {
      // The snapshot loaded at init covers the first frame; the cache takes over once loaded.
      return ObjectCache.shared.getCachedUser(id: userId) ?? loadedUserInfo
    }

    return loadedUserInfo
  }

  private func resolvedChat() -> Chat? {
    if let chatId = peer.asThreadId() {
      return ObjectCache.shared.getCachedChat(id: chatId) ?? loadedChat
    }

    return loadedChat
  }

  private func resolvedAutoDeletePeriod() -> Int? {
    guard let chatId = peer.asThreadId() ?? loadedChat?.id else { return nil }
    return (ObjectCache.shared.getCachedChat(id: chatId) ?? loadedChat)?.autoDeletePeriod
  }

  private func resolvedParentThread() -> ParentThread? {
    guard let chat = resolvedChat(), chat.isReplyThread, let parentChatId = chat.parentChatId else { return nil }
    let parent = ObjectCache.shared.getCachedChat(id: parentChatId) ?? loadedParentChat
    let peer = parentPeer(for: parent, parentChatId: parentChatId)
    let title = parent.map(parentTitle) ?? "Thread"
    return ParentThread(peer: peer, title: title, anchorMessageId: chat.parentMessageId)
  }

  private func resolvedBreadcrumb() -> Breadcrumb? {
    let breadcrumb = Breadcrumb(
      space: resolvedSpaceLink(),
      parentThread: resolvedParentThread()
    )
    return breadcrumb.isEmpty ? nil : breadcrumb
  }

  private func resolvedSpaceLink() -> SpaceLink? {
    guard let chatSpaceId = resolvedChat()?.spaceId else { return nil }
    guard chatSpaceId != contextSpaceId else { return nil }
    guard let space = loadedSpace, space.id == chatSpaceId else { return nil }
    return SpaceLink(id: chatSpaceId, title: space.displayName)
  }

  private func parentTitle(for chat: Chat) -> String {
    if chat.type == .privateChat {
      if let userInfo = parentUserInfo(for: chat) {
        return userInfo.user.displayName
      }
      return String(localized: "Direct Message")
    }

    return ReplyThreadTitleFallback.title(for: chat, anchorText: nil)
  }

  private func parentPeer(for chat: Chat?, parentChatId: Int64) -> Peer {
    guard chat?.type == .privateChat else {
      return .thread(id: parentChatId)
    }

    if let userId = loadedParentPeerUserId ?? loadedParentUserInfo?.id ?? chat?.peerUserId {
      return .user(id: userId)
    }

    return .thread(id: parentChatId)
  }

  private func parentUserInfo(for chat: Chat) -> UserInfo? {
    if let loadedParentUserInfo {
      return loadedParentUserInfo
    }

    guard let userId = loadedParentPeerUserId ?? chat.peerUserId else { return nil }
    ObjectCache.shared.warm(.user(userId))
    return ObjectCache.shared.getCachedUser(id: userId)
  }

  private func resolvedLocalTime(for user: User? = nil) -> String? {
    let user = user ?? resolvedUserInfo()?.user
    guard let user else { return nil }
    guard let timeZone = user.timeZone, !TimeZoneFormatter.shared.matchesViewer(timeZoneId: timeZone) else { return nil }
    guard let text = TimeZoneFormatter.shared.formatTimeZoneInfo(userTimeZoneId: timeZone), !text.isEmpty else {
      return nil
    }
    return text
  }

  private func updateParentChatSubscription() {
    guard let parentChatId = resolvedChat()?.parentChatId else {
      parentChatCancellable?.cancel()
      parentChatCancellable = nil
      observedParentChatId = nil
      return
    }

    guard observedParentChatId != parentChatId else { return }
    observedParentChatId = parentChatId

    parentChatCancellable?.cancel()
    parentChatCancellable = ObjectCache.shared.getChatPublisher(id: parentChatId)
      .receive(on: DispatchQueue.main)
      .sink { [weak self] _ in
        self?.breadcrumb = self?.resolvedBreadcrumb()
      }
  }

  private func updateSpaceSubscription() {
    let spaceId = resolvedSpaceId()
    guard observedSpaceId != spaceId else { return }

    spaceCancellable?.cancel()
    spaceCancellable = nil
    observedSpaceId = spaceId
    loadedSpace = nil

    guard let spaceId else { return }

    // A seeded space is shown now and the observation starts off the main thread; otherwise its
    // first fetch runs synchronously so the breadcrumb is right on the first frame.
    let seeded = seededSpace?.id == spaceId ? seededSpace : nil
    seededSpace = nil
    if let seeded {
      loadedSpace = seeded
    }

    let observation = ValueObservation.tracking { db in
      try Space.fetchOne(db, id: spaceId)
    }
    let onError: @MainActor @Sendable (Error) -> Void = { [weak self] error in
      Log.shared.error("Failed to observe window title space \(spaceId): \(error)")
      self?.observedSpaceId = nil
    }
    let onChange: @MainActor @Sendable (Space?) -> Void = { [weak self] space in
      self?.loadedSpace = space
      self?.breadcrumb = self?.resolvedBreadcrumb()
      self?.refreshWindowTitle()
    }
    spaceCancellable = if seeded == nil {
      observation.start(in: db.reader, scheduling: .immediate, onError: onError, onChange: onChange)
    } else {
      observation.start(in: db.reader, scheduling: .mainActor, onError: onError, onChange: onChange)
    }
  }

  private func resolvedSpaceId() -> Int64? {
    resolvedChat()?.spaceId ?? contextSpaceId
  }

  private func loadSnapshot() {
    snapshotTask?.cancel()
    snapshotTask = Task { [weak self] in
      guard let self else { return }

      do {
        let peer = self.peer
        let snapshot = try await db.reader.read { db in
          try Self.fetchSnapshot(peer: peer, db: db)
        }
        guard !Task.isCancelled else { return }
        apply(snapshot)
        sync()
      } catch is CancellationError {
        return
      } catch {
        log.error("Failed to load toolbar title snapshot", error: error)
      }
    }
  }

  private func loadInitialSnapshot() {
    guard let snapshot = try? db.reader.read({ db in
      try Self.fetchSnapshot(peer: peer, db: db)
    }) else { return }

    apply(snapshot)
  }

  private func apply(_ snapshot: Snapshot) {
    loadedChat = snapshot.chat
    loadedParentChat = snapshot.parentChat
    loadedParentUserInfo = snapshot.parentUserInfo
    loadedParentPeerUserId = snapshot.parentPeerUserId
    loadedAnchorText = snapshot.anchorText
    loadedUserInfo = snapshot.userInfo
    seededSpace = snapshot.space
  }

  nonisolated static func fetchSnapshot(
    peer: Peer,
    db: Database
  ) throws -> Snapshot {
    switch peer {
    case let .thread(chatId):
      let chat = try Chat.fetchOne(db, id: chatId)
      let parentChat: Chat?
      if let parentChatId = chat?.parentChatId {
        parentChat = try Chat.fetchOne(db, id: parentChatId)
      } else {
        parentChat = nil
      }
      let parentDialog = try parentChat.flatMap { parentChat in
        try Dialog
          .filter(Column("chatId") == parentChat.id)
          .fetchOne(db)
      }
      let parentPeerUserId = parentDialog?.peerUserId ?? parentChat?.peerUserId
      let parentUserInfo = try parentPeerUserId.flatMap { userId in
        try User
          .userInfoQuery()
          .filter(Column("id") == userId)
          .fetchOne(db)
      }
      let anchorText: String?
      if let chat {
        anchorText = try ReplyThreadTitleFallback.anchorText(for: chat, db: db)
      } else {
        anchorText = nil
      }
      let space = try chat?.spaceId.flatMap { try Space.fetchOne(db, id: $0) }
      return Snapshot(
        chat: chat,
        userInfo: nil,
        parentChat: parentChat,
        parentUserInfo: parentUserInfo,
        parentPeerUserId: parentPeerUserId,
        anchorText: anchorText,
        space: space
      )
    case .user:
      let item = try Dialog
        .spaceChatItemQueryForUser()
        .filter(id: Dialog.getDialogId(peerId: peer))
        .fetchOne(db)
      let space = try item?.chat?.spaceId.flatMap { try Space.fetchOne(db, id: $0) }
      return Snapshot(
        chat: item?.chat,
        userInfo: item?.userInfo,
        parentChat: nil,
        parentUserInfo: nil,
        parentPeerUserId: nil,
        anchorText: nil,
        space: space
      )
    }
  }

  private func refreshRenameEligibility() {
    renameEligibilityTask?.cancel()
    renameEligibilityTask = Task { [weak self] in
      guard let self else { return }
      let canRename = await resolveCanRename()
      guard !Task.isCancelled else { return }
      self.canRename = canRename
    }
  }

  private func resolveCanRename() async -> Bool {
    guard let currentUserId = Auth.shared.getCurrentUserId() else { return false }

    do {
      return try await db.reader.read { db in
        try ChatRenamePermission.canRename(peer: peer, currentUserId: currentUserId, db: db)
      }
    } catch is CancellationError {
      return false
    } catch {
      log.error("Failed to check chat rename eligibility", error: error)
      return false
    }
  }

  private static func normalizedEmoji(_ emoji: String?) -> String? {
    guard let emoji else { return nil }
    let trimmed = emoji.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let first = trimmed.first else { return nil }
    return String(first)
  }

  private static func textForAnimatedStatus(_ text: String) -> String {
    var trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    while trimmed.hasSuffix(".") {
      trimmed.removeLast()
    }
    return trimmed
  }

  private static var includesDevelopmentTeamBadgePreview: Bool {
    #if DEBUG || DEBUG_BUILD || DEVBUILD_REQUIRES_SCRIPT
    true
    #else
    false
    #endif
  }
}

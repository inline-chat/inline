import Auth
import Combine
import InlineKit
import InlineTheme
import InlineUI
import Logger
import RealtimeV2
import SwiftUI
import Translation
import UIKit

/// A complete dependency boundary for a `ChatView` hosted by a context-menu preview.
/// UIKit presents the preview in a separate tree, so inherited app dependencies are
/// not reliable unless the preview root explicitly receives and installs them.
struct ChatContextMenuPreview: View {
  let peer: Peer
  let contextSpaceID: Int64?
  let router: Router
  let data: DataManager
  let themeManager: ThemeManager
  let notificationSettings: NotificationSettingsManager
  let realtimeState: RealtimeState
  let realtimeV2: RealtimeV2
  let appDatabase: AppDatabase

  var body: some View {
    ChatView(
      peer: peer,
      contextSpaceId: contextSpaceID,
      onOpenSpace: { _ in },
      preview: true
    )
    .environment(router)
    .environmentObject(data)
    .environmentObject(themeManager)
    .environmentObject(notificationSettings)
    .environmentObject(realtimeState)
    .environment(\.realtimeV2, realtimeV2)
    .appDatabase(appDatabase)
    .frame(idealWidth: 340, idealHeight: 480)
  }
}

struct ChatView: View {
  var peerId: Peer
  var contextSpaceId: Int64?
  let onOpenSpace: (Int64) -> Void
  private let preview: Bool
  private let focusMessageID: Int64?
  private let focusMessageExactly: Bool
  private let autoCleanupUntitledEmptyThreadOnBack: Bool

  @AppStorage(ChatToolbarBackgroundMode.key)
  private var toolbarBackgroundMode = ChatToolbarBackgroundMode.initialValue
  @State var navBarHeight: CGFloat = 0
  @State private var pageState: PageState = .initial
  @State private var attemptedUntitledCleanupOnExit = false
  @State private var activeChatToken: MessagesPublisher.ActiveChatToken?
  @State private var isVisible = false
  @State private var userGroupMentionTarget: UserGroupMentionTarget?
  @State private var botAgentMentionTarget: BotAgentMentionTarget?
  @State private var botChatSettingsCoordinator: BotChatSettingsCoordinator
  @State private var isBotChatSettingsPresented = false
  @State private var translationPlacement: ChatTranslationPlacement
  @State private var presentedChatInfo: SpaceChatItem?
  @State private var renameRequested = false
  @State private var shownMessageRequest: ShownMessageRequest?
  @State private var searchRequestRevision = 0
  /// Search asked for from chat info; it opens once the sheet is gone and the chat can take the keyboard.
  @State private var searchesAfterChatInfo = false
  @State private var initialMessages: InitialMessages
  @Namespace private var chatInfoTransition

  @EnvironmentStateObject var fullChatViewModel: FullChatViewModel

  @EnvironmentObject var data: DataManager
  @EnvironmentObject private var themeManager: ThemeManager
  @EnvironmentObject private var notificationSettings: NotificationSettingsManager
  @EnvironmentObject private var realtimeState: RealtimeState

  @ObservedObject private var botAccess = AgentGrantStore.shared
  @State private var botOwnerLoadedGeneration = 0

  @Environment(Router.self) var router
  @Environment(\.scenePhase) var scenePhase
  @Environment(\.realtimeV2) var realtimeV2
  @Environment(\.colorScheme) var colorScheme
  @Environment(\.appDatabase) private var appDatabase

  static let formatter = RelativeDateTimeFormatter()

  enum PageState {
    case initial
    case loading
    case loaded
    case error(Error)
  }

  private enum RenderState {
    case content
    case loading
    case error(Error)
  }

  private enum ChatLoadError: Error {
    case unavailable
  }

  private enum ChatTranslationPlacement {
    case toolbar
    case moreMenu
  }

  private var translationInToolbar: Binding<Bool> {
    Binding(
      get: { translationPlacement == .toolbar },
      set: { inToolbar in
        guard !preview else { return }
        translationPlacement = inToolbar ? .toolbar : .moreMenu
      }
    )
  }

  private enum TransitionID: Hashable {
    case chatInfo
  }

  /// The first message window the list is built from.
  private enum InitialMessages {
    /// A read for this chat is still running; the list waits for it off the main thread.
    case pending
    /// Nil when nothing was read ahead or the read failed; the window is then read as the list is built.
    case ready(MessagesProgressiveViewModel.InitialState?)

    /// Built in the first frame: from a window read before navigation, or, when nothing read
    /// ahead (an iPad sidebar selection, notifications, deep links, restoration, previews), by reading it
    /// synchronously as the list is built (`ChatViewUIKit`) rather than showing an empty chat.
    @MainActor
    static func firstFrame(for peer: Peer) -> InitialMessages {
      let preparation = ChatOpenPreparation.shared
      if let state = preparation.readyState(for: peer) { return .ready(state) }
      return preparation.isPreparing(peer: peer) ? .pending : .ready(nil)
    }
  }

  init(
    peer: Peer,
    contextSpaceId: Int64? = nil,
    onOpenSpace: @escaping (Int64) -> Void,
    preview: Bool = false,
    focusMessageID: Int64? = nil,
    focusMessageExactly: Bool = false,
    autoCleanupUntitledEmptyThreadOnBack: Bool = false
  ) {
    peerId = peer
    self.contextSpaceId = contextSpaceId
    self.onOpenSpace = onOpenSpace
    self.preview = preview
    self.focusMessageID = focusMessageID
    self.focusMessageExactly = focusMessageExactly
    self.autoCleanupUntitledEmptyThreadOnBack = autoCleanupUntitledEmptyThreadOnBack
    _botChatSettingsCoordinator = State(initialValue: BotChatSettingsCoordinator(peer: peer))
    _translationPlacement = State(initialValue: TranslationRelevance.isRelevant(peer) ? .toolbar : .moreMenu)
    _initialMessages = State(initialValue: .firstFrame(for: peer))
    _fullChatViewModel = EnvironmentStateObject { env in
      FullChatViewModel(db: env.appDatabase, peer: peer)
    }
  }

  /// Shows an agent's answer to a pressed Agent Settings item, such as opening
  /// its dashboard, even after the sheet closes.
  private static func presentBotSettingsAnswers(from coordinator: BotChatSettingsCoordinator) {
    coordinator.responseUiHandler = { ui, pressedAt in
      MessageActionPerformer.presentResponse(ui, pressedAt: pressedAt)
    }
  }

  /// What replaces the composer when this is a chat with a bot the viewer
  /// can't message. Nil for everything else, including "not known yet".
  private var botNoAccessNotice: BotNoAccessNotice? {
    _ = botOwnerLoadedGeneration
    guard !preview, case .user = peerId, let bot = fullChatViewModel.peerUser, bot.bot == true else { return nil }
    let access = botAccess.access(botUserID: bot.id)
    let owner = access.flatMap { ObjectCache.shared.getCachedUser(id: $0.ownerUserID)?.user }
    return BotNoAccessNotice.make(bot: bot, access: access, owner: owner)
  }

  /// An agent DM's working folder for the header. Compose keeps its own
  /// settings copy; both see a change confirmed through either.
  private var agentFolder: ChatAgentFolder? {
    guard fullChatViewModel.peerUser?.bot == true,
          let document = botChatSettingsCoordinator.selectedState.document,
          let title = document.folderTitle
    else { return nil }
    return ChatAgentFolder(title: title, options: document.folderOptions, selection: document.selectedFolderID)
  }

  private func selectAgentFolder(_ id: String) {
    guard let itemID = botChatSettingsCoordinator.selectedState.document?.folderItemID else { return }
    botChatSettingsCoordinator.invoke(itemID: itemID, value: .string(id))
  }

  var body: some View {
    ZStack(alignment: .top) {
      chatContent
      if !preview {
        if #available(iOS 27.0, *), toolbarBackgroundMode == .hard {
          ChatToolbarHardBackgroundView(navBarHeight: $navBarHeight)
        } else {
          ChatViewHeader(navBarHeight: $navBarHeight)
        }
      }
      renderOverlay
    }
    .voicePlaybackChatPlaceholder(router: router, peer: peerId, isPlaceholder: !preview && fullChatViewModel.chat == nil)
    .toolbarColorScheme(colorScheme == .dark ? .dark : .light, for: .navigationBar)
    .toolbarBackground(.hidden, for: .navigationBar)
    .toolbarTitleDisplayMode(.inline)
    .hideTabBarIfNeeded(!preview)
    .toolbarRole(.editor)
    .toolbar {
      if !preview {
        // Actions need a readable chat; one you can't open keeps only its title.
        if !isUnavailable {
        if translationPlacement == .toolbar {
          ToolbarItem(placement: .primaryAction) {
            TranslationButton(peer: peerId, activeColor: themeManager.accentColor)
          }

          if #available(iOS 26.0, *), peerId.isPrivate {
            ToolbarSpacer(.fixed, placement: .primaryAction)
          }
        }

        if peerId.isPrivate {
          ToolbarItem(placement: .primaryAction) {
            NudgeButton(
              peer: peerId,
              chatId: fullChatViewModel.chat?.id
            )
          }

          if #available(iOS 26.0, *) {
            ToolbarSpacer(.fixed, placement: .primaryAction)
          }
        }

        ToolbarItem(placement: .primaryAction) {
          ChatToolbarMoreMenuHost(
            peer: peerId,
            chat: fullChatViewModel.chat,
            dialog: fullChatViewModel.chatItem?.dialog,
            includesTranslationAction: translationPlacement == .moreMenu,
            router: router,
            realtimeV2: realtimeV2,
            notificationSettings: notificationSettings,
            database: appDatabase,
            currentUserId: Auth.shared.getCurrentUserId(),
            searchChat: { searchRequestRevision &+= 1 },
          ) {
            guard let chatItem = fullChatViewModel.chatItem else { return }
            presentedChatInfo = chatItem
          }
          .id("\(fullChatViewModel.chat?.id ?? 0):\(fullChatViewModel.chat?.spaceId ?? 0)")
        }

        if botChatSettingsCoordinator.isToolbarVisible {
          ToolbarItem(placement: .primaryAction) {
            Button {
              isBotChatSettingsPresented = true
            } label: {
              Label("Agent Settings", systemImage: "slider.horizontal.3")
            }
            .accessibilityLabel("Agent Settings")
          }
        }
        }

        if #available(iOS 26.0, *) {
          ToolbarItem(placement: .principal) {
            if isUnavailable {
              ChatUnavailableToolbarTitle(peer: peerId)
            } else {
            ChatToolbarLeadingView(
              peerId: peerId,
              contextSpaceId: contextSpaceId,
              router: router,
              fullChatViewModel: fullChatViewModel,
              realtimeState: realtimeState,
              agentFolder: agentFolder,
              onSelectAgentFolder: selectAgentFolder,
              onOpenSpace: onOpenSpace,
              onOpenChatInfo: { presentedChatInfo = $0 }
            )
            .matchedTransitionSource(id: TransitionID.chatInfo, in: chatInfoTransition)
            }
          }
          .sharedBackgroundVisibility(.hidden)
        } else {
          ToolbarItem(placement: .topBarLeading) {
            if isUnavailable {
              ChatUnavailableToolbarTitle(peer: peerId)
            } else {
            ChatToolbarLeadingView(
              peerId: peerId,
              contextSpaceId: contextSpaceId,
              router: router,
              fullChatViewModel: fullChatViewModel,
              realtimeState: realtimeState,
              agentFolder: agentFolder,
              onSelectAgentFolder: selectAgentFolder,
              onOpenSpace: onOpenSpace,
              onOpenChatInfo: { presentedChatInfo = $0 }
            )
            .matchedTransitionSource(id: TransitionID.chatInfo, in: chatInfoTransition)
            }
          }
        }
      }
    }
    .task {
      await fetchChatIfNeeded()
    }
    .task {
      if case .pending = initialMessages {
        initialMessages = .ready(await ChatOpenPreparation.shared.state(for: peerId))
      }
    }
    .task(id: fullChatViewModel.chatItem?.dialog.id) {
      guard !preview, fullChatViewModel.chatItem?.dialog != nil else { return }
      botChatSettingsCoordinator.startObservingDiscoveryScope(in: appDatabase)
      await botChatSettingsCoordinator.warmUp()
    }
    // A chat mostly in a language the user doesn't read shows the button; that is the suggestion.
    // Dismissing translation in the chat moves it back to the menu the next time the chat opens.
    .trackingTranslationRelevance(for: peerId, isRelevant: translationInToolbar)
    .sheet(isPresented: $isBotChatSettingsPresented) {
      BotChatSettingsSheet(coordinator: botChatSettingsCoordinator)
        .toastView()
        .onAppear { Self.presentBotSettingsAnswers(from: botChatSettingsCoordinator) }
    }
    .sheet(item: $presentedChatInfo, onDismiss: chatInfoDismissed) { chatItem in
      chatInfoSheet(chatItem)
    }
    .onAppear {
      guard !preview else { return }
      isVisible = true
      updateMessageUpdateActivation()
    }
    .onChange(of: peerId) { _, newPeer in
      guard !preview else { return }
      isBotChatSettingsPresented = false
      botChatSettingsCoordinator.cancel()
      botChatSettingsCoordinator = BotChatSettingsCoordinator(peer: newPeer)
      updateMessageUpdateActivation()
    }
    .onChange(of: router.presentationResetRevision) { _, _ in
      handlePresentationReset()
    }
    .onChange(of: fullChatViewModel.chat?.id) { _, chatId in
      guard chatId != nil else { return }
      pageState = .loaded
    }
    .onDisappear {
      guard !preview else { return }
      isVisible = false
      botChatSettingsCoordinator.cancel()
      updateMessageUpdateActivation()
      scheduleUntitledThreadCleanupIfNeeded()
    }
    .onChange(of: scenePhase) { _, newPhase in
      handleScenePhaseChange(newPhase)
    }
    .onReceive(NotificationCenter.default.publisher(for: Notification.Name("NavigationBarHeight"))) { notification in
      guard !preview else { return }
      if let height = notification.userInfo?["navBarHeight"] as? CGFloat {
        navBarHeight = height
      }
    }
    .onReceive(
      NotificationCenter.default
        .publisher(for: Notification.Name("chatDeletedNotification"))
    ) { notification in
      // The iPad root removes every affected route and history entry once.
      // Keep the existing local pop for the phone's non-history navigation.
      guard !preview, !router.tracksHistory else { return }
      if let chatId = notification.userInfo?["chatId"] as? Int64,
         chatId == fullChatViewModel.chat?.id ?? 0
      {
        router.pop()
      }
    }
    .onReceive(
      NotificationCenter.default
        .publisher(for: Notification.Name("MentionTapped"))
    ) { notification in
      guard canHandleGlobalNavigation else { return }
      if let userId = notification.userInfo?["userId"] as? Int64 {
        router.openPrimaryDestination(.chat(peer: .user(id: userId)))
      }
    }
    .onReceive(
      NotificationCenter.default
        .publisher(for: .userGroupMentionTapped)
    ) { notification in
      handleUserGroupMention(notification)
    }
    .sheet(item: $userGroupMentionTarget) { target in
      UserGroupMembersSheet(target: target)
    }
    .onReceive(
      NotificationCenter.default.publisher(for: .botAgentMentionTapped)
    ) { notification in
      handleBotAgentMention(notification)
    }
    .sheet(item: $botAgentMentionTarget) { target in
      BotAgentProfileSheet(target: target)
    }
    .onReceive(
      NotificationCenter.default
        .publisher(for: Notification.Name("NavigateToUser"))
    ) { notification in
      guard canHandleGlobalNavigation else { return }
      if let userId = notification.userInfo?["userId"] as? Int64 {
        openUserFromAvatar(userId)
      }
    }
    .onReceive(
      NotificationCenter.default
        .publisher(for: Notification.Name("NavigateToForwardedMessage"))
    ) { notification in
      handleNavigateToForwardedMessage(notification)
    }
    .onReceive(
      NotificationCenter.default
        .publisher(for: Notification.Name("NavigateToForwardDestination"))
    ) { notification in
      guard canHandleGlobalNavigation, isFromThisWindow(notification) else { return }
      let targetPeer: Peer? = if let userId = notification.userInfo?["peerUserId"] as? Int64 {
        .user(id: userId)
      } else if let threadId = notification.userInfo?["peerThreadId"] as? Int64 {
        .thread(id: threadId)
      } else {
        nil
      }

      guard let targetPeer, targetPeer != peerId else { return }
      router.openPrimaryDestination(.chat(peer: targetPeer))
    }
    .onReceive(
      NotificationCenter.default
        .publisher(for: .navigateToThreadLink)
    ) { notification in
      guard canHandleGlobalNavigation else { return }
      let targetPeer: Peer? = if let userId = notification.userInfo?["peerUserId"] as? Int64 {
        .user(id: userId)
      } else if let threadId = notification.userInfo?["peerThreadId"] as? Int64 {
        .thread(id: threadId)
      } else {
        nil
      }

      guard let targetPeer, targetPeer != peerId else { return }
      router.openPrimaryDestination(.chat(peer: targetPeer))
    }
    .onReceive(
      NotificationCenter.default
        .publisher(for: .navigateToReplyThread)
    ) { notification in
      guard canHandleGlobalNavigation else { return }
      let targetPeer: Peer? = if let userId = notification.userInfo?["peerUserId"] as? Int64 {
        .user(id: userId)
      } else if let threadId = notification.userInfo?["peerThreadId"] as? Int64 {
        .thread(id: threadId)
      } else {
        nil
      }

      guard let targetPeer, targetPeer != peerId else { return }
      // On iPad a thread opens as the primary chat with history, as thread links do. Pushed onto the
      // detail stack, the sidebar selection followed it and the split view popped it before it showed.
      router.openPrimaryDestination(.chat(peer: targetPeer))
    }
    .onReceive(NotificationCenter.default.publisher(for: .mediaSendFailed)) { notification in
      handleMediaSendFailure(notification)
    }
    .environmentObject(fullChatViewModel)
    .environment(router)
  }

  /// Whether navigation asked for in a message is for this window. The ones that don't say which window they
  /// came from reach every window.
  private func isFromThisWindow(_ notification: Notification) -> Bool {
    guard let scene = notification.object as? UIWindowScene, let ownScene = router.windowScene else { return true }
    return scene === ownScene
  }

  private var canHandleGlobalNavigation: Bool {
    guard !preview else { return false }
    guard router.tracksHistory else { return true }
    return isVisible && router.selectedTabPath.last?.sidebarPeer == peerId
  }

  private func handleScenePhaseChange(_ newPhase: ScenePhase) {
    updateMessageUpdateActivation()
    guard !preview,
          newPhase == .active,
          fullChatViewModel.chat != nil,
          case .loaded = pageState
    else { return }
    fullChatViewModel.refetchHistoryOnly()
  }

  private func chatInfoSheet(_ chatItem: SpaceChatItem) -> some View {
    NavigationStack {
      ChatInfoView(
        chatItem: chatItem,
        isPresentedModally: true,
        initiallyEditingInfo: renameRequested,
        showMessageInPresentingChat: { peer, messageID in
          showMessageFromOwnInfo(peer: peer, messageID: messageID)
        },
        // This sheet also shows other chats' info, such as a bot's from its avatar.
        searchPresentingChat: chatItem.peerId == peerId ? { searchesAfterChatInfo = true } : nil
      )
    }
    // The root's toasts sit under this sheet; chat info's own (auto-delete's undo countdown) show here.
    .toastView()
    .navigationTransition(.zoom(sourceID: TransitionID.chatInfo, in: chatInfoTransition))
    .presentationDetents([.large])
    .presentationDragIndicator(.hidden)
  }

  private func chatInfoDismissed() {
    renameRequested = false
    guard searchesAfterChatInfo else { return }
    searchesAfterChatInfo = false
    searchRequestRevision &+= 1
  }

  /// A message this chat's own info asked to show. The revision is the router's at the request,
  /// so a later presentation reset doesn't scroll back to it.
  private struct ShownMessageRequest: Equatable {
    let messageID: Int64
    let revision: Int
    /// The route's own message when the request was made.
    let routeMessageID: Int64?
  }

  /// A route that brings a different message of its own takes over from a jump asked for here.
  private var activeShownMessageRequest: ShownMessageRequest? {
    guard let shownMessageRequest, shownMessageRequest.routeMessageID == focusMessageID else { return nil }
    return shownMessageRequest
  }

  /// Show in Chat from this chat's info sheet on the phone: the chat is the screen under the
  /// sheet, so it jumps to the message here. Pushing it again left Back on the same chat.
  /// The wide layout keeps routing it, so its history records the visit.
  private func showMessageFromOwnInfo(peer: Peer, messageID: Int64) -> Bool {
    guard !preview, !router.tracksHistory, peer == peerId,
          router.selectedTabPath.last?.chatPeer == peerId
    else { return false }
    shownMessageRequest = ShownMessageRequest(
      messageID: messageID, revision: router.presentationResetRevision, routeMessageID: focusMessageID
    )
    return true
  }

  private func handlePresentationReset() {
    guard !preview, router.selectedTabPath.last?.chatPeer == peerId else { return }
    isBotChatSettingsPresented = false
    presentedChatInfo = nil
    userGroupMentionTarget = nil
    botAgentMentionTarget = nil
  }

  private func handleMediaSendFailure(_ notification: Notification) {
    guard !preview else { return }
    guard let chatId = notification.userInfo?["chatId"] as? Int64,
          chatId == fullChatViewModel.chat?.id
    else { return }

    let message = notification.userInfo?["message"] as? String ?? "Couldn't send attachment."
    ToastManager.shared.showToast(
      message,
      type: .error,
      systemImage: "exclamationmark.triangle.fill"
    )
  }

  /// A bot's avatar opens its chat info, where its status, access and
  /// settings are. People's avatars, and bots without a local chat, open the chat.
  private func openUserFromAvatar(_ userId: Int64) {
    if let item = FullChatViewModel.cachedChatItem(peer: .user(id: userId)),
       item.userInfo?.user.bot == true
    {
      presentedChatInfo = item
      return
    }
    router.openPrimaryDestination(.chat(peer: Peer.user(id: userId)))
  }

  private func handleUserGroupMention(_ notification: Notification) {
    guard !preview else { return }
    guard var target = notification.userInfo?["target"] as? UserGroupMentionTarget else { return }
    if target.spaceId == nil {
      target.spaceId = contextSpaceId ?? fullChatViewModel.chat?.spaceId
    }
    userGroupMentionTarget = target
  }

  private func handleBotAgentMention(_ notification: Notification) {
    guard !preview else { return }
    guard let target = notification.userInfo?["target"] as? BotAgentMentionTarget,
          target.peer == peerId
    else { return }
    botAgentMentionTarget = target
  }

  private func handleNavigateToForwardedMessage(_ notification: Notification) {
    guard canHandleGlobalNavigation, isFromThisWindow(notification) else { return }
    guard let messageId = notification.userInfo?["messageId"] as? Int64 else { return }

    let targetPeer: Peer? = if let userId = notification.userInfo?["peerUserId"] as? Int64 {
      .user(id: userId)
    } else if let threadId = notification.userInfo?["peerThreadId"] as? Int64 {
      .thread(id: threadId)
    } else {
      nil
    }

    guard let targetPeer else { return }

    if targetPeer == peerId, let chatId = fullChatViewModel.chat?.id {
      if router.tracksHistory {
        router.openPrimaryDestination(.chatMessage(peer: targetPeer, messageID: messageId))
      } else {
        postScrollToMessage(messageId, chatId: chatId)
      }
      return
    }

    Task { @MainActor in
      if let chat = try? Chat.getByPeerId(peerId: targetPeer) {
        guard canHandleGlobalNavigation else { return }
        if router.tracksHistory {
          router.openPrimaryDestination(.chatMessage(peer: targetPeer, messageID: messageId))
        } else {
          router.push(.chat(peer: targetPeer))
          postScrollToMessage(messageId, chatId: chat.id, delay: 0.25)
        }
        return
      }

      do {
        _ = try await realtimeV2.send(.getChat(peer: targetPeer))
      } catch {
        Log.shared.error("NavigateToForwardedMessage: getChat failed for peer \(targetPeer)", error: error)
      }

      if let chat = try? Chat.getByPeerId(peerId: targetPeer) {
        guard canHandleGlobalNavigation else { return }
        if router.tracksHistory {
          router.openPrimaryDestination(.chatMessage(peer: targetPeer, messageID: messageId))
        } else {
          router.push(.chat(peer: targetPeer))
          postScrollToMessage(messageId, chatId: chat.id, delay: 0.25)
        }
        return
      }

      ToastManager.shared.showToast(
        String(localized: "You don't have access to that chat"),
        type: .error,
        systemImage: "exclamationmark.triangle"
      )
      Log.shared.error("NavigateToForwardedMessage: missing chat for peer \(targetPeer)")
    }
  }

  @MainActor
  private func postScrollToMessage(
    _ messageId: Int64,
    chatId: Int64,
    delay: TimeInterval = 0
  ) {
    let post = {
      NotificationCenter.default.post(
        name: Notification.Name("ScrollToRepliedMessage"),
        object: nil,
        userInfo: [
          "repliedToMessageId": messageId,
          "chatId": chatId,
        ]
      )
    }

    if delay > 0 {
      DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: post)
    } else {
      post()
    }
  }

  @MainActor
  private func updateMessageUpdateActivation() {
    if !preview, isVisible, scenePhase == .active {
      activateMessageUpdates()
    } else {
      deactivateMessageUpdates()
    }
  }

  @MainActor
  private func activateMessageUpdates() {
    if let activeChatToken, activeChatToken.peer == peerId { return }
    deactivateMessageUpdates()
    activeChatToken = MessagesPublisher.shared.activateChat(peer: peerId)
  }

  @MainActor
  private func deactivateMessageUpdates() {
    guard let token = activeChatToken else { return }
    MessagesPublisher.shared.deactivateChat(token)
    activeChatToken = nil
  }

  @MainActor
  private func fetchChatIfNeeded() async {
    if fullChatViewModel.chat != nil {
      pageState = .loaded
      if !preview {
        fullChatViewModel.refetchHistoryOnly()
      }
      return
    }

    pageState = .loading
    do {
      let chat = try await fullChatViewModel.ensureChat()
      if chat != nil || fullChatViewModel.chat != nil {
        pageState = .loaded
        if !preview {
          fullChatViewModel.refetchHistoryOnly()
        }
      } else {
        pageState = .error(ChatLoadError.unavailable)
      }
    } catch {
      if fullChatViewModel.chat != nil {
        pageState = .loaded
      } else {
        pageState = .error(error)
      }
    }
  }

  @ViewBuilder
  private var chatContent: some View {
    if let chat = fullChatViewModel.chat, case let .ready(initialState) = initialMessages {
      ChatViewUIKit(
        peerId: peerId,
        chatId: chat.id,
        spaceId: chat.spaceId,
        draftMessage: fullChatViewModel.chatItem?.dialog.draftMessage,
        focusMessageID: activeShownMessageRequest?.messageID ?? focusMessageID,
        focusMessageExactly: activeShownMessageRequest == nil && focusMessageExactly,
        focusRequestRevision: activeShownMessageRequest?.revision ?? router.presentationResetRevision,
        collapsedMaxId: fullChatViewModel.chatItem?.dialog.collapsedMaxId,
        initialMessages: initialState,
        isPreview: preview,
        theme: themeManager.snapshot(variant: ThemeAppearanceVariant(colorScheme: colorScheme)),
        onRenameThread: {
          guard !preview, peerId.asThreadId() != nil else {
            ToastManager.shared.showToast(String(localized: "Only threads can be renamed."), type: .error)
            return false
          }
          // ChatInfo retains its participant/space-role fallback while an older
          // cached chat has no server-provided permission value yet.
          guard let item = fullChatViewModel.chatItem, item.chat?.canUpdateInfo != false else {
            ToastManager.shared.showToast(String(localized: "You can’t rename this thread."), type: .error)
            return false
          }
          renameRequested = true
          presentedChatInfo = item
          return true
        },
        noAccessNotice: botNoAccessNotice,
        onMessageBotOwner: { ownerUserID in
          router.openPrimaryDestination(.chat(peer: .user(id: ownerUserID)))
        },
        searchRequestRevision: searchRequestRevision
      )
      .task(id: fullChatViewModel.peerUser?.bot == true ? fullChatViewModel.peerUser?.id : nil) {
        // Opening a bot's chat asks again who can reach it; the stored answer shows meanwhile.
        guard let bot = fullChatViewModel.peerUser, bot.bot == true, !preview else { return }
        botAccess.refresh(botUserID: bot.id)
      }
      .task(id: botAccess.access(botUserID: fullChatViewModel.peerUser?.id ?? 0)?.ownerUserID) {
        // The notice names the owner; fetch them once if they aren't here yet.
        guard let ownerUserID = botAccess.access(botUserID: fullChatViewModel.peerUser?.id ?? 0)?.ownerUserID,
              ownerUserID > 0, ObjectCache.shared.getCachedUser(id: ownerUserID) == nil
        else { return }
        await ObjectCache.shared.ensure([.user(ownerUserID)])
        botOwnerLoadedGeneration &+= 1
      }
      // Respect the iPad detail column without changing phone or preview
      // safe-area behavior, including the existing keyboard handling.
      .edgesIgnoringSafeArea(router.usesSplitView && !preview ? .vertical : .all)
    }
  }

  @ViewBuilder
  private var renderOverlay: some View {
    switch renderState {
      case .content:
        EmptyView()
      case .loading:
        loadingOverlay
      case let .error(error):
        errorOverlay(error: error)
    }
  }

  private var isUnavailable: Bool {
    if case .error = renderState { return true }
    return false
  }

  private var renderState: RenderState {
    if fullChatViewModel.chat != nil {
      return .content
    }

    switch pageState {
      case .error(let error):
        return .error(error)
      case .initial, .loading, .loaded:
        return .loading
    }
  }

  private var loadingOverlay: some View {
    ZStack {
      Color.black.opacity(0.1)
        .ignoresSafeArea()

      ProgressView()
        .scaleEffect(1.2)
    }
  }

  /// A calm empty state rather than an error: the usual reason is a private
  /// thread someone linked before adding you.
  private func errorOverlay(error _: Error) -> some View {
    ContentUnavailableView {
      Label(
        peerId.isThread ? "Private Thread" : "Chat Unavailable",
        systemImage: peerId.isThread ? "lock" : "bubble.left"
      )
    } description: {
      Text(peerId.isThread
        ? "You don't have access to this thread. Ask someone in it to add you."
        : "This conversation isn't available to you.")
    } actions: {
      Button("Check Again") {
        Task { await fetchChatIfNeeded() }
      }
      .buttonStyle(.bordered)
      .buttonBorderShape(.capsule)
      .controlSize(.small)
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .background(Color(.systemBackground).ignoresSafeArea())
  }

  private func scheduleUntitledThreadCleanupIfNeeded() {
    guard autoCleanupUntitledEmptyThreadOnBack else { return }
    guard !attemptedUntitledCleanupOnExit else { return }

    Task { @MainActor in
      await Task.yield()
      guard !chatRouteStillPresent else { return }

      attemptedUntitledCleanupOnExit = true
      do {
        // A thread opened on a reserved id may still be on its way to the server, which can't
        // delete it before it exists.
        guard case let .thread(chatId) = peerId,
              try await Chat.waitUntilCreated(chatId: chatId, in: appDatabase)
        else { return }
        let didDelete = try await data.deleteThreadIfUntitledAndEmpty(peerId: peerId, canDelete: {
          // The wait and the eligibility reads suspend. The chat may have been reopened meanwhile.
          guard !chatRouteStillPresent else {
            attemptedUntitledCleanupOnExit = false
            return false
          }
          return true
        })
        if didDelete {
          // A failed deletion must preserve history. Remove confirmed deletions
          // here as well as at the root, without waiting for notification delivery.
          router.removeChatRoutes(for: peerId)
        }
      } catch {
        Log.shared.error("Failed to cleanup untitled empty thread on exit", error: error)
      }
    }
  }

  private var chatRouteStillPresent: Bool {
    // Includes a reopening that is still being prepared.
    let destinations = AppTab.allCases.flatMap { router[$0] } + [router.pendingPreparedDestination].compactMap(\.self)
    return destinations.contains { destination in
      switch destination {
      case let .chat(peer), let .externalChat(peer, _, _), let .chatMessage(peer, _), let .voiceMessage(peer, _):
        peer == peerId
      default:
        false
      }
    }
  }

}

private struct ChatToolbarMoreMenuHost: View {
  let peer: Peer
  let chat: Chat?
  let dialog: Dialog?
  let includesTranslationAction: Bool
  let router: Router
  let realtimeV2: RealtimeV2
  let notificationSettings: NotificationSettingsManager
  let database: AppDatabase
  let currentUserId: Int64?
  let searchChat: () -> Void
  let openChatInfo: () -> Void

  @ViewBuilder
  var body: some View {
    if let chat, chat.type == .thread, let spaceID = chat.spaceId {
      ChatToolbarObservedVisibilityMenu(
        peer: peer,
        chat: chat,
        dialog: dialog,
        includesTranslationAction: includesTranslationAction,
        router: router,
        realtimeV2: realtimeV2,
        notificationSettings: notificationSettings,
        database: database,
        currentUserId: currentUserId,
        searchChat: searchChat,
        openChatInfo: openChatInfo,
        spaceID: spaceID
      )
      .id("\(chat.id):\(spaceID)")
    } else {
      ChatToolbarMoreMenu(
        peer: peer,
        chat: chat,
        dialog: dialog,
        includesTranslationAction: includesTranslationAction,
        router: router,
        realtimeV2: realtimeV2,
        notificationSettings: notificationSettings,
        database: database,
        currentUserId: currentUserId,
        searchChat: searchChat,
        openChatInfo: openChatInfo,
        visibilityMembership: nil
      )
    }
  }
}

private struct ChatToolbarObservedVisibilityMenu: View {
  let peer: Peer
  let chat: Chat
  let dialog: Dialog?
  let includesTranslationAction: Bool
  let router: Router
  let realtimeV2: RealtimeV2
  let notificationSettings: NotificationSettingsManager
  let database: AppDatabase
  let currentUserId: Int64?
  let searchChat: () -> Void
  let openChatInfo: () -> Void

  @StateObject private var membershipStatus: SpaceMembershipStatusViewModel

  init(
    peer: Peer,
    chat: Chat,
    dialog: Dialog?,
    includesTranslationAction: Bool,
    router: Router,
    realtimeV2: RealtimeV2,
    notificationSettings: NotificationSettingsManager,
    database: AppDatabase,
    currentUserId: Int64?,
    searchChat: @escaping () -> Void,
    openChatInfo: @escaping () -> Void,
    spaceID: Int64
  ) {
    self.peer = peer
    self.chat = chat
    self.dialog = dialog
    self.includesTranslationAction = includesTranslationAction
    self.router = router
    self.realtimeV2 = realtimeV2
    self.notificationSettings = notificationSettings
    self.database = database
    self.currentUserId = currentUserId
    self.searchChat = searchChat
    self.openChatInfo = openChatInfo
    _membershipStatus = StateObject(wrappedValue: SpaceMembershipStatusViewModel(
      db: database,
      spaceId: spaceID
    ))
  }

  var body: some View {
    ChatToolbarMoreMenu(
      peer: peer,
      chat: chat,
      dialog: dialog,
      includesTranslationAction: includesTranslationAction,
      router: router,
      realtimeV2: realtimeV2,
      notificationSettings: notificationSettings,
      database: database,
      currentUserId: currentUserId,
      searchChat: searchChat,
      openChatInfo: openChatInfo,
      visibilityMembership: membershipStatus.membership
    )
    .task {
      await membershipStatus.refreshIfNeeded()
    }
  }
}

private struct ChatToolbarMoreMenu: View {
  @AppStorage(DeveloperMode.key) private var developerMode = false
  let peer: Peer
  let chat: Chat?
  let dialog: Dialog?
  let includesTranslationAction: Bool
  // Resolve this above the UIKit toolbar host. A required typed-environment lookup here can
  // transiently lose its value while the navigation bar reattaches during foregrounding.
  let router: Router
  let realtimeV2: RealtimeV2
  @ObservedObject var notificationSettings: NotificationSettingsManager
  let database: AppDatabase
  let currentUserId: Int64?
  let searchChat: () -> Void
  let openChatInfo: () -> Void
  let visibilityMembership: Member?

  @State private var transcriptTask: Task<Void, Never>?
  @State private var pendingTranscript: ChatTranscriptExport?
  @State private var showTranscriptScope = false
  @State private var showTranslationPopover = false
  @State private var showTranslationOptions = false
  @State private var showMakePublicAlert = false
  @State private var showMakePrivateSheet = false
  @State private var isAddingToInbox = false

  var body: some View {
    Menu {
      if includesTranslationAction {
        Button("Translate", systemImage: "translate") {
          showTranslationPopover = true
        }
      }

      if includesTranslationAction {
        Divider()
      }

      Button("Search", systemImage: "magnifyingglass", action: searchChat)
        .disabled(chat == nil)

      Button("Chat Info", systemImage: "info.circle", action: openChatInfo)

      if shouldOfferAddToInbox {
        Button {
          addToInbox()
        } label: {
          Label("Open", systemImage: "tray.and.arrow.down")
          Text("Add to Open Chats")
        }
        .disabled(isAddingToInbox)
      }

      if canChangeVisibility, let chat {
        Button(
          chat.isPublic == true ? "Make Private" : "Make Public",
          systemImage: chat.isPublic == true ? "lock.fill" : "person.2.fill"
        ) {
          if chat.isPublic == true {
            showMakePrivateSheet = true
          } else {
            showMakePublicAlert = true
          }
        }
      }

      Menu {
        DialogNotificationSettingsMenuContent(
          selection: notificationSelectionBinding,
          globalMode: notificationSettings.mode
        )
      } label: {
        Label(
          "Notifications",
          systemImage: DialogNotificationSettingsPresentation.iconName(
            for: notificationSelection,
            globalMode: notificationSettings.mode
          )
        )
      }

      Divider()

      Button("Copy Link", systemImage: "link") {
        copyLink()
      }
      .disabled(chat?.id == nil)

      Button("Copy Deep Link", systemImage: "arrow.up.forward.app") {
        copyDeepLink()
      }
      .disabled(chat?.id == nil)

      if developerMode {
        if let chatId = chat?.id {
          Button("Copy Chat ID", systemImage: "number") {
            DeveloperIDs.copy(chatId, label: String(localized: "Chat ID"))
          }
        }
        if case let .user(userId) = peer {
          Button("Copy User ID", systemImage: "number") {
            DeveloperIDs.copy(userId, label: String(localized: "User ID"))
          }
        }
      }

      if peer.isThread {
        Button("Copy as Markdown", systemImage: "doc.on.doc") {
          prepareTranscript()
        }
        .disabled(transcriptTask != nil)
      }

      if nextFollowedState != nil || nextPinnedState != nil {
        Divider()
      }

      if let nextFollowedState {
        Button(
          nextFollowedState ? "Follow" : "Unfollow",
          systemImage: nextFollowedState ? "eye" : "eye.slash"
        ) {
          updateFollowed(nextFollowedState)
        }
      }

      if let nextPinnedState {
        Button(
          nextPinnedState ? "Pin" : "Unpin",
          systemImage: nextPinnedState ? "pin" : "pin.slash"
        ) {
          updatePinned(nextPinnedState)
        }
      }
    } label: {
      Image(systemName: "ellipsis")
    }
    .accessibilityLabel("More")
    .popover(isPresented: $showTranslationPopover, arrowEdge: .bottom) {
      TranslationPopover(
        peer: peer,
        isOptionsSheetPresented: $showTranslationOptions
      )
      .presentationCompactAdaptation(.popover)
    }
    .sheet(isPresented: $showTranslationOptions) {
      TranslationOptions(peer: peer)
    }
    .sheet(isPresented: $showMakePrivateSheet) {
      if let chat, let spaceId = chat.spaceId {
        ChatToolbarVisibilityParticipantsSheet(
          chatId: chat.id,
          spaceId: spaceId,
          database: database,
          realtimeV2: realtimeV2,
          currentUserId: currentUserId
        )
      }
    }
    .alert("Make Chat Public", isPresented: $showMakePublicAlert) {
      Button("Cancel", role: .cancel) {}
      Button("Make Public", role: .destructive) {
        updateVisibility(isPublic: true, participantIDs: [])
      }
    } message: {
      Text("Everyone in this space will be able to access this chat. If the space is public, its members and content may be internet-accessible.")
    }
    .confirmationDialog(
      "How much should be copied?",
      isPresented: $showTranscriptScope,
      titleVisibility: .visible
    ) {
      if let pendingTranscript {
        Button {
          copyTranscript(pendingTranscript)
        } label: {
          Text("Copy Latest \(pendingTranscript.messageCount) Messages")
        }
        Button("Copy Entire Chat") {
          prepareEntireTranscript(startingWith: pendingTranscript)
        }
      }
      Button("Cancel", role: .cancel) {}
    } message: {
      Text("This chat has more messages than the default transcript.")
    }
    .onDisappear {
      transcriptTask?.cancel()
    }
    .onChange(of: router.presentationResetRevision) { _, _ in
      guard router.selectedTabPath.last?.chatPeer == peer else { return }
      showTranslationPopover = false
      showTranslationOptions = false
      showMakePrivateSheet = false
      showMakePublicAlert = false
      showTranscriptScope = false
    }
  }

  @MainActor
  private func copyLink() {
    guard let chatId = chat?.id,
          let url = InlineDeepLink.chat(id: chatId).webURL
    else {
      ToastManager.shared.showToast(
        String(localized: "Failed to copy link"),
        type: .error,
        systemImage: "exclamationmark.triangle"
      )
      return
    }

    UIPasteboard.general.string = url.absoluteString
    ToastManager.shared.showToast(String(localized: "Copied link"), type: .success, systemImage: "link")
  }

  @MainActor
  private func copyDeepLink() {
    guard let chatId = chat?.id,
          let url = InlineDeepLink.chat(id: chatId).url
    else {
      ToastManager.shared.showToast(
        String(localized: "Failed to copy link"),
        type: .error,
        systemImage: "exclamationmark.triangle"
      )
      return
    }

    UIPasteboard.general.string = url.absoluteString
    ToastManager.shared.showToast(String(localized: "Copied deep link"), type: .success, systemImage: "link")
  }

  private var notificationSelection: DialogNotificationSettingSelection {
    dialog?.notificationSelection ?? .global
  }

  private var canChangeVisibility: Bool {
    ChatVisibilityPolicy.canChange(
      chat: chat,
      currentUserId: currentUserId,
      membership: visibilityMembership
    )
  }

  private var notificationSelectionBinding: Binding<DialogNotificationSettingSelection> {
    Binding(
      get: { notificationSelection },
      set: { selection in
        updateNotificationSettings(selection)
      }
    )
  }

  private var nextPinnedState: Bool? {
    guard let dialog else { return nil }
    if dialog.pinned == true { return false }

    let isInboxEligible = dialog.open
      && dialog.archived != true
      && dialog.chatListHidden != true
    return isInboxEligible ? true : nil
  }

  private var nextFollowedState: Bool? {
    guard peer.asUserId() == nil, let dialog else { return nil }
    return dialog.followMode != .following
  }

  private var shouldOfferAddToInbox: Bool {
    dialog?.open != true
      || dialog?.archived == true
      || dialog?.chatListHidden == true
  }

  private func addToInbox() {
    guard !isAddingToInbox else { return }
    isAddingToInbox = true
    Task(priority: .userInitiated) {
      do {
        let didPerform = try await InboxMembershipService.shared.open(peer: peer)
        isAddingToInbox = false
        guard didPerform else { return }
        ToastManager.shared.showToast(
          String(localized: "Now in Open Chats"),
          type: .success,
          systemImage: "bubble.left.fill"
        )
      } catch is CancellationError {
        isAddingToInbox = false
      } catch {
        isAddingToInbox = false
        Log.shared.error("Failed to add chat to Inbox", error: error)
        ToastManager.shared.showToast(
          String(localized: "Couldn’t open chat"),
          type: .error,
          systemImage: "exclamationmark.triangle.fill"
        )
      }
    }
  }

  private func updateNotificationSettings(_ selection: DialogNotificationSettingSelection) {
    guard selection != notificationSelection else { return }

    Task(priority: .userInitiated) {
      do {
        _ = try await realtimeV2.send(.updateDialogNotificationSettings(
          peerId: peer,
          selection: selection
        ))
      } catch is CancellationError {
        return
      } catch {
        Log.shared.error("Failed to update dialog notification settings", error: error)
        ToastManager.shared.showToast(
          String(localized: "Could not update notifications"),
          type: .error,
          systemImage: "exclamationmark.triangle"
        )
      }
    }
  }

  private func updateVisibility(isPublic: Bool, participantIDs: [Int64]) {
    guard let chat else { return }

    Task(priority: .userInitiated) {
      do {
        _ = try await realtimeV2.send(.updateChatVisibility(
          chatID: chat.id,
          isPublic: isPublic,
          participantIDs: participantIDs
        ))
      } catch is CancellationError {
        return
      } catch {
        Log.shared.error("Failed to update chat visibility", error: error)
        ToastManager.shared.showToast(
          String(localized: "Could not update chat visibility"),
          type: .error,
          systemImage: "exclamationmark.triangle"
        )
      }
    }
  }

  private func updatePinned(_ pinned: Bool) {
    Task(priority: .userInitiated) {
      do {
        _ = try await realtimeV2.send(.updateDialogOrder(
          peerId: peer,
          pinned: pinned
        ))
      } catch is CancellationError {
        return
      } catch {
        Log.shared.error("Failed to update pin state", error: error)
        ToastManager.shared.showToast(
          String(localized: "Could not update pin"),
          type: .error,
          systemImage: "exclamationmark.triangle"
        )
      }
    }
  }

  private func updateFollowed(_ followed: Bool) {
    Task(priority: .userInitiated) {
      do {
        _ = try await realtimeV2.send(.updateDialogFollowMode(
          peerId: peer,
          selection: followed ? .following : .unfollowed
        ))
        ToastManager.shared.showToast(
          followed ? String(localized: "Following") : String(localized: "Unfollowed"),
          description: followed
            ? String(localized: "New messages will appear in Open Chats.")
            : String(localized: "Only mentions and replies can bring this chat back."),
          type: .success,
          systemImage: followed ? "eye.fill" : "eye.slash.fill"
        )
      } catch is CancellationError {
        return
      } catch {
        Log.shared.error("Failed to update follow state", error: error)
        ToastManager.shared.showToast(
          String(localized: "Could not update follow state"),
          type: .error,
          systemImage: "exclamationmark.triangle.fill"
        )
      }
    }
  }

  @MainActor
  private func prepareTranscript() {
    guard transcriptTask == nil else { return }
    transcriptTask = Task(priority: .userInitiated) { @MainActor in
      defer { transcriptTask = nil }
      ToastManager.shared.showToast(String(localized: "Preparing…"), type: .loading)

      do {
        let transcript = try await ChatTranscriptExporter.latest(peer: peer, realtime: realtimeV2)
        try Task.checkCancellation()
        ToastManager.shared.hideToast()

        if transcript.hasMore {
          pendingTranscript = transcript
          showTranscriptScope = true
        } else {
          copyTranscript(transcript)
        }
      } catch is CancellationError {
        ToastManager.shared.hideToast()
      } catch {
        ToastManager.shared.showToast(
          String(localized: "Failed to prepare transcript"),
          type: .error,
          systemImage: "exclamationmark.triangle"
        )
      }
    }
  }

  @MainActor
  private func prepareEntireTranscript(startingWith latest: ChatTranscriptExport) {
    guard transcriptTask == nil else { return }
    transcriptTask = Task(priority: .userInitiated) { @MainActor in
      defer { transcriptTask = nil }
      ToastManager.shared.showToast(String(localized: "Preparing…"), type: .loading)

      do {
        let transcript = try await ChatTranscriptExporter.all(
          peer: peer,
          startingWith: latest,
          realtime: realtimeV2
        )
        try Task.checkCancellation()
        ToastManager.shared.hideToast()
        copyTranscript(transcript)
      } catch is CancellationError {
        ToastManager.shared.hideToast()
      } catch {
        ToastManager.shared.showToast(
          String(localized: "Failed to prepare transcript"),
          type: .error,
          systemImage: "exclamationmark.triangle"
        )
      }
    }
  }

  @MainActor
  private func copyTranscript(_ transcript: ChatTranscriptExport) {
    UIPasteboard.general.string = transcript.markdown
    pendingTranscript = nil
    ToastManager.shared.showToast(String(localized: "Copied as Markdown"), type: .success, systemImage: "doc.on.doc")
  }
}

private struct ChatToolbarVisibilityParticipantsSheet: View {
  let chatId: Int64
  let realtimeV2: RealtimeV2
  let currentUserId: Int64?

  @StateObject private var spaceViewModel: SpaceFullMembersViewModel
  @State private var selectedParticipants: Set<Int64>
  @State private var isUpdating = false

  @Environment(\.dismiss) private var dismiss

  init(
    chatId: Int64,
    spaceId: Int64,
    database: AppDatabase,
    realtimeV2: RealtimeV2,
    currentUserId: Int64?
  ) {
    self.chatId = chatId
    self.realtimeV2 = realtimeV2
    self.currentUserId = currentUserId
    _spaceViewModel = StateObject(wrappedValue: SpaceFullMembersViewModel(
      db: database,
      spaceId: spaceId
    ))
    _selectedParticipants = State(initialValue: Set(
      currentUserId.map { [$0] } ?? []
    ))
  }

  var body: some View {
    ChatVisibilityParticipantsSheet(
      spaceViewModel: spaceViewModel,
      selectedParticipants: $selectedParticipants,
      currentUserId: currentUserId,
      onConfirm: makePrivate,
      onCancel: { dismiss() }
    )
  }

  private func makePrivate() {
    guard !isUpdating else { return }
    isUpdating = true

    var participantIDs = selectedParticipants
    if let currentUserId {
      participantIDs.insert(currentUserId)
    }

    Task(priority: .userInitiated) {
      do {
        _ = try await realtimeV2.send(.updateChatVisibility(
          chatID: chatId,
          isPublic: false,
          participantIDs: Array(participantIDs)
        ))
        dismiss()
      } catch is CancellationError {
        return
      } catch {
        isUpdating = false
        Log.shared.error("Failed to make chat private", error: error)
        ToastManager.shared.showToast(
          String(localized: "Could not make chat private"),
          type: .error,
          systemImage: "exclamationmark.triangle"
        )
      }
    }
  }
}

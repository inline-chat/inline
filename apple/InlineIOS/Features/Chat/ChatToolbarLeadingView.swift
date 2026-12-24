import InlineKit
import InlineUI
import RealtimeV2
import SwiftUI

struct ChatToolbarLeadingView: View {
  let peerId: Peer
  let contextSpaceId: Int64?
  private let router: Router
  let onOpenSpace: (Int64) -> Void
  let onOpenChatInfo: (SpaceChatItem) -> Void
  /// An agent DM's working folder, shown when nothing else fills the subtitle.
  let agentFolder: ChatAgentFolder?
  let onSelectAgentFolder: (String) -> Void

  @ObservedObject private var fullChatViewModel: FullChatViewModel
  private let realtimeState: RealtimeState

  @State private var toolbarContext: ReplyThreadToolbarContext?

  init(
    peerId: Peer,
    contextSpaceId: Int64? = nil,
    router: Router,
    fullChatViewModel: FullChatViewModel,
    realtimeState: RealtimeState,
    agentFolder: ChatAgentFolder? = nil,
    onSelectAgentFolder: @escaping (String) -> Void = { _ in },
    onOpenSpace: @escaping (Int64) -> Void,
    onOpenChatInfo: @escaping (SpaceChatItem) -> Void
  ) {
    self.agentFolder = agentFolder
    self.onSelectAgentFolder = onSelectAgentFolder
    self.peerId = peerId
    self.contextSpaceId = contextSpaceId
    self.router = router
    self.realtimeState = realtimeState
    self.onOpenSpace = onOpenSpace
    self.onOpenChatInfo = onOpenChatInfo
    _fullChatViewModel = ObservedObject(wrappedValue: fullChatViewModel)
  }

  private var toolbarAvatarSize: CGFloat {
    if #available(iOS 26.0, *) {
      44
    } else {
      32
    }
  }

  private var title: String {
    guard fullChatViewModel.peer == peerId else { return "" }

    if case .user = peerId {
      return fullChatViewModel.peerUser.map {
        $0.needsDisplayNameFetch ? "" : $0.displayName
      } ?? ""
    } else if let chat = fullChatViewModel.chat {
      if chat.isReplyThread {
        return toolbarContext?.title ?? ReplyThreadToolbarContextLoader.fallbackTitle(for: chat)
      }
      return chat.humanReadableTitle ?? ""
    }

    return ""
  }

  private var isPrivateChat: Bool {
    fullChatViewModel.peer.isPrivate
  }

  private var isThreadChat: Bool {
    fullChatViewModel.peer.isThread
  }

  private var showsInlineTeamBadge: Bool {
    guard let peerUserID = peerId.asUserId(),
          let user = fullChatViewModel.peerUser,
          user.id == peerUserID
    else { return false }

    return InlineTeamToolbarBadgeVisibility.shouldShow(
      for: user,
      includesDevelopmentPreview: Self.includesDevelopmentTeamBadgePreview
    )
  }

  /// The DM peer whose name badges the title shows.
  private var badgeUser: User? {
    guard let peerUserID = peerId.asUserId(),
          let user = fullChatViewModel.peerUser,
          user.id == peerUserID
    else { return nil }
    // Like Telegram, your own badges stay off your self-DM's title.
    return user.nilIfCurrentUser
  }

  private var activeContextSpaceId: Int64? {
    if let contextSpaceId {
      return contextSpaceId
    }

    return router.selectedTabPath.reversed().dropFirst().compactMap { destination in
      if case let .space(id) = destination {
        return id
      }
      return nil
    }.first
  }

  private var toolbarContextKey: String {
    guard let chat = fullChatViewModel.chat else {
      return "none:\(activeContextSpaceId ?? 0)"
    }

    return [
      "\(chat.id)",
      "\(chat.spaceId ?? 0)",
      "\(chat.parentChatId ?? 0)",
      "\(chat.parentMessageId ?? 0)",
      chat.title ?? "",
      "\(activeContextSpaceId ?? 0)",
    ].joined(separator: ":")
  }

  private var localTimeText: String? {
    guard let timeZone = fullChatViewModel.peerUserInfo?.user.timeZone,
          !TimeZoneFormatter.shared.matchesViewer(timeZoneId: timeZone),
          let text = TimeZoneFormatter.shared.formatTimeZoneInfo(userTimeZoneId: timeZone),
          !text.isEmpty
    else { return nil }
    return text
  }

  private var subtitleFallback: ChatSubtitle {
    let botPresence = isPrivateChat
      ? fullChatViewModel.peerUserInfo.flatMap { BotOnlineStatus.subtitle(for: $0.user) }
      : nil

    if isPrivateChat, fullChatViewModel.peerUserInfo?.focus?.isActive() == true {
      return .focus(localTime: localTimeText)
    }

    if isPrivateChat,
       let user = fullChatViewModel.peerUserInfo?.user,
       let timeZone = user.timeZone,
       !TimeZoneFormatter.shared.matchesViewer(timeZoneId: timeZone),
       let text = TimeZoneFormatter.shared.formatTimeZoneInfo(userTimeZoneId: timeZone),
       !text.isEmpty {
      return .timezone(text)
    }

    let reference = fullChatViewModel.chat?.isReplyThread == true
      ? fullChatViewModel.chat?.threadReference
      : nil

    if let toolbarContext, toolbarContext.hasBreadcrumb {
      return .breadcrumb(toolbarContext, reference: reference)
    }

    if let agentFolder, !agentFolder.title.isEmpty {
      return .folder(agentFolder, presence: botPresence)
    }

    if let botPresence {
      return .presence(botPresence)
    }

    return .empty
  }

  @ViewBuilder
  private var avatar: some View {
    if isThreadChat {
      ThreadIconView(
        fullChatViewModel.chat.map(ThreadIconDescriptor.init(chat:)) ?? ThreadIconDescriptor(emoji: nil),
        size: .large(toolbarAvatarSize),
        shape: .circle,
        symbolColor: .mutedPrimary,
        contentScaleMultiplier: 0.88
      )
    } else if let user = fullChatViewModel.peerUserInfo {
      UserAvatar(userInfo: user, size: toolbarAvatarSize)
        .frame(width: toolbarAvatarSize, height: toolbarAvatarSize)
    } else {
      Circle()
        .fill(.quinary)
        .frame(width: toolbarAvatarSize, height: toolbarAvatarSize)
    }
  }

  var body: some View {
    HStack(spacing: 8) {
      Button(action: openChatInfo) {
        avatar
          .chatAutoDeleteBadge(fullChatViewModel.chat?.autoDeletePeriod, avatarSize: toolbarAvatarSize)
      }
      .buttonStyle(ChatToolbarHeaderButtonStyle())
      .accessibilityLabel("Open chat info")
      .nudgeHoldMenu(
        peer: peerId,
        chatId: fullChatViewModel.chat?.id,
        previewShape: Circle(),
        openChatInfo: openChatInfo
      )

      ChatToolbarTitleStack(
        title: title,
        showsInlineTeamBadge: showsInlineTeamBadge,
        badgeUser: badgeUser,
        badgeSpaceID: activeContextSpaceId,
        minimumHeight: toolbarAvatarSize,
        peerId: peerId,
        chatId: fullChatViewModel.chat?.id,
        fallback: subtitleFallback,
        realtimeState: realtimeState,
        onOpenChatInfo: openChatInfo,
        onOpenSpace: openSpace,
        onOpenParentThread: openParentThread,
        onSelectAgentFolder: onSelectAgentFolder
      )
      .id(peerId)
      .layoutPriority(1)

      Color.clear
        .frame(minWidth: 0, maxWidth: .infinity)
        .accessibilityHidden(true)
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    // Important: do not use `fixedSize()` here. In a navigation bar toolbar item (principal/leading),
    // `fixedSize()` makes this view resist width constraints, so long titles can overlap the system
    // navigation buttons instead of truncating within the available space.
    .task(id: toolbarContextKey) {
      await loadToolbarContext()
    }
    .task(id: isPrivateChat ? fullChatViewModel.peerUserInfo?.user.id : nil) {
      guard isPrivateChat else { return }
      BotOnlineStatus.refreshIfBot(fullChatViewModel.peerUserInfo?.user)
    }
  }

  @MainActor
  private func loadToolbarContext() async {
    guard let chat = fullChatViewModel.chat,
          chat.isReplyThread || shouldShowSpaceBreadcrumb(for: chat)
    else {
      toolbarContext = nil
      return
    }

    let chatId = chat.id
    let spaceId = activeContextSpaceId
    let context = await ReplyThreadToolbarContextLoader.load(for: chat, contextSpaceId: spaceId)
    guard !Task.isCancelled, fullChatViewModel.chat?.id == chatId else { return }
    toolbarContext = context
  }

  private func shouldShowSpaceBreadcrumb(for chat: Chat) -> Bool {
    guard let spaceId = chat.spaceId else { return false }
    return spaceId != activeContextSpaceId
  }

  private func openParentThread(_ parent: ReplyThreadToolbarContext.ParentLink) {
    guard parent.peer != peerId else { return }
    if let anchorMessageId = parent.anchorMessageId {
      router.openPrimaryDestination(.chatMessage(peer: parent.peer, messageID: anchorMessageId))
    } else {
      router.openPrimaryDestination(.chat(peer: parent.peer))
    }
  }

  private func openSpace(_ space: ReplyThreadToolbarContext.SpaceLink) {
    onOpenSpace(space.id)
  }

  private func openChatInfo() {
    if let chatItem = fullChatViewModel.chatItem {
      onOpenChatInfo(chatItem)
    }
  }

  private static var includesDevelopmentTeamBadgePreview: Bool {
    #if DEBUG || DEBUG_BUILD
    true
    #else
    false
    #endif
  }
}

private struct ChatToolbarHeaderButtonStyle: ButtonStyle {
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .opacity(configuration.isPressed ? 0.72 : 1)
      .scaleEffect(reduceMotion ? 1 : (configuration.isPressed ? 0.98 : 1))
      .animation(reduceMotion ? nil : .smooth(duration: 0.12), value: configuration.isPressed)
  }
}

/// An agent DM's folder in the header subtitle, with the folders the Agent
/// can switch to.
struct ChatAgentFolder: Equatable {
  let title: String
  let options: [AgentConfigurationOption]
  let selection: String?
}

enum ChatSubtitle: Equatable {
  case connectionState(String)
  case composeAction(ComposeActionPresentation)
  case timezone(String)
  /// A Focus silences the other person's notifications.
  case focus(localTime: String?)
  case breadcrumb(ReplyThreadToolbarContext, reference: ThreadReference?)
  /// A bot's online status: "online", "last seen 3:04 PM".
  case presence(String)
  case folder(ChatAgentFolder, presence: String?)
  case empty

  var transitionID: String {
    switch self {
    case let .connectionState(text):
      "connection:\(text)"
    case let .composeAction(presentation):
      "compose:\(presentation.action.rawValue):\(presentation.text)"
    case let .timezone(text):
      "timezone:\(text)"
    case let .focus(localTime):
      "focus:\(localTime ?? "")"
    case let .breadcrumb(context, reference):
      [
        "breadcrumb",
        "\(context.space?.id ?? 0)",
        context.space?.title ?? "",
        context.parent?.peer.toString() ?? "none",
        context.parent?.title ?? "",
        reference?.label ?? "",
      ].joined(separator: ":")
    case let .presence(text):
      "presence:\(text)"
    case let .folder(folder, presence):
      "folder:\(folder.title):\(presence ?? "")"
    case .empty:
      "empty"
    }
  }
}

private struct ChatToolbarTitleStack: View {
  let title: String
  let showsInlineTeamBadge: Bool
  let badgeUser: User?
  let badgeSpaceID: Int64?
  let minimumHeight: CGFloat
  let peerId: Peer
  let chatId: Int64?
  let fallback: ChatSubtitle
  let onOpenChatInfo: () -> Void
  let onOpenSpace: (ReplyThreadToolbarContext.SpaceLink) -> Void
  let onOpenParentThread: (ReplyThreadToolbarContext.ParentLink) -> Void
  let onSelectAgentFolder: (String) -> Void

  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @ObservedObject private var realtimeState: RealtimeState
  @State private var activityState: ComposeActionActivityState

  init(
    title: String,
    showsInlineTeamBadge: Bool,
    badgeUser: User?,
    badgeSpaceID: Int64?,
    minimumHeight: CGFloat,
    peerId: Peer,
    chatId: Int64?,
    fallback: ChatSubtitle,
    realtimeState: RealtimeState,
    onOpenChatInfo: @escaping () -> Void,
    onOpenSpace: @escaping (ReplyThreadToolbarContext.SpaceLink) -> Void,
    onOpenParentThread: @escaping (ReplyThreadToolbarContext.ParentLink) -> Void,
    onSelectAgentFolder: @escaping (String) -> Void
  ) {
    self.title = title
    self.showsInlineTeamBadge = showsInlineTeamBadge
    self.badgeUser = badgeUser
    self.badgeSpaceID = badgeSpaceID
    self.minimumHeight = minimumHeight
    self.peerId = peerId
    self.chatId = chatId
    self.fallback = fallback
    self.onOpenChatInfo = onOpenChatInfo
    self.onOpenSpace = onOpenSpace
    self.onOpenParentThread = onOpenParentThread
    self.onSelectAgentFolder = onSelectAgentFolder
    _realtimeState = ObservedObject(wrappedValue: realtimeState)
    _activityState = State(initialValue: ComposeActions.shared.activityState(for: peerId))
  }

  private var subtitle: ChatSubtitle {
    if let connectionState = realtimeState.displayedConnectionState {
      return .connectionState(connectionState.title.lowercased())
    }

    if let presentation = activityState.presentation {
      if presentation.action == .typing,
         let typingText = ComposeActions.shared.getTypingDisplayText(for: peerId, length: .min),
         !typingText.isEmpty {
        return .composeAction(ComposeActionPresentation(action: .typing, text: typingText))
      }

      return .composeAction(presentation)
    }

    return fallback
  }

  private var subtitleTransition: AnyTransition {
    guard !reduceMotion else { return .opacity }
    return .opacity
      .combined(with: .scale(scale: 0.97, anchor: .leading))
      .combined(with: .offset(y: 3))
  }

  private var subtitleAnimation: Animation? {
    reduceMotion ? nil : .smooth(duration: 0.2)
  }

  var body: some View {
    let subtitle = subtitle

    VStack(alignment: .leading, spacing: 0) {
      HStack(alignment: .firstTextBaseline, spacing: 4) {
        Button(action: onOpenChatInfo) {
          Text(title)
            .font(.body)
            .fontWeight(.medium)
            .lineLimit(1)
            .truncationMode(.tail)
            .allowsTightening(true)
        }
        .buttonStyle(ChatToolbarHeaderButtonStyle())
        .accessibilityLabel(
          title.isEmpty ? Text("Open chat info") : Text("Open chat info for \(title)")
        )
        .nudgeHoldMenu(
          peer: peerId,
          chatId: chatId,
          previewShape: RoundedRectangle(cornerRadius: 8).inset(by: -6),
          openChatInfo: onOpenChatInfo
        )

        if let badgeUser {
          // In a space, that space's badge; elsewhere, the Pro space the person represents
          // (the Inline Team badge stands in for it).
          UserNameBadges(
            user: badgeUser,
            spaceID: badgeSpaceID,
            size: 17,
            showsTeam: !(showsInlineTeamBadge && badgeSpaceID == nil)
          )
        }

        if showsInlineTeamBadge {
          InlineTeamToolbarBadge(size: 17, baselineOffset: 3.5)
            .help("Inline Team")
        }
      }

      if subtitle != .empty {
        ChatToolbarSubtitleContent(
          subtitle: subtitle,
          onOpenSpace: onOpenSpace,
          onOpenParentThread: onOpenParentThread,
          onSelectAgentFolder: onSelectAgentFolder
        )
        .id(subtitle.transitionID)
        .offset(y: -2)
        .transition(subtitleTransition)
      }
    }
    .frame(minHeight: minimumHeight, alignment: .leading)
    .animation(subtitleAnimation, value: subtitle)
  }
}

private struct ChatToolbarSubtitleContent: View {
  let subtitle: ChatSubtitle
  let onOpenSpace: (ReplyThreadToolbarContext.SpaceLink) -> Void
  let onOpenParentThread: (ReplyThreadToolbarContext.ParentLink) -> Void
  let onSelectAgentFolder: (String) -> Void

  @ViewBuilder
  var body: some View {
    switch subtitle {
    case let .connectionState(text):
      ChatToolbarConnectionSubtitle(text: text)
    case let .composeAction(presentation):
      ChatToolbarComposeActionSubtitle(presentation: presentation)
    case let .timezone(text):
      ChatToolbarTimezoneSubtitle(text: text)
    case let .focus(localTime):
      HStack(spacing: 3) {
        Image(systemName: "moon.fill")
          .font(.caption2)
          .foregroundStyle(.indigo)
          .accessibilityHidden(true)
        ChatToolbarSubtitleText(
          text: localTime.map { "Notifications silenced · \($0)" } ?? "Notifications silenced",
          color: .secondary
        )
      }
    case let .breadcrumb(context, reference):
      ChatToolbarBreadcrumbSubtitle(
        context: context,
        reference: reference,
        onOpenSpace: onOpenSpace,
        onOpenParentThread: onOpenParentThread
      )
    case let .presence(text):
      ChatToolbarSubtitleText(text: text, color: .secondary)
    case let .folder(folder, presence):
      if let presence {
        HStack(spacing: 4) {
          ChatToolbarSubtitleText(text: "\(presence) ·", color: .secondary)
            .fixedSize()
          ChatToolbarFolderSubtitle(folder: folder, onSelect: onSelectAgentFolder)
        }
      } else {
        ChatToolbarFolderSubtitle(folder: folder, onSelect: onSelectAgentFolder)
      }
    case .empty:
      EmptyView()
    }
  }
}

/// The folder; a native menu of the Agent's folders when it offers a choice.
struct ChatToolbarFolderSubtitle: View {
  let folder: ChatAgentFolder
  let onSelect: (String) -> Void

  var body: some View {
    if folder.options.isEmpty {
      label
    } else {
      Menu {
        ForEach(folder.options) { option in
          Button {
            onSelect(option.id)
          } label: {
            if option.id == folder.selection {
              Label {
                optionText(option)
              } icon: {
                Image(systemName: "checkmark")
              }
            } else {
              optionText(option)
            }
          }
        }
      } label: {
        HStack(spacing: 3) {
          label
          Image(systemName: "chevron.down")
            .font(.system(size: 8, weight: .semibold))
            .foregroundStyle(.secondary)
        }
        .contentShape(Rectangle())
      }
      .menuOrder(.fixed)
      .buttonStyle(.plain)
      .accessibilityLabel("Folder")
      .accessibilityValue(folder.title)
    }
  }

  private var label: some View {
    Label(folder.title, systemImage: "folder")
      .labelStyle(ChatToolbarFolderLabelStyle())
  }

  @ViewBuilder
  private func optionText(_ option: AgentConfigurationOption) -> some View {
    Text(option.label)
    if let description = option.description, !description.isEmpty {
      Text(description)
    }
  }
}

private struct ChatToolbarFolderLabelStyle: LabelStyle {
  func makeBody(configuration: Configuration) -> some View {
    HStack(spacing: 3) {
      configuration.icon
        .font(.system(size: 10, weight: .medium))
      configuration.title
        .lineLimit(1)
        .truncationMode(.middle)
    }
    .font(.caption)
    .foregroundStyle(.secondary)
  }
}

private struct ChatToolbarConnectionSubtitle: View {
  let text: String

  var body: some View {
    ChatToolbarSubtitleText(text: text, color: .secondary)
  }
}

private struct ChatToolbarTimezoneSubtitle: View {
  let text: String

  var body: some View {
    ChatToolbarSubtitleText(text: text, color: .secondary)
  }
}

private struct ChatToolbarSubtitleText: View {
  let text: String
  let color: Color

  var body: some View {
    Text(text)
      .font(.caption)
      .foregroundStyle(color)
      .lineLimit(1)
      .truncationMode(.tail)
      .allowsTightening(true)
  }
}

private struct ChatToolbarComposeActionSubtitle: View {
  let presentation: ComposeActionPresentation

  var body: some View {
    HStack(alignment: .center, spacing: 4) {
      ChatToolbarComposeActionIndicator(action: presentation.action)
      ChatToolbarSubtitleText(
        text: presentation.text,
        // Every live activity reads as one family: accent glyph, accent text.
        color: ThemeManager.shared.accentColor
      )
    }
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(presentation.text)
  }
}

private struct ChatToolbarComposeActionIndicator: View {
  let action: ApiComposeAction

  @ViewBuilder
  var body: some View {
    switch action {
    case .working:
      WorkingActivityIndicator(color: ThemeManager.shared.accentColor)
    case .typing:
      TypingActivityIndicator(color: ThemeManager.shared.accentColor)
    case .uploadingPhoto:
      SendingActivityIndicator(kind: .photo, color: ThemeManager.shared.accentColor)
    case .uploadingDocument:
      SendingActivityIndicator(kind: .file, color: ThemeManager.shared.accentColor)
    case .uploadingVideo:
      SendingActivityIndicator(kind: .video, color: ThemeManager.shared.accentColor)
    case .recordingVoice:
      VoiceRecordingActivityIndicator(
        barWidth: 2,
        spacing: 2,
        minBarHeight: 3,
        maxBarHeight: 9,
        color: ThemeManager.shared.accentColor
      )
    }
  }
}

private struct ChatToolbarBreadcrumbSubtitle: View {
  let context: ReplyThreadToolbarContext
  let reference: ThreadReference?
  let onOpenSpace: (ReplyThreadToolbarContext.SpaceLink) -> Void
  let onOpenParentThread: (ReplyThreadToolbarContext.ParentLink) -> Void

  var body: some View {
    HStack(alignment: .center, spacing: 4) {
      if let space = context.space {
        breadcrumbButton(title: space.title, accessibilityLabel: String(localized: "Open space \(space.title)")) {
          onOpenSpace(space)
        }

        if context.parent != nil {
          Text("/")
            .font(.caption)
            .foregroundStyle(.tertiary)
        }
      }

      if let parent = context.parent {
        breadcrumbButton(title: parent.title, accessibilityLabel: String(localized: "Open parent chat \(parent.title)")) {
          onOpenParentThread(parent)
        }
        .layoutPriority(1)
      }

      if let reference {
        Text("/")
          .font(.caption)
          .foregroundStyle(.tertiary)
        breadcrumbButton(
          title: reference.label,
          accessibilityLabel: String(localized: "Copy thread reference \(reference.label)")
        ) {
          copyReference(reference)
        }
      }
    }
    .lineLimit(1)
  }

  private func copyReference(_ reference: ThreadReference) {
    if ThreadReferencePasteboard.copy(reference) {
      ToastManager.shared.showToast(String(localized: "Copied thread link"), type: .success, systemImage: "link")
    } else {
      ToastManager.shared.showToast(
        String(localized: "Failed to copy thread link"),
        type: .error,
        systemImage: "exclamationmark.triangle"
      )
    }
  }

  private func breadcrumbButton(
    title: String,
    accessibilityLabel: String,
    action: @escaping () -> Void
  ) -> some View {
    Button(action: action) {
      ChatToolbarSubtitleText(text: title, color: .secondary)
    }
    .buttonStyle(.plain)
    .accessibilityLabel(accessibilityLabel)
  }
}

// MARK: - Preview Provider

struct ChatSubtitlePreview: View {
  let subtitle: ChatSubtitle

  var body: some View {
    VStack(spacing: 0) {
      Text("Chat").fontWeight(.medium)
      ChatToolbarSubtitleContent(
        subtitle: subtitle,
        onOpenSpace: { _ in },
        onOpenParentThread: { _ in },
        onSelectAgentFolder: { _ in }
      )
      .offset(y: -2)
    }
    .fixedSize()
  }
}

#Preview {
  VStack(spacing: 20) {
    // Connection States
    ChatSubtitlePreview(subtitle: .connectionState("connecting"))
    ChatSubtitlePreview(subtitle: .connectionState("updating"))
    ChatSubtitlePreview(subtitle: .connectionState("connected"))

    // Typing
    ChatSubtitlePreview(subtitle: .composeAction(.init(action: .typing, text: "John")))
    ChatSubtitlePreview(subtitle: .composeAction(.init(action: .typing, text: "John and Jane")))

    // Compose Actions
    ChatSubtitlePreview(subtitle: .composeAction(.init(action: .uploadingPhoto, text: "sending photo")))
    ChatSubtitlePreview(subtitle: .composeAction(.init(action: .uploadingDocument, text: "sending file")))
    ChatSubtitlePreview(subtitle: .composeAction(.init(action: .uploadingVideo, text: "sending video")))
    ChatSubtitlePreview(subtitle: .composeAction(.init(action: .recordingVoice, text: "recording voice")))

    // Timezone
    ChatSubtitlePreview(subtitle: .timezone("9:41 AM"))

    // Empty
    ChatSubtitlePreview(subtitle: .empty)
  }
  .padding()
  .background(Color(uiColor: .systemBackground))
}

/// Navigation title while the chat can't be opened: the regular title's shape
/// with a lock in place of the avatar.
struct ChatUnavailableToolbarTitle: View {
  let peer: Peer

  private let iconSize: CGFloat = 32

  var body: some View {
    HStack(spacing: 8) {
      Circle()
        .fill(Color(.secondarySystemFill))
        .overlay {
          Image(systemName: peer.isThread ? "lock.fill" : "bubble.left")
            .font(.system(size: 13, weight: .semibold))
            .foregroundStyle(.secondary)
        }
        .frame(width: iconSize, height: iconSize)
        .accessibilityHidden(true)

      VStack(alignment: .leading, spacing: 0) {
        Text(peer.isThread ? "Private Thread" : "Chat Unavailable")
          .font(.body)
          .fontWeight(.medium)
          .lineLimit(1)
        Text("No access")
          .font(.caption)
          .foregroundStyle(.secondary)
          .lineLimit(1)
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .accessibilityElement(children: .combine)
  }
}

import AppKit
import InlineKit
import InlineMacUI
import InlineUI
import Observation
import SwiftUI

struct ChatRouteTitleBar: View {
  let peer: InlineKit.Peer
  let contextSpaceId: Int64?
  @ObservedObject var agentThreadToolbarModel: AgentThreadToolbarModel
  let onTitleChange: (String) -> Void

  @Environment(\.dependencies) private var dependencies
  @Environment(\.mainWindowID) private var mainWindowID
  @Environment(\.macToolbarLayout) private var toolbarLayout
  @Environment(\.nav) private var nav

  let db: AppDatabase

  /// The title model starts from the snapshot read with the chat's prepared open, or reads one
  /// synchronously without it, so the title is right on the chat's first frame, including when a
  /// stable route swaps the model for another chat.
  @State private var modelBox: PeerBoundBox<ChatRouteToolbarTitleModel>
  @State private var suppressClick = false
  @FocusState private var isTitleFocused: Bool

  init(
    peer: InlineKit.Peer,
    db: AppDatabase,
    contextSpaceId: Int64? = nil,
    agentThreadToolbarModel: AgentThreadToolbarModel,
    onTitleChange: @escaping (String) -> Void = { _ in }
  ) {
    self.peer = peer
    self.contextSpaceId = contextSpaceId
    self.agentThreadToolbarModel = agentThreadToolbarModel
    self.onTitleChange = onTitleChange
    self.db = db
    _modelBox = State(initialValue: PeerBoundBox())
  }

  private var model: ChatRouteToolbarTitleModel {
    modelBox.model(for: peer) { peer in
      ChatRouteToolbarTitleModel(
        peer: peer,
        db: db,
        contextSpaceId: contextSpaceId,
        initialSnapshot: dependencies?.nav3ChatOpenPreloader?.consumePreparedTitleSnapshot(for: peer)
      )
    }
  }

  var body: some View {
    @Bindable var model = model

    HStack(spacing: toolbarLayout.titleSpacing) {
      avatar

      VStack(alignment: .leading, spacing: 0) {
        titleView

        subtitleView
      }
      .frame(minWidth: 0, alignment: .leading)
      .layoutPriority(1)

      Color.clear
        .frame(minWidth: 0, maxWidth: .infinity)
        .toolbarWindowDoubleClickZoom()
    }
    .frame(minWidth: 0, maxWidth: toolbarLayout.titleMaxWidth, alignment: .leading)
    .toolbarWindowDragClickGate(suppressClick: $suppressClick)
    .animation(.easeInOut(duration: 0.18), value: model.status)
    .contextMenu {
      if model.canRenameTitle {
        Button(model.isOwnedBotChat ? "Rename Bot..." : "Rename Chat...", systemImage: "pencil") {
          beginEditingTitle()
        }
      }
    }
    .onAppear {
      model.update(contextSpaceId: contextSpaceId)
      onTitleChange(model.windowTitle)
      registerRenameCommand()
    }
    .onChange(of: model.windowTitle) { _, title in
      onTitleChange(title)
    }
    .onChange(of: peer) { _, _ in
      // A stable route keeps this view for the next chat; its model was swapped while rendering.
      onTitleChange(model.windowTitle)
    }
    .onChange(of: contextSpaceId) { _, spaceId in
      model.update(contextSpaceId: spaceId)
      onTitleChange(model.windowTitle)
    }
    .onDisappear {
      unregisterRenameCommand()
    }
  }

  @ViewBuilder
  private var subtitleView: some View {
    if model.status.isTyping || model.status.isWorking {
      statusView(model.status)
    } else if agentThreadToolbarModel.presentation != nil {
      HStack(spacing: 4) {
        AgentThreadToolbarIndicator(model: agentThreadToolbarModel)

        if model.status.text != nil || model.breadcrumb != nil {
          Text("•")
            .font(.system(size: toolbarLayout.subtitleFontSize))
            .foregroundStyle(.tertiary)
        }

        secondarySubtitle(breadcrumbOffset: 0)
      }
      .lineLimit(1)
    } else {
      secondarySubtitle(breadcrumbOffset: -5)
    }
  }

  @ViewBuilder
  private func secondarySubtitle(breadcrumbOffset: CGFloat) -> some View {
    if model.status.text != nil {
      statusView(model.status)
    } else if let breadcrumb = model.breadcrumb {
      breadcrumbView(breadcrumb, reference: model.reference)
        .offset(x: breadcrumbOffset)
    }
  }

  @ViewBuilder
  private var avatar: some View {
    Button(action: handleAvatarClick) {
      if let iconPeer = model.iconPeer {
        SidebarChatIcon(peer: iconPeer, size: toolbarLayout.chatIconSize)
          .chatAutoDeleteBadge(model.autoDeletePeriod, avatarSize: toolbarLayout.chatIconSize)
      } else {
        Circle()
          .fill(Color.primary.opacity(0.08))
          .overlay {
            Image(systemName: "bubble.left")
              .font(.system(size: toolbarLayout.subtitleFontSize + 1, weight: .medium))
              .foregroundStyle(.secondary)
          }
          .frame(width: toolbarLayout.chatIconSize, height: toolbarLayout.chatIconSize)
      }
    }
    .buttonStyle(.plain)
    .inlineTooltip("Open Chat Info", placement: .below)
  }

  @ViewBuilder
  private var titleView: some View {
    if model.canRenameTitle {
      Button(action: handleTitleClick) {
        titleLabel
      }
      .buttonStyle(.plain)
      // SwiftUI can read a binding from an earlier render after a stable route moved to another
      // chat. Going through `model` there would rebuild the old chat's model (with a synchronous
      // read) and swap it back in, so the binding reads whichever model is current.
      .popover(isPresented: Binding(
        get: { [modelBox] in modelBox.current?.isEditingTitle ?? false },
        set: { [modelBox] isPresented in
          guard !isPresented else { return }
          modelBox.current?.cancelEditingTitle()
        }
      ), arrowEdge: .bottom) {
        renamePopover
      }
      .help(renameHelp)
      .accessibilityHint(renameHelp)
    } else {
      titleLabel
    }
  }

  private var renameHelp: String {
    model.isOwnedBotChat ? String(localized: "Rename Bot") : String(localized: "Rename Chat")
  }

  private var titleLabel: some View {
    HStack(alignment: .firstTextBaseline, spacing: 4) {
      Text(model.title)
        .font(.system(size: toolbarLayout.titleFontSize, weight: .semibold))
        .lineLimit(1)
        .truncationMode(.tail)

      if let user = model.badgeUser {
        if let badge = user.badge {
          UserBadgeView(badge, size: 14, baselineOffset: 3, labelsItself: false)
            .inlineTooltip(verbatim: badge.title, placement: .below)
        }
        // In a space, that space's badge; elsewhere, the Pro space the person represents
        // (the Inline Team badge stands in for it).
        if !user.bot, !(model.showsInlineTeamBadge && model.badgeSpaceID == nil) {
          SpaceMemberBadge(userID: user.id, spaceID: model.badgeSpaceID, size: 14)
            .id("\(user.id):\(model.badgeSpaceID.map(String.init) ?? "affiliation")")
        }
      }

      if model.showsInlineTeamBadge {
        InlineTeamToolbarBadge(size: 14, baselineOffset: 3)
          .inlineTooltip("Inline Team", placement: .below)
      }
    }
    .frame(minWidth: 0, alignment: .leading)
  }

  private var renamePopover: some View {
    @Bindable var model = model

    return VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 8) {
        if !model.isOwnedBotChat {
          EmojiTextFieldPicker(
            emoji: $model.emojiDraft,
            size: 28,
            placeholderSystemImage: "bubble.middle.bottom.fill",
            accessibilityLabel: String(localized: "Chat icon")
          )
        }

        TextField(model.isOwnedBotChat ? "Bot Name" : "Chat Title", text: $model.titleDraft)
          .textFieldStyle(.roundedBorder)
          .focused($isTitleFocused)
          .frame(width: 226)
          .onSubmit {
            model.commitTitleEdit()
          }
          .onExitCommand {
            model.cancelEditingTitle()
          }
      }
    }
    .padding(14)
    .onAppear {
      focusTitleField()
    }
    .onChange(of: model.emojiDraft) { _, _ in
      guard model.isEditingTitle else { return }
      model.commitTitleEdit()
    }
  }

  private func breadcrumbView(
    _ breadcrumb: ChatRouteToolbarTitleModel.Breadcrumb,
    reference: ThreadReference?
  ) -> some View {
    HStack(spacing: 4) {
      if let space = breadcrumb.space {
        BreadcrumbSegmentButton(
          title: space.title,
          help: String(localized: "Open Space"),
          accessibilityLabel: String(localized: "Open Space \(space.title)")
        ) {
          openSpace(space)
        }

        if breadcrumb.parentThread != nil {
          Text("/")
            .font(.system(size: toolbarLayout.subtitleFontSize))
            .foregroundStyle(.tertiary)
        }
      }

      if let parentThread = breadcrumb.parentThread {
        BreadcrumbSegmentButton(
          title: parentThread.title,
          help: String(localized: "Open Parent Chat"),
          accessibilityLabel: String(localized: "Open Parent Chat \(parentThread.title)")
        ) {
          openParentThread(parentThread)
        }
        .layoutPriority(1)
      }

      if let reference {
        Text("/")
          .font(.system(size: toolbarLayout.subtitleFontSize))
          .foregroundStyle(.tertiary)
        BreadcrumbSegmentButton(
          title: reference.label,
          help: String(localized: "Copy Thread Reference"),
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
      ToastCenter.shared.showSuccess(String(localized: "Copied thread link"))
    } else {
      ToastCenter.shared.showError(String(localized: "Failed to copy thread link"))
    }
  }

  @ViewBuilder
  private func statusView(_ status: ChatRouteToolbarTitleModel.Status) -> some View {
    if let subtitle = status.text {
      HStack(alignment: .center, spacing: 4) {
        statusIndicator(status)

        Text(subtitle)
          .font(.system(size: toolbarLayout.subtitleFontSize))
          .foregroundStyle(status.usesAccentColor ? Color(nsColor: Theme.accentColor) : Color.secondary)
          .lineLimit(1)
      }
      .id("subtitle-\(status.usesAccentColor)-\(status.isRecordingVoice)-\(status.sendingKind?.rawValue ?? "")-\(subtitle)")
      .transition(
        .asymmetric(
          insertion: .opacity.combined(with: .offset(y: -2)),
          removal: .opacity
        )
      )
    }
  }

  @ViewBuilder
  private func statusIndicator(_ status: ChatRouteToolbarTitleModel.Status) -> some View {
    if status.isWorking {
      WorkingActivityIndicator(color: Color(nsColor: Theme.accentColor))
    } else if status.isTyping {
      TypingActivityIndicator(color: Color(nsColor: Theme.accentColor))
    } else if status.isRecordingVoice {
      VoiceRecordingActivityIndicator(
        barWidth: 2,
        spacing: 2,
        minBarHeight: 3,
        maxBarHeight: 9,
        color: Color(nsColor: Theme.accentColor)
      )
    } else if let kind = status.sendingKind {
      SendingActivityIndicator(kind: kind, color: Color(nsColor: Theme.accentColor))
    }
  }

  private func handleAvatarClick() {
    guard !suppressClick else { return }
    openChatInfo()
  }

  private func handleTitleClick() {
    guard !suppressClick else { return }
    beginEditingTitle()
  }

  private func openParentThread(_ parentThread: ChatRouteToolbarTitleModel.ParentThread) {
    guard !suppressClick else { return }
    if let dependencies {
      dependencies.requestOpenChat(peer: parentThread.peer, targetMessageId: parentThread.anchorMessageId)
    } else {
      nav.open(.chat(peer: parentThread.peer))
    }
  }

  private func openSpace(_ space: ChatRouteToolbarTitleModel.SpaceLink) {
    guard !suppressClick else { return }
    if let dependencies {
      dependencies.openSpaceContext(id: space.id, name: space.title, keeping: peer)
    } else {
      nav.selectSpace(space.id)
      nav.open(.chat(peer: peer))
    }
  }

  private func openChatInfo() {
    if let dependencies {
      dependencies.openChatInfo(peer: peer)
    } else {
      nav.open(.chatInfo(peer: peer))
    }
  }

  private func beginEditingTitle() {
    guard model.canRenameTitle else { return }
    guard !model.isEditingTitle else { return }
    model.startEditingTitle()
  }

  private func registerRenameCommand() {
    guard let mainWindowID else { return }
    // Registered once and kept across chats, so it reads the box's current model rather than the
    // model for the peer this closure captured.
    let modelBox = modelBox
    MainWindowOpenCoordinator.shared.registerRenameThread(id: mainWindowID) {
      guard let model = modelBox.current, model.canRenameTitle else { return false }
      guard !model.isEditingTitle else { return true }
      model.startEditingTitle()
      return true
    }
  }

  private func unregisterRenameCommand() {
    guard let mainWindowID else { return }
    MainWindowOpenCoordinator.shared.unregisterRenameThread(id: mainWindowID)
  }

  private func focusTitleField() {
    guard model.isEditingTitle else { return }
    isTitleFocused = true

    let modelBox = modelBox
    Task { @MainActor in
      await Task.yield()
      guard modelBox.current?.isEditingTitle == true else { return }
      isTitleFocused = true
      NSApp.sendAction(#selector(NSText.selectAll(_:)), to: nil, from: nil)
    }
  }
}

private struct BreadcrumbSegmentButton: View {
  let title: String
  let help: String
  let accessibilityLabel: String
  let action: () -> Void

  @Environment(\.colorScheme) private var colorScheme
  @Environment(\.macToolbarLayout) private var toolbarLayout
  @State private var isHovered = false

  var body: some View {
    Button(action: action) {
      Text(title)
        .font(.system(size: toolbarLayout.subtitleFontSize))
        .lineLimit(1)
        .foregroundStyle(Color.secondary)
        .padding(.horizontal, toolbarLayout.breadcrumbHorizontalPadding)
        .padding(.vertical, toolbarLayout.breadcrumbVerticalPadding)
        .background(
          RoundedRectangle(cornerRadius: toolbarLayout.breadcrumbCornerRadius, style: .continuous)
            .fill(backgroundColor)
        )
    }
    .buttonStyle(.plain)
    .help(help)
    .accessibilityLabel(accessibilityLabel)
    .contentShape(RoundedRectangle(cornerRadius: toolbarLayout.breadcrumbCornerRadius, style: .continuous))
    .onHover { isHovered = $0 }
  }

  private var backgroundColor: Color {
    guard isHovered else { return .clear }
    return colorScheme == .dark ? .white.opacity(0.08) : .black.opacity(0.05)
  }
}

private extension View {
  func toolbarWindowDragClickGate(suppressClick: Binding<Bool>) -> some View {
    modifier(ToolbarWindowDragClickGate(suppressClick: suppressClick))
  }

  func toolbarWindowDoubleClickZoom() -> some View {
    modifier(ToolbarWindowDoubleClickZoom())
  }
}

private struct ToolbarWindowDragClickGate: ViewModifier {
  @Binding var suppressClick: Bool

  private let dragThreshold: CGFloat = 3

  func body(content: Content) -> some View {
    content
      .contentShape(Rectangle())
      .simultaneousGesture(WindowDragGesture())
      .simultaneousGesture(clickGateGesture)
      .allowsWindowActivationEvents(true)
  }

  private var clickGateGesture: some Gesture {
    DragGesture(minimumDistance: 0, coordinateSpace: .global)
      .onChanged { value in
        let x = abs(value.translation.width)
        let y = abs(value.translation.height)
        guard max(x, y) > dragThreshold else { return }
        suppressClick = true
      }
      .onEnded { _ in
        DispatchQueue.main.async {
          suppressClick = false
        }
      }
  }
}

private struct ToolbarWindowDoubleClickZoom: ViewModifier {
  @Environment(\.appBridge) private var appBridge

  func body(content: Content) -> some View {
    content
      .contentShape(Rectangle())
      .onTapGesture(count: 2) {
        appBridge?.performWindowZoom()
      }
      .allowsWindowActivationEvents(true)
  }
}

/// Toolbar title while the chat can't be shown: the same shape as the regular
/// title, with a lock in place of the chat icon and no actions behind it.
struct ChatUnavailableTitleBar: View {
  let peer: InlineKit.Peer

  @Environment(\.macToolbarLayout) private var toolbarLayout

  var body: some View {
    HStack(spacing: toolbarLayout.titleSpacing) {
      Circle()
        .fill(Color.primary.opacity(0.07))
        .overlay {
          Image(systemName: peer.isThread ? "lock.fill" : "bubble.left")
            .font(.system(size: toolbarLayout.subtitleFontSize + 1, weight: .medium))
            .foregroundStyle(.secondary)
        }
        .frame(width: toolbarLayout.chatIconSize, height: toolbarLayout.chatIconSize)
        .accessibilityHidden(true)

      VStack(alignment: .leading, spacing: 0) {
        Text(ChatUnavailableCopy.title(for: peer))
          .font(.system(size: toolbarLayout.titleFontSize, weight: .semibold))
          .lineLimit(1)

        Text("No access")
          .font(.system(size: toolbarLayout.subtitleFontSize))
          .foregroundStyle(.secondary)
          .lineLimit(1)
      }

      Color.clear
        .frame(minWidth: 0, maxWidth: .infinity)
        .toolbarWindowDoubleClickZoom()
    }
    .frame(minWidth: 0, maxWidth: toolbarLayout.titleMaxWidth, alignment: .leading)
    .accessibilityElement(children: .combine)
  }
}

enum ChatUnavailableCopy {
  static func title(for peer: InlineKit.Peer) -> String {
    peer.isThread ? String(localized: "Private Thread") : String(localized: "Chat Unavailable")
  }
}

import InlineKit
import InlineUI
import SwiftUI
import struct InlineProtocol.AgentThreadContext

enum ReplyThreadPaneMetrics {
  static let preferredWidthDefaultsKey = "replyThreadPanePreferredWidth"
  static let minimumContentWidth = Theme.chatViewMinWidth
  static let idealContentWidth: CGFloat = 380
  static let minimumPrimaryContentWidth = Theme.chatViewMinWidth
  static let separatorWidth: CGFloat = 0.5
  static let floatingToolbarHeight: CGFloat = 40
  static let floatingToolbarTopSpacing: CGFloat = 8
  static let floatingToolbarBottomSpacing: CGFloat = 8
  static let floatingToolbarContentInset = floatingToolbarTopSpacing
    + floatingToolbarHeight
    + floatingToolbarBottomSpacing

  static func contentWidth(for availableWidth: CGFloat, preferredWidth: CGFloat) -> CGFloat {
    let sanitizedPreferredWidth = preferredWidth.isFinite ? preferredWidth : idealContentWidth
    let maximumContentWidth = max(
      minimumContentWidth,
      availableWidth - minimumPrimaryContentWidth - separatorWidth
    )
    return min(max(sanitizedPreferredWidth, minimumContentWidth), maximumContentWidth)
  }

  static func columnWidth(contentWidth: CGFloat) -> CGFloat {
    contentWidth + separatorWidth
  }

  static func minimumWindowWidth(isSidebarCollapsed: Bool) -> CGFloat {
    minimumPrimaryContentWidth
      + minimumContentWidth
      + separatorWidth
      + (isSidebarCollapsed ? 0 : Theme.maximumSidebarWidth)
  }
}

struct ReplyThreadPaneView: View {
  let peer: Peer
  let dependencies: AppDependencies
  let onExpand: () -> Void
  let onClose: () -> Void

  @State private var toolbarState = ChatToolbarState()
  @State private var botChatSettingsCoordinator: BotChatSettingsCoordinator
  @StateObject private var agentThreadToolbarModel: AgentThreadToolbarModel
  @State private var titleModel: ChatRouteToolbarTitleModel

  init(
    peer: Peer,
    dependencies: AppDependencies,
    onExpand: @escaping () -> Void,
    onClose: @escaping () -> Void
  ) {
    self.peer = peer
    self.dependencies = dependencies
    self.onExpand = onExpand
    self.onClose = onClose
    _botChatSettingsCoordinator = State(initialValue: BotChatSettingsCoordinator(peer: peer))
    _agentThreadToolbarModel = StateObject(wrappedValue: AgentThreadToolbarModel(peer: peer))
    _titleModel = State(initialValue: ChatRouteToolbarTitleModel(
      peer: peer,
      db: dependencies.database
    ))
  }

  var body: some View {
    let appearance = ChatViewAppearance(
      surfaceStyle: .replyThread,
      additionalTopContentInset: ReplyThreadPaneMetrics.floatingToolbarContentInset
    )

    ReplyThreadPaneChatView(
      peer: peer,
      dependencies: dependencies,
      toolbarState: toolbarState,
      appearance: appearance
    )
    .overlay {
      GeometryReader { geometry in
        ReplyThreadPaneControls(
          title: titleModel.title,
          status: titleModel.status,
          botChatSettingsCoordinator: botChatSettingsCoordinator,
          agentThreadToolbarModel: agentThreadToolbarModel,
          toolbarState: toolbarState,
          updateAgentContext: { context in
            _ = try await dependencies.realtimeV2.send(.updateChatInfo(
              chatID: agentThreadToolbarModel.chatID,
              title: nil,
              emoji: nil,
              agentContext: context
            ))
          },
          onExpand: onExpand,
          onClose: onClose
        )
          .padding(
            .top,
            geometry.safeAreaInsets.top + Theme.toolbarHeight
              + ReplyThreadPaneMetrics.floatingToolbarTopSpacing
          )
          .padding(.horizontal, 8)
          .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topTrailing)
      }
    }
    .modifier(ChatToolbarParticipantsTitlePresentations(
      peer: peer,
      dependencies: dependencies,
      toolbarState: toolbarState
    ))
    .task(id: peer.toString(), priority: .utility) {
      agentThreadToolbarModel.start(database: dependencies.database)
      botChatSettingsCoordinator.startObservingDiscoveryScope(in: dependencies.database)
      await botChatSettingsCoordinator.warmUp()
    }
    .onDisappear {
      toolbarState.dismissPresentation()
      agentThreadToolbarModel.cancel()
      botChatSettingsCoordinator.cancel()
    }
  }
}

private struct ReplyThreadPaneControls: View {
  let title: String
  let status: ChatRouteToolbarTitleModel.Status
  let botChatSettingsCoordinator: BotChatSettingsCoordinator
  @ObservedObject var agentThreadToolbarModel: AgentThreadToolbarModel
  let toolbarState: ChatToolbarState
  let updateAgentContext: (AgentThreadContext) async throws -> Void
  let onExpand: () -> Void
  let onClose: () -> Void

  var body: some View {
    let shape = Capsule()
    let content = HStack(spacing: 2) {
      ReplyThreadPaneControlButton(
        systemImage: "arrow.up.left.and.arrow.down.right",
        help: String(localized: "Open as Chat"),
        accessibilityLabel: String(localized: "Open Thread as Chat"),
        action: onExpand
      )

      VStack(alignment: .leading, spacing: 0) {
        Text(title)
          .font(.system(size: 12, weight: .medium))
          .lineLimit(1)
          .truncationMode(.tail)

        if status.isTyping || status.isWorking || status.sendingKind != nil, let typingText = status.text {
          HStack(spacing: 3) {
            if status.isWorking {
              WorkingActivityIndicator(color: Color(nsColor: Theme.accentColor))
            } else if status.isTyping {
              TypingActivityIndicator(
                dotSize: 2,
                spacing: 1,
                color: Color(nsColor: Theme.accentColor),
                lift: 1
              )
            } else if let kind = status.sendingKind {
              SendingActivityIndicator(
                kind: kind,
                color: Color(nsColor: Theme.accentColor),
                size: CGSize(width: 12, height: 9)
              )
            }

            Text(typingText)
              .font(.system(size: 9))
              .foregroundStyle(Color(nsColor: Theme.accentColor))
              .lineLimit(1)
              .truncationMode(.tail)
          }
        }
      }
      .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
      .accessibilityElement(children: .combine)

      if botChatSettingsCoordinator.isToolbarVisible || agentThreadToolbarModel.context != nil {
        BotChatSettingsToolbarButton(
          coordinator: botChatSettingsCoordinator,
          agentThreadModel: agentThreadToolbarModel,
          toolbarState: toolbarState,
          updateAgentContext: updateAgentContext
        )
        .buttonStyle(ReplyThreadPaneControlButtonStyle())
      }

      ReplyThreadPaneControlButton(
        systemImage: "xmark",
        help: String(localized: "Close Thread"),
        accessibilityLabel: String(localized: "Close Thread"),
        action: onClose
      )
    }
    .padding(4)
    .frame(height: ReplyThreadPaneMetrics.floatingToolbarHeight)

    if #available(macOS 26.0, *) {
      content
        .glassEffect(.regular, in: shape)
    } else {
      content
        .background(.ultraThinMaterial, in: shape)
        .overlay {
          shape.strokeBorder(Color.primary.opacity(0.1), lineWidth: 0.5)
        }
        .shadow(color: .black.opacity(0.08), radius: 8, y: 3)
    }
  }
}

private struct ReplyThreadPaneControlButton: View {
  let systemImage: String
  let help: String
  let accessibilityLabel: String
  let action: () -> Void

  var body: some View {
    Button(action: action) {
      Image(systemName: systemImage)
    }
    .buttonStyle(ReplyThreadPaneControlButtonStyle())
    .focusable(false)
    .help(help)
    .accessibilityLabel(accessibilityLabel)
  }
}

private struct ReplyThreadPaneControlButtonStyle: ButtonStyle {
  @State private var isHovered = false

  func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .labelStyle(.iconOnly)
      .font(.system(size: 11, weight: .medium))
      .symbolRenderingMode(.monochrome)
      .foregroundStyle(Color.secondary)
      .frame(width: 26, height: 26)
      .background {
        RoundedRectangle(cornerRadius: 6, style: .continuous)
          .fill(Color.primary.opacity(configuration.isPressed ? 0.1 : (isHovered ? 0.08 : 0)))
      }
      .contentShape(.interaction, RoundedRectangle(cornerRadius: 6, style: .continuous))
      .onHover { isHovered = $0 }
  }
}

private struct ReplyThreadPaneChatView: View {
  let peer: Peer
  let dependencies: AppDependencies
  let toolbarState: ChatToolbarState
  let appearance: ChatViewAppearance

  var body: some View {
    AppKitRouteViewController<ChatViewAppKit>(
      make: {
        ChatViewAppKit(
          peerId: peer,
          dependencies: dependencies,
          appearance: appearance,
          toolbarState: toolbarState
        )
      },
      dismantle: { controller in
        controller.dispose()
      }
    )
    .ignoresSafeArea(.all, edges: .vertical)
    .background(Color(nsColor: appearance.surfaceBackgroundColor))
    // TODO: macOS 27 currently associates the native window-toolbar scroll-edge
    // background with the primary ChatRoute's AppKit scroll view. Revisit when
    // SwiftUI can share that toolbar treatment with a secondary AppKit chat.
    .chatScrollEdgeEffect()
    .frame(maxWidth: .infinity, maxHeight: .infinity)
  }
}

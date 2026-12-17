import InlineKit
import Logger
import SwiftUI

struct ChatToolbarParticipantsButton: View {
  let peer: Peer
  let dependencies: AppDependencies
  let toolbarState: ChatToolbarState

  @StateObject private var participantsHost: PeerBoundObject<ChatParticipantsWithMembersViewModel>

  init(peer: Peer, dependencies: AppDependencies, toolbarState: ChatToolbarState) {
    self.peer = peer
    self.dependencies = dependencies
    self.toolbarState = toolbarState
    _participantsHost = StateObject(wrappedValue: PeerBoundObject(
      peer: peer,
      model: Self.makeViewModel(peer: peer, dependencies: dependencies)
    ))
  }

  private var participantsViewModel: ChatParticipantsWithMembersViewModel {
    participantsHost.model(for: peer) { Self.makeViewModel(peer: $0, dependencies: dependencies) }
  }

  private static func makeViewModel(
    peer: Peer,
    dependencies: AppDependencies
  ) -> ChatParticipantsWithMembersViewModel {
    ChatParticipantsWithMembersViewModel(db: dependencies.database, chatId: peer.asThreadId() ?? -1)
  }

  var body: some View {
    let participantsViewModel = participantsViewModel
    ParticipantsButton(participants: participantsViewModel.participants) {
      toolbarState.presentParticipantsPopover()
    }
    .accessibilityLabel("Participants")
    .onAppear {
      toolbarState.handleAppear(.participants)
    }
    .onDisappear {
      toolbarState.handleDisappear(.participants)
    }
    .modifier(ChatToolbarParticipantsPresentations(
      peer: peer,
      dependencies: dependencies,
      toolbarState: toolbarState,
      anchor: .button(.participants),
      participantsViewModel: participantsViewModel
    ))
  }
}

struct ChatToolbarParticipantsTitlePresentations: ViewModifier {
  let peer: Peer
  let dependencies: AppDependencies
  let toolbarState: ChatToolbarState

  @State private var participantsViewModel: ChatParticipantsWithMembersViewModel?
  @State private var chat: Chat?
  @State private var task: Task<Void, Never>?

  init(peer: Peer, dependencies: AppDependencies, toolbarState: ChatToolbarState) {
    self.peer = peer
    self.dependencies = dependencies
    self.toolbarState = toolbarState
  }

  func body(content: Content) -> some View {
    content
      .popover(isPresented: Binding(
        get: { toolbarState.presentation == .participantsPopover(.title) },
        set: { isPresented in
          guard !isPresented, toolbarState.presentation == .participantsPopover(.title) else { return }
          toolbarState.dismissPresentation()
        }
      ), arrowEdge: .bottom) {
        if let participantsViewModel {
          ParticipantsToolbarPopoverContent(
            participantsViewModel: participantsViewModel,
            peer: peer,
            dependencies: dependencies,
            isPresented: Binding(
              get: { toolbarState.presentation == .participantsPopover(.title) },
              set: { isPresented in
                guard !isPresented, toolbarState.presentation == .participantsPopover(.title) else { return }
                toolbarState.dismissPresentation()
              }
            ),
            onAddParticipants: {
              toolbarState.presentAddParticipants(from: .title)
            }
          )
        } else {
          ProgressView()
            .controlSize(.small)
            .frame(width: 180, height: 240)
        }
      }
      .sheet(isPresented: Binding(
        get: { toolbarState.presentation == .addParticipants(.title) },
        set: { isPresented in
          guard !isPresented, toolbarState.presentation == .addParticipants(.title) else { return }
          toolbarState.dismissPresentation()
        }
      )) {
        if let participantsViewModel, let chat {
          AddParticipantsContent(
            chat: chat,
            participants: participantsViewModel.participants,
            groupParticipants: participantsViewModel.groupParticipants,
            dependencies: dependencies,
            isPresented: Binding(
              get: { toolbarState.presentation == .addParticipants(.title) },
              set: { isPresented in
                guard !isPresented, toolbarState.presentation == .addParticipants(.title) else { return }
                toolbarState.dismissPresentation()
              }
            )
          )
        }
      }
      .modifier(ChatToolbarMentionParticipantPromptPresentation(
        peer: peer,
        toolbarState: toolbarState,
        anchor: .title
      ))
      .onChange(of: toolbarState.presentation, initial: true) { _, presentation in
        handlePresentation(presentation)
      }
      .onChange(of: peer.toString()) { _, _ in
        reset()
      }
      .onDisappear {
        task?.cancel()
      }
  }

  private func handlePresentation(_ presentation: ChatToolbarState.Presentation?) {
    guard presentation == .participantsPopover(.title) || presentation == .addParticipants(.title) else { return }
    guard let participantsViewModel = ensureParticipantsViewModel() else { return }

    task?.cancel()
    task = Task {
      if case .thread = peer {
        await participantsViewModel.refetchParticipants()
      }

      guard !Task.isCancelled else { return }
      if presentation == .addParticipants(.title) {
        await loadChat()
      }
    }
  }

  private func ensureParticipantsViewModel() -> ChatParticipantsWithMembersViewModel? {
    if let participantsViewModel {
      return participantsViewModel
    }

    guard case let .thread(chatId) = peer else { return nil }
    let viewModel = ChatParticipantsWithMembersViewModel(db: dependencies.database, chatId: chatId)
    participantsViewModel = viewModel
    return viewModel
  }

  private func loadChat() async {
    guard case let .thread(chatId) = peer else { return }

    do {
      let loadedChat = try await dependencies.database.reader.read { db in
        try Chat.fetchOne(db, id: chatId)
      }
      guard !Task.isCancelled else { return }
      chat = loadedChat
    } catch {
      Log.shared.error("Failed to load chat for toolbar participants", error: error)
    }
  }

  private func reset() {
    task?.cancel()
    task = nil
    participantsViewModel = nil
    chat = nil
  }
}

private struct ChatToolbarParticipantsPresentations: ViewModifier {
  let peer: Peer
  let dependencies: AppDependencies
  let toolbarState: ChatToolbarState
  let anchor: ChatToolbarState.Anchor
  @ObservedObject var participantsViewModel: ChatParticipantsWithMembersViewModel

  @State private var chat: Chat?
  @State private var task: Task<Void, Never>?

  func body(content: Content) -> some View {
    let presentation = toolbarState.presentation

    content
      .popover(isPresented: Binding(
        get: { presentation == .participantsPopover(anchor) },
        set: { isPresented in
          guard !isPresented, toolbarState.presentation == .participantsPopover(anchor) else { return }
          toolbarState.dismissPresentation()
        }
      ), arrowEdge: .bottom) {
        ParticipantsToolbarPopoverContent(
          participantsViewModel: participantsViewModel,
          peer: peer,
          dependencies: dependencies,
          isPresented: Binding(
            get: { toolbarState.presentation == .participantsPopover(anchor) },
            set: { isPresented in
              guard !isPresented, toolbarState.presentation == .participantsPopover(anchor) else { return }
              toolbarState.dismissPresentation()
            }
          ),
          onAddParticipants: {
            toolbarState.presentAddParticipants(from: anchor)
          }
        )
      }
      .sheet(isPresented: Binding(
        get: { presentation == .addParticipants(anchor) },
        set: { isPresented in
          guard !isPresented, toolbarState.presentation == .addParticipants(anchor) else { return }
          toolbarState.dismissPresentation()
        }
      )) {
        if let chat {
          AddParticipantsContent(
            chat: chat,
            participants: participantsViewModel.participants,
            groupParticipants: participantsViewModel.groupParticipants,
            dependencies: dependencies,
            isPresented: Binding(
              get: { toolbarState.presentation == .addParticipants(anchor) },
              set: { isPresented in
                guard !isPresented, toolbarState.presentation == .addParticipants(anchor) else { return }
                toolbarState.dismissPresentation()
              }
            )
          )
        }
      }
      .modifier(ChatToolbarMentionParticipantPromptPresentation(
        peer: peer,
        toolbarState: toolbarState,
        anchor: anchor
      ))
      .onChange(of: toolbarState.presentation, initial: true) { _, presentation in
        handlePresentation(presentation)
      }
      .onChange(of: peer) { _, _ in
        // A stable route keeps this button for the next chat; drop the last chat's loaded chat.
        task?.cancel()
        task = nil
        chat = nil
      }
      .onDisappear {
        task?.cancel()
      }
  }

  private func handlePresentation(_ presentation: ChatToolbarState.Presentation?) {
    guard presentation == .participantsPopover(anchor) || presentation == .addParticipants(anchor) else { return }

    task?.cancel()
    task = Task {
      if case .thread = peer {
        await participantsViewModel.refetchParticipants()
      }

      guard !Task.isCancelled else { return }
      if presentation == .addParticipants(anchor) {
        await loadChat()
      }
    }
  }

  private func loadChat() async {
    guard case let .thread(chatId) = peer else { return }

    do {
      let loadedChat = try await dependencies.database.reader.read { db in
        try Chat.fetchOne(db, id: chatId)
      }
      guard !Task.isCancelled else { return }
      chat = loadedChat
    } catch {
      Log.shared.error("Failed to load chat for toolbar participants", error: error)
    }
  }
}

private struct ChatToolbarMentionParticipantPromptPresentation: ViewModifier {
  let peer: Peer
  let toolbarState: ChatToolbarState
  let anchor: ChatToolbarState.Anchor

  @State private var isAdding = false

  func body(content: Content) -> some View {
    content
      .popover(isPresented: Binding(
        get: { toolbarState.mentionParticipantPromptItems(for: anchor) != nil },
        set: { isPresented in
          guard !isPresented, toolbarState.mentionParticipantPromptItems(for: anchor) != nil else { return }
          toolbarState.dismissPresentation()
        }
      ), arrowEdge: .bottom) {
        if let items = toolbarState.mentionParticipantPromptItems(for: anchor) {
          MentionedParticipantsPromptView(
            items: items,
            isAdding: isAdding,
            onAdd: {
              add(items)
            }
          )
        }
      }
  }

  @MainActor
  private func add(_ items: [MentionCompletionItem]) {
    guard case let .thread(chatId) = peer else { return }
    guard !isAdding else { return }

    isAdding = true

    Task { @MainActor in
      defer {
        isAdding = false
      }

      var addedCount = 0

      for item in items {
        do {
          switch item {
            case let .user(user):
              try await Api.realtime.send(.addChatParticipant(
                chatID: chatId,
                userID: user.userInfo.user.id
              ))
            case let .group(group):
              try await Api.realtime.send(.addChatParticipant(
                chatID: chatId,
                groupID: group.id
              ))
            case .agent:
              continue
          }
          addedCount += 1
        } catch {
          Log.shared.error("Failed to add mentioned participant from prompt", error: error)
        }
      }

      guard addedCount > 0 else {
        ToastCenter.shared.showError(String(localized: "Failed to add participants"))
        return
      }

      toolbarState.dismissPresentation()
    }
  }
}

private struct ParticipantsToolbarPopoverContent: View {
  @ObservedObject var participantsViewModel: ChatParticipantsWithMembersViewModel
  let peer: Peer
  let dependencies: AppDependencies
  let isPresented: Binding<Bool>
  let onAddParticipants: () -> Void

  var body: some View {
    ParticipantsPopoverView(
      participants: participantsViewModel.participants,
      groupParticipants: participantsViewModel.groupParticipants,
      currentUserId: dependencies.auth.currentUserId,
      peer: peer,
      dependencies: dependencies,
      isPresented: isPresented,
      onAddParticipants: onAddParticipants
    )
    .frame(width: 180, height: 240)
  }
}

private struct AddParticipantsContent: View {
  let chat: Chat
  let participants: [UserInfo]
  let groupParticipants: [UserGroup]
  let dependencies: AppDependencies
  let isPresented: Binding<Bool>

  var body: some View {
    if let spaceId = chat.spaceId {
      AddParticipantsSheet(
        chatId: chat.id,
        spaceId: spaceId,
        currentParticipants: participants,
        currentGroupParticipants: groupParticipants,
        db: dependencies.database,
        isPresented: isPresented
      )
    } else {
      AddHomeParticipantsSheet(
        chatId: chat.id,
        currentUserId: dependencies.auth.currentUserId,
        currentParticipants: participants,
        db: dependencies.database,
        isPresented: isPresented
      )
    }
  }
}

private struct ParticipantsButton: View {
  let participants: [UserInfo]
  let action: () -> Void

  @Environment(\.macToolbarLayout) private var toolbarLayout

  private var visibleParticipants: [UserInfo] {
    Array(participants.prefix(toolbarLayout.visibleParticipantCount))
  }

  private var buttonWidth: CGFloat {
    let count = visibleParticipants.count
    let width = CGFloat(count) * toolbarLayout.participantAvatarSize
      - CGFloat(max(0, count - 1)) * toolbarLayout.participantOverlap
      + toolbarLayout.participantHorizontalPadding
    return max(toolbarLayout == .compact ? 26 : 32, width)
  }

  var body: some View {
    Button(action: action) {
      Label("Participants", systemImage: "person.2")
        .frame(width: buttonWidth)
        .opacity(0)
        .overlay {
          ParticipantAvatarStack(
            participants: visibleParticipants,
            avatarSize: toolbarLayout.participantAvatarSize,
            overlap: toolbarLayout.participantOverlap,
            horizontalPadding: toolbarLayout.participantHorizontalPadding
          )
        }
    }
  }
}

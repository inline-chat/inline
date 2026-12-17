import Combine
import GRDB
import InlineKit
import InlineUI
import Logger
import SwiftUI

public struct ParticipantsPopoverView: View {
  let participants: [UserInfo]
  let groupParticipants: [UserGroup]
  let currentUserId: Int64?
  let peer: Peer
  let dependencies: AppDependencies
  let onAddParticipants: (() -> Void)?
  @Binding var isPresented: Bool
  @State private var searchText = ""
  @State private var chat: Chat?
  @State private var isOwnerOrAdmin = false
  @State private var isCreator = false
  @State private var showRemoveConfirmation = false
  @State private var participantPendingRemoval: UserInfo?
  @State private var showRemoveGroupConfirmation = false
  @State private var groupPendingRemoval: UserGroup?
  @State private var showVisibilityPicker = false
  @State private var selectedParticipantIds: Set<Int64> = []
  @State private var chatSubscription: AnyCancellable?

  public init(
    participants: [UserInfo],
    groupParticipants: [UserGroup] = [],
    currentUserId: Int64?,
    peer: Peer,
    dependencies: AppDependencies,
    isPresented: Binding<Bool>,
    onAddParticipants: (() -> Void)? = nil
  ) {
    self.participants = participants
    self.groupParticipants = groupParticipants
    self.currentUserId = currentUserId
    self.peer = peer
    self.dependencies = dependencies
    _isPresented = isPresented
    self.onAddParticipants = onAddParticipants
  }

  private var filteredParticipants: [UserInfo] {
    if searchText.isEmpty {
      return participants
    }
    return participants.filter { participant in
      let name = "\(participant.user.firstName ?? "") \(participant.user.lastName ?? "")"
        .trimmingCharacters(in: .whitespaces)
      let username = participant.user.username ?? ""
      let email = participant.user.email ?? ""

      return name.localizedCaseInsensitiveContains(searchText) ||
        username.localizedCaseInsensitiveContains(searchText) ||
        email.localizedCaseInsensitiveContains(searchText)
    }
  }

  private var filteredGroups: [UserGroup] {
    if searchText.isEmpty {
      return groupParticipants
    }

    return groupParticipants.filter { group in
      group.name.localizedCaseInsensitiveContains(searchText) ||
        (group.description?.localizedCaseInsensitiveContains(searchText) == true)
    }
  }

  private var shouldShowSearch: Bool {
    participants.count + groupParticipants.count >= 5
  }

  private var isShowingInheritedParticipants: Bool {
    guard case .thread = peer,
          let chat
    else {
      return false
    }
    return chat.parentChatId != nil
  }

  private var canManageParticipants: Bool {
    guard case .thread = peer,
          let chat,
          !isShowingInheritedParticipants,
          chat.isPublic == false
    else {
      return false
    }
    return isOwnerOrAdmin || isCreator
  }

  private var canAddParticipants: Bool {
    guard !isShowingInheritedParticipants else { return false }
    return ChatParticipantPolicy.canAdd(chat: chat)
  }

  private var canToggleVisibility: Bool {
    guard case .thread = peer,
          let chat,
          !isShowingInheritedParticipants,
          chat.spaceId != nil,
          (isOwnerOrAdmin || isCreator)
    else {
      return false
    }
    return true
  }

  public var body: some View {
    VStack(alignment: .leading, spacing: 4) {
      VStack(alignment: .leading, spacing: 2) {
        HStack {
          Text("Access (\(participants.count + groupParticipants.count))")
            .font(.system(size: 13, weight: .semibold))

          Spacer()

          if canAddParticipants {
            Button(action: {
              onAddParticipants?()
            }) {
              Image(systemName: "person.fill.badge.plus")
                .font(.system(size: 15))
                .foregroundColor(.blue)
            }
            .buttonStyle(.plain)
          }
        }

        if isShowingInheritedParticipants {
          Text("Inherited from parent thread")
            .font(.system(size: 11))
            .foregroundColor(.secondary)
        }
      }
      .padding(.horizontal, 12)
      .padding(.top, 10)
      .padding(.bottom, 4)

      if canToggleVisibility, let chat {
        Button(action: {
          if chat.isPublic == true {
            let currentUserId = dependencies.auth.currentUserId
            selectedParticipantIds = currentUserId.map { [$0] } ?? []
            showVisibilityPicker = true
          } else {
            updateVisibility(isPublic: true, participantIds: [])
          }
        }) {
          HStack(spacing: 6) {
            Image(systemName: chat.isPublic == true ? "lock.fill" : "globe")
              .font(.system(size: 12))
            Text(chat.isPublic == true ? "Make Private" : "Make Public")
              .font(.system(size: 12, weight: .medium))
          }
        }
        .buttonStyle(.plain)
        .padding(.horizontal, 12)
      }

      // Search (for 10+ participants)
      if shouldShowSearch {
        SearchField(text: $searchText, placeholder: String(localized: "Search participants..."))
          .padding(.horizontal, 10)
      }

      // Participant List
      ScrollView {
        LazyVStack(alignment: .leading, spacing: 0) {
          if !filteredGroups.isEmpty {
            SectionHeader(String(localized: "Groups"))

            ForEach(filteredGroups) { group in
              GroupAccessRow(
                group: group,
                canManageParticipants: canManageParticipants,
                onRequestRemove: {
                  groupPendingRemoval = group
                  showRemoveGroupConfirmation = true
                }
              )
              .padding(.horizontal, 10)
            }
          }

          if !filteredParticipants.isEmpty {
            SectionHeader(String(localized: "People"))

            ForEach(filteredParticipants, id: \.id) { participant in
              ParticipantRow(
                participant: participant,
                isCurrentUser: participant.id == currentUserId,
                canManageParticipants: canManageParticipants,
                onRequestRemove: {
                  participantPendingRemoval = participant
                  showRemoveConfirmation = true
                }
              )
              .padding(.horizontal, 10)
            }
          }
        }
        .padding(.vertical, 2)
      }
      .frame(maxHeight: shouldShowSearch ? 200 : 220)
    }
    .padding(.bottom, 4)
    .task {
      subscribeToChatUpdates()
      await loadChat()
    }
    .onDisappear {
      chatSubscription?.cancel()
      chatSubscription = nil
    }
    .confirmationDialog(
      "Remove participant?",
      isPresented: $showRemoveConfirmation,
      presenting: participantPendingRemoval,
      actions: { participant in
        Button("Cancel", role: .cancel) {}
        Button("Remove", role: .destructive) {
          removeParticipant(userId: participant.user.id)
        }
      },
      message: { participant in
        Text("Remove \(participant.user.shortDisplayName) from this chat?")
      }
    )
    .confirmationDialog(
      "Remove group access?",
      isPresented: $showRemoveGroupConfirmation,
      presenting: groupPendingRemoval,
      actions: { group in
        Button("Cancel", role: .cancel) {}
        Button("Remove", role: .destructive) {
          removeGroupParticipant(groupId: group.id)
        }
      },
      message: { group in
        Text("Remove \(group.name) from this chat? Members may still have access through direct participants, parent access, or another group.")
      }
    )
    .sheet(isPresented: $showVisibilityPicker) {
      if let chat, let spaceId = chat.spaceId {
        ChatVisibilityParticipantsSheet(
          spaceId: spaceId,
          selectedUserIds: $selectedParticipantIds,
          db: dependencies.database,
          isPresented: $showVisibilityPicker,
          onConfirm: { participantIds in
            updateVisibility(isPublic: false, participantIds: Array(participantIds))
          }
        )
      }
    }
  }

  private func loadChat() async {
    guard case let .thread(chatId) = peer else { return }

    do {
      let loadedChat = try await dependencies.database.dbWriter.read { db in
        try Chat.fetchOne(db, id: chatId)
      }
      chat = loadedChat

      guard let loadedChat, let currentUserId = dependencies.auth.currentUserId else {
        isOwnerOrAdmin = false
        isCreator = false
        return
      }

      // Creator status shouldn't depend on the chat having a space.
      isCreator = loadedChat.createdBy == currentUserId

      // Owner/admin only makes sense for space-backed chats.
      if let spaceId = loadedChat.spaceId {
        let member = try await dependencies.database.dbWriter.read { db in
          try Member
            .filter(Column("spaceId") == spaceId)
            .filter(Column("userId") == currentUserId)
            .fetchOne(db)
        }
        isOwnerOrAdmin = member?.role == .owner || member?.role == .admin
      } else {
        isOwnerOrAdmin = false
      }
    } catch {
      Log.shared.error("Failed to load chat for participants", error: error)
    }
  }

  @MainActor
  private func subscribeToChatUpdates() {
    guard chatSubscription == nil else { return }
    guard case let .thread(chatId) = peer else { return }

    chatSubscription = ObjectCache.shared.getChatPublisher(id: chatId)
      .sink { updatedChat in
        DispatchQueue.main.async {
          self.chat = updatedChat
        }
      }
  }

  private func updateVisibility(isPublic: Bool, participantIds: [Int64]) {
    guard case let .thread(chatId) = peer else { return }

    Task {
      do {
        _ = try await Api.realtime.send(.updateChatVisibility(
          chatID: chatId,
          isPublic: isPublic,
          participantIDs: participantIds
        ))
        do {
          try await Api.realtime.send(.getChatParticipants(chatID: chatId))
        } catch {
          Log.shared.error("Failed to refetch chat participants after visibility update", error: error)
        }
      } catch {
        Log.shared.error("Failed to update chat visibility", error: error)
      }
    }
  }

  private func removeParticipant(userId: Int64) {
    guard case let .thread(chatId) = peer else { return }
    if let currentUserId, currentUserId == userId { return }

    Task {
      do {
        _ = try await Api.realtime.send(.removeChatParticipant(chatID: chatId, userID: userId))
        do {
          try await Api.realtime.send(.getChatParticipants(chatID: chatId))
        } catch {
          Log.shared.error("Failed to refetch chat participants after removal", error: error)
        }
      } catch {
        Log.shared.error("Failed to remove participant", error: error)
      }
    }
  }

  private func removeGroupParticipant(groupId: Int64) {
    guard case let .thread(chatId) = peer else { return }

    Task {
      do {
        _ = try await Api.realtime.send(.removeChatParticipant(chatID: chatId, groupID: groupId))
        do {
          try await Api.realtime.send(.getChatParticipants(chatID: chatId))
        } catch {
          Log.shared.error("Failed to refetch chat participants after group removal", error: error)
        }
      } catch {
        Log.shared.error("Failed to remove group participant", error: error)
      }
    }
  }
}

private struct SectionHeader: View {
  let title: String

  init(_ title: String) {
    self.title = title
  }

  var body: some View {
    Text(title)
      .font(.system(size: 10, weight: .semibold))
      .foregroundStyle(.secondary)
      .padding(.horizontal, 10)
      .padding(.top, 6)
      .padding(.bottom, 2)
  }
}

private struct GroupAccessRow: View {
  let group: UserGroup
  let canManageParticipants: Bool
  let onRequestRemove: () -> Void
  @State private var isHovered = false

  var body: some View {
    HStack(spacing: 8) {
      Image(systemName: "person.3.fill")
        .font(.system(size: 11, weight: .semibold))
        .foregroundStyle(.white)
        .frame(width: 24, height: 24)
        .background(Color.accentColor)
        .clipShape(Circle())

      VStack(alignment: .leading, spacing: 0) {
        Text(group.name)
          .font(.system(size: 12, weight: .medium))
          .lineLimit(1)
        Text("\(group.memberCount) people")
          .font(.system(size: 10))
          .foregroundStyle(.secondary)
          .lineLimit(1)
      }

      Spacer()

      if canManageParticipants {
        Button(action: onRequestRemove) {
          Image(systemName: "minus.circle.fill")
            .font(.system(size: 14))
            .foregroundColor(.red)
            .opacity(isHovered ? 0.9 : 0.0)
        }
        .buttonStyle(.plain)
        .allowsHitTesting(isHovered)
        .accessibilityLabel("Remove group access")
      }
    }
    .padding(.vertical, 3)
    .contentShape(Rectangle())
    .onHover { hovering in
      isHovered = hovering
    }
    .contextMenu {
      if canManageParticipants {
        Button(role: .destructive, action: onRequestRemove) {
          Label("Remove Group Access", systemImage: "minus.circle")
        }
      }
    }
  }
}

private struct ParticipantRow: View {
  let participant: UserInfo
  let isCurrentUser: Bool
  let canManageParticipants: Bool
  let onRequestRemove: () -> Void
  @State private var isHovered = false

  var body: some View {
    HStack(spacing: 8) {
      UserAvatar(user: participant.user, size: 24)

      VStack(alignment: .leading, spacing: 0) {
        HStack(spacing: 4) {
          Text(displayName)
            .font(.system(size: 12, weight: .medium))

          if isCurrentUser {
            Text("(You)")
              .font(.system(size: 10))
              .foregroundColor(.secondary)
          }
        }
      }

      Spacer()

      if canManageParticipants, !isCurrentUser {
        Button(action: onRequestRemove) {
          Image(systemName: "minus.circle.fill")
            .font(.system(size: 14))
            .foregroundColor(.red)
            .opacity(isHovered ? 0.9 : 0.0)
        }
        .buttonStyle(.plain)
        .allowsHitTesting(isHovered)
        .accessibilityLabel("Remove participant")
      }
    }
    .padding(.vertical, 3)
    .contentShape(Rectangle())
    .onHover { hovering in
      isHovered = hovering
    }
    .contextMenu {
      if canManageParticipants, !isCurrentUser {
        Button(role: .destructive, action: onRequestRemove) {
          Label("Remove Participant", systemImage: "minus.circle")
        }
      }
    }
  }

  private var displayName: String {
    let name = "\(participant.user.firstName ?? "") \(participant.user.lastName ?? "")"
      .trimmingCharacters(in: .whitespaces)
    return name.isEmpty ? (participant.user.username ?? participant.user.email ?? "Unknown") : name
  }
}

private struct SearchField: View {
  @Binding var text: String
  let placeholder: String

  var body: some View {
    HStack {
      Image(systemName: "magnifyingglass")
        .foregroundColor(.secondary)
        .font(.system(size: 12))

      TextField(placeholder, text: $text)
        .textFieldStyle(.plain)
        .font(.system(size: 12))
    }
    .padding(.horizontal, 6)
    .padding(.vertical, 3)
    .background(Color.gray.opacity(0.1))
    .cornerRadius(4)
  }
}

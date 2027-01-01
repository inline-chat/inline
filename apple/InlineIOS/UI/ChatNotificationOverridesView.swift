import InlineKit
import InlineUI
import Logger
import SwiftUI

/// One kind of own setting, naming its first chats.
struct ChatNotificationOverrideLine: View {
  let group: ChatNotificationOverrideGroup

  private static let namedChats = 2

  var body: some View {
    HStack(spacing: 12) {
      Image(systemName: group.selection.overrideSystemImage)
        .font(.system(size: 15, weight: .medium))
        .foregroundStyle(.secondary)
        .frame(width: 36)
      Text(group.selection.overrideTitle)
        .fixedSize()
      Spacer(minLength: 8)
      Text(group.chats.prefix(Self.namedChats).map(\.title).joined(separator: ", "))
        .foregroundStyle(.secondary)
        .lineLimit(1)
      if group.chats.count > Self.namedChats {
        Text(verbatim: "+\(group.chats.count - Self.namedChats)")
          .foregroundStyle(.secondary)
          .fixedSize()
      }
    }
    .font(.subheadline)
  }
}

/// Every chat with its own setting, each with the choice to change it or go back to the default.
struct ChatNotificationOverridesView: View {
  @ObservedObject var overrides: ChatNotificationOverridesModel
  @ObservedObject private var settings = INUserSettings.current.notification

  var body: some View {
    let chats = ChatNotificationOverrideGroup.groups(overrides.chats, defaultMode: settings.mode)
      .flatMap(\.chats)

    List(chats) { chat in
      HStack(spacing: 12) {
        if let user = chat.user {
          UserAvatar(userInfo: user, size: 32)
        } else if let thread = chat.chat {
          ThreadIconView(ThreadIconDescriptor(chat: thread), size: .regular(32))
        }
        Text(chat.title)
          .lineLimit(1)
        Spacer(minLength: 8)
        Picker("Notifications for \(chat.title)", selection: Binding(
          get: { chat.selection },
          set: { set($0, for: chat.peer) }
        )) {
          Text("Default").tag(DialogNotificationSettingSelection.global)
          ForEach([DialogNotificationSettingSelection.all, .mentions, .none], id: \.self) { selection in
            Text(selection.overrideTitle).tag(selection)
          }
        }
        .labelsHidden()
        .pickerStyle(.menu)
        .tint(.secondary)
        .fixedSize()
      }
    }
    .listStyle(.plain)
    .overlay {
      if chats.isEmpty {
        Text("Every chat follows your default.")
          .foregroundStyle(.secondary)
      }
    }
    .navigationTitle("Chats with their own setting")
    .navigationBarTitleDisplayMode(.inline)
  }

  private func set(_ selection: DialogNotificationSettingSelection, for peer: Peer) {
    Task {
      do {
        try await overrides.set(selection, for: peer)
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
}

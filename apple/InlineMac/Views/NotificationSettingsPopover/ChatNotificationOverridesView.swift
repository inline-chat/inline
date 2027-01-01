import InlineKit
import Logger
import SwiftUI

/// One line for each kind of own setting, naming the first chats, at the bottom of the bell menu.
struct ChatNotificationOverrideLines: View {
  let groups: [ChatNotificationOverrideGroup]
  let onOpen: () -> Void

  var body: some View {
    VStack(alignment: .leading, spacing: 1) {
      ForEach(groups) { group in
        ChatNotificationOverrideLine(group: group, onOpen: onOpen)
      }
    }
  }
}

private struct ChatNotificationOverrideLine: View {
  let group: ChatNotificationOverrideGroup
  let onOpen: () -> Void

  @State private var hovered = false

  var body: some View {
    Button(action: onOpen) {
      HStack(spacing: 8) {
        Image(systemName: group.selection.overrideSystemImage)
          .font(.system(size: 12, weight: .medium))
          .foregroundStyle(.secondary)
          .frame(width: 30)
        Text(group.selection.overrideTitle)
          .fixedSize()
        Spacer(minLength: 8)
        Text(names)
          .foregroundStyle(.secondary)
          .lineLimit(1)
          .truncationMode(.tail)
        if group.chats.count > Self.namedChats {
          Text(verbatim: "+\(group.chats.count - Self.namedChats)")
            .foregroundStyle(.secondary)
            .fixedSize()
        }
        Image(systemName: "chevron.right")
          .font(.system(size: 9, weight: .semibold))
          .foregroundStyle(.tertiary)
      }
      .padding(.horizontal, 4)
      .frame(height: 26)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .focusEffectDisabled(true)
    .background(
      RoundedRectangle(cornerRadius: 8)
        .fill(hovered ? Color.secondary.opacity(0.2) : Color.clear)
    )
    .onHover { hovered = $0 }
  }

  private static let namedChats = 2

  private var names: String {
    group.chats.prefix(Self.namedChats).map(\.title).joined(separator: ", ")
  }
}

/// Every chat with its own setting, each with the choice to change it or go back to the default.
struct ChatNotificationOverridesList: View {
  let groups: [ChatNotificationOverrideGroup]
  let onChange: (DialogNotificationSettingSelection, Peer) -> Void
  let onBack: () -> Void

  var body: some View {
    VStack(alignment: .leading, spacing: 4) {
      Button(action: onBack) {
        HStack(spacing: 6) {
          Image(systemName: "chevron.left")
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(.secondary)
          Text("Chats with their own setting")
            .font(.headline)
          Spacer(minLength: 0)
        }
        .padding(.horizontal, 6)
        .frame(height: 24)
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .focusEffectDisabled(true)
      .accessibilityLabel("Back")

      Divider().foregroundStyle(.tertiary)

      if groups.isEmpty {
        Text("Every chat follows your default.")
          .foregroundStyle(.secondary)
          .frame(maxWidth: .infinity)
          .padding(.vertical, 20)
      } else {
        ScrollView {
          LazyVStack(spacing: 1) {
            ForEach(groups) { group in
              ForEach(group.chats) { chat in
                row(chat)
              }
            }
          }
        }
        .scrollBounceBehavior(.basedOnSize)
        .frame(height: min(CGFloat(groups.map(\.chats.count).reduce(0, +)) * 35, 320))
      }
    }
  }

  private func row(_ chat: ChatNotificationOverride) -> some View {
    HStack(spacing: 8) {
      if let user = chat.user {
        SidebarChatIcon(peer: .user(user), size: 24)
      } else if let thread = chat.chat {
        SidebarChatIcon(peer: .chat(thread), size: 24)
      }
      Text(chat.title)
        .lineLimit(1)
      Spacer(minLength: 8)
      Picker("Notifications for \(chat.title)", selection: Binding(
        get: { chat.selection },
        set: { onChange($0, chat.peer) }
      )) {
        Text("Default").tag(DialogNotificationSettingSelection.global)
        ForEach([DialogNotificationSettingSelection.all, .mentions, .none], id: \.self) { selection in
          Text(selection.overrideTitle).tag(selection)
        }
      }
      .labelsHidden()
      .pickerStyle(.menu)
      .controlSize(.small)
      .fixedSize()
    }
    .padding(.horizontal, 6)
    .frame(height: 34)
  }
}

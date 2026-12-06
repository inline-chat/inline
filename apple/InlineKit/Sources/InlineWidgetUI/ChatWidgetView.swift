import Foundation
import InlineSharedSnapshot
import SwiftUI
import WidgetKit

/// One chat the user picked: who it is, the latest message and whether it waits on them.
public struct ChatWidgetView: View {
  @Environment(\.redactionReasons) private var redactionReasons
  let content: WidgetContent
  /// The configured chat's `WidgetChat.key`; nil until the user picks one.
  let chatKey: String?
  /// Shows the most recent chat while no chat is picked, for the widget gallery. A placed widget
  /// asks for a chat instead of following whichever chat is newest.
  let showsLatestWhenUnset: Bool
  let layout: WidgetLayout

  public init(content: WidgetContent, chatKey: String?, showsLatestWhenUnset: Bool = false, layout: WidgetLayout) {
    self.content = content
    self.chatKey = chatKey
    self.showsLatestWhenUnset = showsLatestWhenUnset
    self.layout = layout
  }

  public var body: some View {
    switch content {
    case let .snapshot(snapshot):
      if let chatKey {
        if let chat = snapshot.chat(key: chatKey) {
          chatBody(chat)
            .widgetURL(chat.deepLinkURL)
        } else {
          WidgetMessageView(text: String(localized: "Chat not found"), systemImage: "bubble.left", layout: layout)
        }
      } else if showsLatestWhenUnset, let chat = snapshot.chats.first {
        chatBody(chat)
          .widgetURL(chat.deepLinkURL)
      } else {
        WidgetMessageView(text: String(localized: "Choose a chat"), systemImage: "bubble.left", layout: layout)
      }
    case .signedOut:
      WidgetMessageView(text: String(localized: "Sign in to Inline"), systemImage: "person.crop.circle", layout: layout)
    case .openApp:
      WidgetMessageView(text: String(localized: "Open Inline to see your chats"), systemImage: "bubble.left.and.bubble.right", layout: layout)
    }
  }

  @ViewBuilder
  private func chatBody(_ chat: WidgetChat) -> some View {
    switch layout {
    case .small:
      SmallChatView(chat: chat)
    case .medium, .large, .extraLarge:
      MediumChatView(chat: chat)
    case .circular:
      ZStack(alignment: .topTrailing) {
        WidgetAvatar(chat: chat, size: 60)
          .frame(maxWidth: .infinity, maxHeight: .infinity)
        if chat.isUnread {
          Circle()
            .frame(width: 12, height: 12)
            .widgetAccentable()
        }
      }
    case .rectangular:
      RectangularChatView(chat: chat)
    case .inline:
      // One label, so the preview can't be redacted on its own: a locked device shows the title.
      let showsPreview = chat.isUnread && !chat.preview.isEmpty && !redactionReasons.contains(.privacy)
      Label(showsPreview ? "\(chat.title) · \(chat.preview)" : chat.title, systemImage: chat.kind == .user ? "person.fill" : "number")
    }
  }
}

private struct SmallChatView: View {
  let chat: WidgetChat

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      HStack(alignment: .top) {
        WidgetAvatar(chat: chat, size: 44)
        Spacer(minLength: 0)
        UnreadBadge(chat: chat)
      }
      Spacer(minLength: 6)
      Text(chat.title)
        .font(.subheadline.weight(chat.isUnread ? .semibold : .medium))
        .lineLimit(1)
      ChatPreviewText(chat: chat, emptyText: String(localized: "No messages yet"))
        .font(.caption)
        .foregroundStyle(.secondary)
        .lineLimit(2)
        .fixedSize(horizontal: false, vertical: true)
      if let date = chat.date {
        Text(WidgetDateFormat.string(for: date))
          .font(.caption2)
          .foregroundStyle(.tertiary)
          .padding(.top, 2)
      }
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
  }
}

private struct MediumChatView: View {
  let chat: WidgetChat

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(alignment: .center, spacing: 10) {
        WidgetAvatar(chat: chat, size: 40)
        VStack(alignment: .leading, spacing: 0) {
          Text(chat.title)
            .font(.headline)
            .lineLimit(1)
          if let context = chat.context {
            Text(context)
              .font(.caption)
              .foregroundStyle(.secondary)
              .lineLimit(1)
          }
        }
        Spacer(minLength: 4)
        VStack(alignment: .trailing, spacing: 2) {
          if let date = chat.date {
            Text(WidgetDateFormat.string(for: date))
              .font(.caption2)
              .foregroundStyle(chat.isUnread ? AnyShapeStyle(Color.accentColor) : AnyShapeStyle(.secondary))
          }
          UnreadBadge(chat: chat, compact: true)
        }
      }
      ChatPreviewText(chat: chat, emptyText: String(localized: "No messages yet"))
        .font(.subheadline)
        .foregroundStyle(.secondary)
        .lineLimit(3)
        .frame(maxWidth: .infinity, alignment: .leading)
      Spacer(minLength: 0)
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
  }
}

import Foundation
import InlineSharedSnapshot
import SwiftUI
import WidgetKit

/// One chat the user picked: who it is, the latest message and whether it waits on them.
public struct ChatWidgetView: View {
  let content: WidgetContent
  /// The configured chat's dialog ID; nil until the user picks one, which shows the most
  /// recent chat.
  let chatID: Int64?
  let layout: WidgetLayout

  public init(content: WidgetContent, chatID: Int64?, layout: WidgetLayout) {
    self.content = content
    self.chatID = chatID
    self.layout = layout
  }

  public var body: some View {
    switch content {
    case let .snapshot(snapshot):
      if let chat = chatID.flatMap(snapshot.chat(id:)) ?? (chatID == nil ? snapshot.chats.first : nil) {
        chatBody(chat)
          .widgetURL(chat.deepLinkURL)
      } else {
        WidgetMessageView(text: String(localized: "Chat not found"), systemImage: "bubble.left", layout: layout)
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
      Label(chat.isUnread ? "\(chat.title) · \(chat.preview)" : chat.title, systemImage: chat.kind == .user ? "person.fill" : "number")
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

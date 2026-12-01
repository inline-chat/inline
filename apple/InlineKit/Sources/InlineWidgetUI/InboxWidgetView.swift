import Foundation
import InlineSharedSnapshot
import SwiftUI
import WidgetKit

/// What a widget has to draw from.
public enum WidgetContent: Sendable {
  case snapshot(WidgetChatsSnapshot)
  case signedOut
  /// No snapshot for the signed-in account yet.
  case openApp
}

/// The chat list, narrowed to one filter. Every size names what it lists, so the widget never
/// reads as an arbitrary handful of chats.
public struct InboxWidgetView: View {
  let content: WidgetContent
  let filter: WidgetInboxFilter
  let layout: WidgetLayout

  public init(content: WidgetContent, filter: WidgetInboxFilter, layout: WidgetLayout) {
    self.content = content
    self.filter = filter
    self.layout = layout
  }

  public var body: some View {
    switch content {
    case let .snapshot(snapshot):
      snapshotBody(snapshot)
    case .signedOut:
      WidgetMessageView(text: String(localized: "Sign in to Inline"), systemImage: "person.crop.circle", layout: layout)
    case .openApp:
      WidgetMessageView(text: String(localized: "Open Inline to see your chats"), systemImage: "bubble.left.and.bubble.right", layout: layout)
    }
  }

  @ViewBuilder
  private func snapshotBody(_ snapshot: WidgetChatsSnapshot) -> some View {
    let chats = WidgetSelection.chats(in: snapshot, filter: filter, limit: WidgetSelection.rowCapacity(for: layout))
    let unread = WidgetSelection.unreadCount(in: snapshot, filter: filter)
    // Lock screen widgets show one chat or a count; a tap opens the newest unread chat the
    // filter lists, wherever it sits, or else the newest chat.
    let tapChat = WidgetSelection.chats(in: snapshot, filter: filter, limit: .max).first(where: \.isUnread) ?? chats.first
    switch layout {
    case .small:
      SmallInboxView(chats: chats, filter: filter, unreadCount: unread)
        .widgetURL(chats.first?.deepLinkURL)
    case .medium, .large, .extraLarge:
      VStack(alignment: .leading, spacing: layout == .medium ? 6 : 10) {
        InboxHeader(filter: filter, unreadCount: unread, newThreadLink: snapshot.newThreadLink)
        if chats.isEmpty {
          InboxEmptyView(filter: filter)
        } else {
          InboxRows(
            chats: chats,
            capacity: WidgetSelection.rowCapacity(for: layout),
            avatarSize: layout == .medium ? 32 : 40,
            showsContext: layout != .medium
          )
        }
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    case .circular:
      UnreadCircleView(count: unread, systemImage: filter == .unread || filter == .recent ? "bubble.left.fill" : filter.systemImage)
        .widgetURL(tapChat?.deepLinkURL)
    case .rectangular:
      if let chat = tapChat {
        RectangularChatView(chat: chat)
          .widgetURL(chat.deepLinkURL)
      } else {
        Label(filter == .unread ? String(localized: "All caught up") : String(localized: "No chats"), systemImage: "checkmark.circle")
          .font(.headline)
      }
    case .inline:
      let label = unread == 0 ? String(localized: "No unread chats") : String(localized: "\(unread) unread")
      Label(label, systemImage: "bubble.left.fill")
        .widgetURL(tapChat?.deepLinkURL)
    }
  }
}

// MARK: - Medium and large

struct InboxHeader: View {
  let filter: WidgetInboxFilter
  let unreadCount: Int
  let newThreadLink: String?

  var body: some View {
    HStack(alignment: .center, spacing: 6) {
      Text(filter.title)
        .font(.subheadline.weight(.semibold))
        .foregroundStyle(Color.accentColor)
        .widgetAccentable()
        .lineLimit(1)
      Spacer(minLength: 4)
      if unreadCount > 0, filter != .unread {
        Text("\(unreadCount > 99 ? "99+" : "\(unreadCount)") unread")
          .font(.caption.weight(.medium).monospacedDigit())
          .foregroundStyle(.secondary)
          .lineLimit(1)
      }
      if let url = newThreadLink.flatMap(URL.init(string:)) {
        Link(destination: url) {
          Image(systemName: "square.and.pencil")
            .font(.system(size: 13, weight: .semibold))
            .foregroundStyle(Color.accentColor)
            .frame(width: 26, height: 26)
            .background(Circle().fill(Color.accentColor.opacity(0.14)))
            .widgetAccentable()
        }
        .accessibilityLabel(Text("New Thread"))
      }
    }
    .frame(height: 22)
  }
}

struct InboxRows: View {
  let chats: [WidgetChat]
  /// Rows the widget fits. A full list spreads to fill the height; a shorter one stacks at the top.
  let capacity: Int
  let avatarSize: CGFloat
  let showsContext: Bool

  var body: some View {
    let isFull = chats.count >= capacity
    VStack(alignment: .leading, spacing: isFull ? 0 : 10) {
      ForEach(Array(chats.prefix(capacity).enumerated()), id: \.element.id) { index, chat in
        if isFull, index > 0 { Spacer(minLength: 2) }
        WidgetLink(url: chat.deepLinkURL) {
          InboxRow(chat: chat, avatarSize: avatarSize, showsContext: showsContext)
        }
      }
      if !isFull { Spacer(minLength: 0) }
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
  }
}

struct InboxRow: View {
  let chat: WidgetChat
  let avatarSize: CGFloat
  let showsContext: Bool

  var body: some View {
    HStack(spacing: 10) {
      WidgetAvatar(chat: chat, size: avatarSize)
      VStack(alignment: .leading, spacing: 1) {
        HStack(alignment: .firstTextBaseline, spacing: 4) {
          if chat.isPinned {
            Image(systemName: "pin.fill")
              .font(.system(size: 8, weight: .semibold))
              .foregroundStyle(.tertiary)
          }
          Text(chat.title)
            .font(.subheadline.weight(chat.isUnread ? .semibold : .medium))
            .lineLimit(1)
          if showsContext, let context = chat.context {
            Text(context)
              .font(.caption2)
              .foregroundStyle(.tertiary)
              .lineLimit(1)
              .layoutPriority(-1)
          }
          Spacer(minLength: 4)
          if let date = chat.date {
            Text(WidgetDateFormat.string(for: date))
              .font(.caption2.monospacedDigit())
              .foregroundStyle(chat.isUnread ? AnyShapeStyle(Color.accentColor) : AnyShapeStyle(.secondary))
              .layoutPriority(1)
          }
        }
        HStack(spacing: 6) {
          ChatPreviewText(chat: chat)
            .font(.caption)
            .foregroundStyle(.secondary)
            .lineLimit(1)
          Spacer(minLength: 0)
          UnreadBadge(chat: chat, compact: true)
        }
      }
    }
    .contentShape(Rectangle())
  }
}

struct InboxEmptyView: View {
  let filter: WidgetInboxFilter

  var body: some View {
    VStack(spacing: 6) {
      Image(systemName: filter == .unread ? "checkmark.circle.fill" : filter.systemImage)
        .font(.title2)
        .foregroundStyle(filter == .unread ? AnyShapeStyle(Color.accentColor) : AnyShapeStyle(.tertiary))
        .widgetAccentable()
      Text(emptyText)
        .font(.footnote.weight(.medium))
        .foregroundStyle(.secondary)
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
  }

  private var emptyText: String {
    switch filter {
    case .unread: String(localized: "All caught up")
    case .pinned: String(localized: "No pinned chats")
    case .directMessages: String(localized: "No direct messages")
    case .recent, .space: String(localized: "No chats yet")
    }
  }
}

// MARK: - Small

/// Latest chat for the filter, with the unread total on top: the glanceable "anything new?".
struct SmallInboxView: View {
  let chats: [WidgetChat]
  let filter: WidgetInboxFilter
  let unreadCount: Int

  var body: some View {
    if let chat = chats.first {
      VStack(alignment: .leading, spacing: 0) {
        HStack(alignment: .top, spacing: 4) {
          WidgetAvatar(chat: chat, size: 40)
          Spacer(minLength: 0)
          VStack(alignment: .trailing, spacing: 0) {
            if unreadCount > 0 {
              Text(unreadCount > 99 ? "99+" : "\(unreadCount)")
                .font(.system(size: 26, weight: .semibold, design: .rounded).monospacedDigit())
                .foregroundStyle(Color.accentColor)
                .widgetAccentable()
                .minimumScaleFactor(0.6)
              Text(filter == .recent || filter == .unread ? String(localized: "unread") : filter.title)
                .font(.caption2.weight(.medium))
                .foregroundStyle(.secondary)
                .lineLimit(1)
            } else {
              Image(systemName: filter.systemImage)
                .font(.caption.weight(.semibold))
                .foregroundStyle(.tertiary)
            }
          }
        }
        Spacer(minLength: 6)
        Text(chat.title)
          .font(.subheadline.weight(chat.isUnread ? .semibold : .medium))
          .lineLimit(1)
        ChatPreviewText(chat: chat)
          .font(.caption)
          .foregroundStyle(.secondary)
          .lineLimit(2)
          .fixedSize(horizontal: false, vertical: true)
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
    } else {
      VStack(alignment: .leading, spacing: 4) {
        Text(filter.title)
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(Color.accentColor)
          .widgetAccentable()
        Spacer(minLength: 0)
        InboxEmptyView(filter: filter)
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }
  }
}

// MARK: - Lock screen

struct RectangularChatView: View {
  let chat: WidgetChat

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 4) {
        if chat.isUnread {
          Circle().frame(width: 6, height: 6).widgetAccentable()
        }
        Text(chat.title)
          .font(.headline)
          .lineLimit(1)
          .widgetAccentable()
      }
      ChatPreviewText(chat: chat)
        .font(.caption)
        .lineLimit(2)
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }
}

struct UnreadCircleView: View {
  let count: Int
  let systemImage: String

  var body: some View {
    ZStack {
      AccessoryBackground()
      VStack(spacing: 0) {
        Image(systemName: count > 0 ? systemImage : "checkmark")
          .font(.caption)
          .widgetAccentable()
        if count > 0 {
          Text(count > 99 ? "99+" : "\(count)")
            .font(.headline.monospacedDigit())
            .minimumScaleFactor(0.6)
        }
      }
    }
  }
}

struct AccessoryBackground: View {
  var body: some View {
    #if os(iOS)
    AccessoryWidgetBackground()
    #else
    Circle().fill(.fill.tertiary)
    #endif
  }
}

/// Signed out, or the app hasn't written anything yet.
struct WidgetMessageView: View {
  let text: String
  let systemImage: String
  let layout: WidgetLayout

  var body: some View {
    switch layout {
    case .inline:
      Label(text, systemImage: systemImage)
    case .circular:
      ZStack {
        AccessoryBackground()
        Image(systemName: systemImage)
      }
    case .rectangular:
      Label(text, systemImage: systemImage)
        .font(.caption)
    case .small, .medium, .large, .extraLarge:
      VStack(spacing: 8) {
        Image(systemName: systemImage)
          .font(.title2)
          .foregroundStyle(.secondary)
        Text(text)
          .font(.footnote)
          .foregroundStyle(.secondary)
          .multilineTextAlignment(.center)
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
  }
}

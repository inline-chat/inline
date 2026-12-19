import Foundation
import ImageIO
import InlineAvatarCore
import InlineSharedSnapshot
import SwiftUI
import WidgetKit

// MARK: - Avatars

/// Avatars the app exported to the app group, decoded at the size the widget draws them.
/// Widgets have a small memory budget, so images are never decoded at full size.
public enum WidgetAvatarImage {
  public static func load(_ url: URL?, pointSize: CGFloat, scale: CGFloat = 3) -> CGImage? {
    guard let url,
          let source = CGImageSourceCreateWithURL(url as CFURL, [kCGImageSourceShouldCache: false] as CFDictionary)
    else { return nil }

    let options: [CFString: Any] = [
      kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceShouldCacheImmediately: true,
      kCGImageSourceThumbnailMaxPixelSize: Int(pointSize * scale),
    ]
    return CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
  }
}

struct WidgetAvatar: View {
  enum Shape {
    case circle
    case roundedSquare
  }

  let id: Int64
  let initials: String
  let emoji: String?
  let avatarURL: URL?
  let shape: Shape
  let size: CGFloat

  @Environment(\.widgetRenderingMode) private var renderingMode

  init(chat: WidgetChat, size: CGFloat) {
    id = chat.peerUserID ?? chat.id
    initials = chat.initials
    emoji = chat.emoji
    avatarURL = chat.avatarURL
    shape = chat.kind == .user ? .circle : .roundedSquare
    self.size = size
  }

  init(person: WidgetPerson, size: CGFloat) {
    id = person.userID
    initials = person.initials
    emoji = nil
    avatarURL = person.avatarURL
    shape = .circle
    self.size = size
  }

  @ViewBuilder
  var body: some View {
    if let image = WidgetAvatarImage.load(avatarURL, pointSize: size) {
      let isCutout = AvatarPhotoShape(image) == .cutout
      Image(decorative: image, scale: 1)
        .resizable()
        .widgetAccentedRenderingModeIfAvailable()
        .aspectRatio(contentMode: isCutout ? .fit : .fill)
        .frame(width: size, height: size)
        .clipShape(isCutout ? AnyShape(Rectangle()) : clipShape)
    } else {
      placeholder
        .frame(width: size, height: size)
        .clipShape(clipShape)
    }
  }

  @ViewBuilder
  private var placeholder: some View {
    if let emoji, !emoji.isEmpty {
      ZStack {
        Rectangle().fill(renderingMode == .fullColor ? AnyShapeStyle(Color.primary.opacity(0.08)) : AnyShapeStyle(.fill.tertiary))
        Text(emoji).font(.system(size: size * 0.52))
      }
    } else {
      ZStack {
        Rectangle().fill(renderingMode == .fullColor ? AnyShapeStyle(WidgetPalette.tint(for: id).gradient) : AnyShapeStyle(.fill.secondary))
        Text(initials)
          .font(.system(size: size * (initials.count > 1 ? 0.38 : 0.44), weight: .semibold, design: .rounded))
          .foregroundStyle(.white)
          .minimumScaleFactor(0.5)
      }
    }
  }

  private var clipShape: AnyShape {
    switch shape {
    case .circle: AnyShape(Circle())
    case .roundedSquare: AnyShape(RoundedRectangle(cornerRadius: size * 0.3, style: .continuous))
    }
  }
}

extension Image {
  /// Photos stay recognizable, desaturated, in tinted and clear Home Screen styles.
  func widgetAccentedRenderingModeIfAvailable() -> some View {
    #if os(iOS)
    widgetAccentedRenderingMode(.desaturated)
    #else
    self
    #endif
  }
}

enum WidgetPalette {
  /// Same hue for the same person or chat everywhere a widget draws them.
  static func tint(for id: Int64) -> Color {
    let palette: [Color] = [
      Color(red: 0.32, green: 0.55, blue: 0.98),
      Color(red: 0.45, green: 0.40, blue: 0.93),
      Color(red: 0.69, green: 0.38, blue: 0.90),
      Color(red: 0.93, green: 0.36, blue: 0.55),
      Color(red: 0.96, green: 0.55, blue: 0.26),
      Color(red: 0.18, green: 0.68, blue: 0.67),
      Color(red: 0.25, green: 0.70, blue: 0.40),
      Color(red: 0.20, green: 0.66, blue: 0.86),
    ]
    return palette[Int(UInt64(bitPattern: id) % UInt64(palette.count))]
  }
}

// MARK: - Badges

struct UnreadBadge: View {
  let chat: WidgetChat
  var compact = false

  var body: some View {
    if chat.unreadCount > 0 {
      Text(chat.unreadCount > 99 ? "99+" : "\(chat.unreadCount)")
        .font((compact ? Font.caption2 : .caption).weight(.semibold).monospacedDigit())
        .foregroundStyle(.white)
        .padding(.horizontal, compact ? 5 : 6)
        .frame(minWidth: compact ? 16 : 20, minHeight: compact ? 16 : 20)
        .background(Capsule().fill(Color.accentColor))
        .widgetAccentable()
    } else if chat.isUnread {
      Circle()
        .fill(Color.accentColor)
        .frame(width: compact ? 8 : 10, height: compact ? 8 : 10)
        .widgetAccentable()
    }
  }
}

/// A small mark on an avatar for agents.
struct AgentMark: View {
  let size: CGFloat

  var body: some View {
    Image(systemName: "sparkles")
      .font(.system(size: size * 0.55, weight: .bold))
      .foregroundStyle(.white)
      .frame(width: size, height: size)
      .background(Circle().fill(Color.accentColor))
      .overlay(Circle().strokeBorder(.background, lineWidth: max(1.5, size * 0.12)))
      .widgetAccentable()
  }
}

// MARK: - Text

enum WidgetDateFormat {
  static func string(for date: Date, now: Date = Date()) -> String {
    let calendar = Calendar.current
    if calendar.isDate(date, inSameDayAs: now) {
      return date.formatted(date: .omitted, time: .shortened)
    }
    if calendar.isDateInYesterday(date) {
      return String(localized: "Yesterday")
    }
    if let days = calendar.dateComponents([.day], from: calendar.startOfDay(for: date), to: calendar.startOfDay(for: now)).day,
       days < 7
    {
      return date.formatted(.dateTime.weekday(.abbreviated))
    }
    return date.formatted(.dateTime.month(.abbreviated).day())
  }
}

/// "Sara: New mockups are up", with the sender set apart, or "Draft: …".
struct ChatPreviewText: View {
  let chat: WidgetChat
  var emptyText = " "

  var body: some View {
    text
      .privacySensitive()
  }

  private var text: Text {
    let body = chat.preview.isEmpty ? emptyText : chat.preview
    if chat.isDraft {
      return Text("\(Text("Draft: ").foregroundStyle(.red))\(body)")
    }
    if let sender = chat.senderName, !sender.isEmpty, chat.kind == .thread {
      return Text("\(Text("\(sender): ").foregroundStyle(.primary.opacity(0.75)))\(body)")
    }
    return Text(body)
  }
}

/// Space or parent thread under a thread title, when there is one.
public extension WidgetChat {
  var context: String? {
    if let parentTitle, !parentTitle.isEmpty { return parentTitle }
    if let spaceName, !spaceName.isEmpty { return spaceName }
    return nil
  }
}

/// A tappable region that keeps the label's own colors. Widgets otherwise tint link labels with
/// the accent color, which turned every row blue.
struct WidgetLink<Label: View>: View {
  let url: URL?
  @ViewBuilder let label: () -> Label

  var body: some View {
    if let url {
      Link(destination: url) { label() }
        .foregroundStyle(Color.primary)
    } else {
      label()
    }
  }
}

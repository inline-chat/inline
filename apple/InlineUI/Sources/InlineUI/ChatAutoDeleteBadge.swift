import InlineKit
import SwiftUI

public extension View {
  /// The chat's auto-delete period ("1d", "1w", "1m") on the bottom-trailing edge of its header
  /// avatar, cut out of the avatar like the online dot. Nothing when auto-delete is off.
  func chatAutoDeleteBadge(_ period: Int?, avatarSize: CGFloat) -> some View {
    modifier(ChatAutoDeleteBadgeModifier(period: period, avatarSize: avatarSize))
  }
}

private struct ChatAutoDeleteBadgeModifier: ViewModifier {
  let period: Int?
  let avatarSize: CGFloat

  private var height: CGFloat { max(13, (avatarSize * 0.46).rounded()) }
  private var gap: CGFloat { max(1.5, (avatarSize * 0.05).rounded()) }
  private var fontSize: CGFloat { (height * 0.56).rounded() }
  // Past the avatar's edge, so it reads as a badge on the circle rather than inside it.
  private var overhang: CGFloat { (height * 0.22).rounded() }

  func body(content: Content) -> some View {
    if let period, period > 0 {
      let text = ChatAutoDelete.shortLabel(period)
      content
        .mask {
          Rectangle()
            .overlay(alignment: .bottomTrailing) {
              badgeShape(text: text)
                .padding(gap)
                .offset(x: overhang + gap, y: overhang + gap)
                .blendMode(.destinationOut)
            }
            .compositingGroup()
        }
        .overlay(alignment: .bottomTrailing) {
          badgeShape(text: text)
            .overlay {
              Text(text)
                .font(.system(size: fontSize, weight: .bold, design: .rounded))
                .foregroundStyle(.white)
                .fixedSize()
            }
            .offset(x: overhang, y: overhang)
            .accessibilityHidden(true)
        }
        .accessibilityValue("Auto-delete after \(ChatAutoDelete.label(period))")
    } else {
      content
    }
  }

  private func badgeShape(text: String) -> some View {
    Capsule(style: .continuous)
      .fill(Color(white: 0.42))
      .frame(width: max(height, CGFloat(text.count) * fontSize * 0.62 + height * 0.42), height: height)
  }
}

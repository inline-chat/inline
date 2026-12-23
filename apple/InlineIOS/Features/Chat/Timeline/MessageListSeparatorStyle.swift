import UIKit

/// The unread line's look: a subtle full-width band behind the text, as the macOS list draws it.
enum MessageListSeparatorStyle {
  /// Space between the row's edges and the band, top and bottom.
  static let bandInset: CGFloat = 4

  static let bandColor = UIColor { traits in
    traits.userInterfaceStyle == .dark
      ? UIColor.white.withAlphaComponent(0.08)
      : UIColor.black.withAlphaComponent(0.05)
  }

  static let textColor = UIColor { traits in
    traits.userInterfaceStyle == .dark
      ? UIColor.white.withAlphaComponent(0.72)
      : UIColor.black.withAlphaComponent(0.6)
  }
}

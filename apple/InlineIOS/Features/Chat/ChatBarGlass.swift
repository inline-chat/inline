import UIKit

/// The glass capsule of the bars that take the composer's place: search and picking messages.
@MainActor
enum ChatBarGlass {
  static func makePill(height: CGFloat, isInteractive: Bool = true) -> UIVisualEffectView {
    let pill: UIVisualEffectView
    if #available(iOS 26.0, *) {
      let effect = UIGlassEffect(style: .regular)
      effect.isInteractive = isInteractive
      pill = UIVisualEffectView(effect: effect)
      pill.cornerConfiguration = .capsule()
    } else {
      pill = UIVisualEffectView(effect: UIBlurEffect(style: .systemThinMaterial))
      pill.layer.cornerRadius = height / 2
      pill.layer.cornerCurve = .continuous
      pill.clipsToBounds = true
    }
    pill.translatesAutoresizingMaskIntoConstraints = false
    return pill
  }
}

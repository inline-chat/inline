import ContextMenuAccessoryStructs
import UIKit

enum ContextMenuAccessoryLocation: UInt {
  case above = 0
  case below = 1
  case leading = 2
  case trailing = 3
}

enum ContextMenuAccessoryTrackingAxis: UInt {
  case none = 0
  case horizontal = 1
  case vertical = 2
}

enum ContextMenuAccessoryAttachment: UInt64 {
  case leading = 0
  case center = 1
  case trailing = 2
}

enum ContextMenuAccessoryAlignment: UInt64 {
  case center = 1
  case leading = 2
  case trailing = 8
}

struct ContextMenuAccessoryConfiguration {
  let location: ContextMenuAccessoryLocation
  let trackingAxis: ContextMenuAccessoryTrackingAxis
  let anchor: ContextMenuAccessoryAnchor

  init(
    location: ContextMenuAccessoryLocation,
    trackingAxis: ContextMenuAccessoryTrackingAxis,
    attachment: ContextMenuAccessoryAttachment = .center,
    alignment: ContextMenuAccessoryAlignment = .center,
    attachmentOffset: Double = 0,
    alignmentOffset: Double = 0,
    gravity: Int64 = 0
  ) {
    self.location = location
    self.trackingAxis = trackingAxis
    self.anchor = ContextMenuAccessoryAnchor(
      attachment: attachment.rawValue,
      alignment: alignment.rawValue,
      attachmentOffset: attachmentOffset,
      alignmentOffset: alignmentOffset,
      gravity: gravity
    )
  }
}

enum ContextMenuAccessoryLayout {
  static let reactionPickerMaxWidth: CGFloat = 360
  static let reactionPickerHorizontalMargin: CGFloat = 56
  // Keep the iOS touch target independent of the smaller emoji artwork.
  static let reactionButtonSize: CGFloat = 44
  static let reactionEmojiPointSize: CGFloat = 26
  static let reactionPickerContentInset: CGFloat = 4
  static let reactionPickerHeight: CGFloat = reactionButtonSize + 2 * reactionPickerContentInset
  static let accessoryHostHeight: CGFloat = reactionPickerHeight + 12

  static func reactionPickerWidth(for containerWidth: CGFloat) -> CGFloat {
    // With no container to measure, the picker takes its own preferred width.
    guard containerWidth > 0 else { return reactionPickerMaxWidth }
    let availableWidth = containerWidth - reactionPickerHorizontalMargin
    return min(max(availableWidth, 0), reactionPickerMaxWidth)
  }
}

/// Fades reactions out at an edge with more content past it, so the one next to the plus
/// dissolves instead of reading as clipped behind it.
final class ReactionPickerScrollView: UIScrollView {
  private static let fadeWidth: CGFloat = 24
  private let fadeMask = CAGradientLayer()

  override init(frame: CGRect) {
    super.init(frame: frame)
    fadeMask.startPoint = CGPoint(x: 0, y: 0.5)
    fadeMask.endPoint = CGPoint(x: 1, y: 0.5)
    layer.mask = fadeMask
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  // Runs on every scroll; the mask tracks bounds so it stays put while content moves.
  override func layoutSubviews() {
    super.layoutSubviews()
    let width = max(bounds.width, 1)
    let fade = min(Self.fadeWidth / width, 0.5)
    let minOffset = -adjustedContentInset.left
    let maxOffset = contentSize.width + adjustedContentInset.right - bounds.width
    let opaque = UIColor.black.cgColor
    let clear = UIColor.clear.cgColor

    CATransaction.begin()
    CATransaction.setDisableActions(true)
    fadeMask.frame = bounds
    fadeMask.colors = [
      contentOffset.x > minOffset + 1 ? clear : opaque,
      opaque,
      opaque,
      contentOffset.x < maxOffset - 1 ? clear : opaque,
    ]
    fadeMask.locations = [0, fade, 1 - fade, 1].map { NSNumber(value: Double($0)) }
    CATransaction.commit()
  }
}

protocol AnyContextMenuIdentifierUIView: UIView, AnyObject {
  var accessoryView: UIView { get }
  var configuration: ContextMenuAccessoryConfiguration { get }
  var interaction: UIContextMenuInteraction? { get set }
}

class ContextMenuIdentifierUIView: UIView, AnyContextMenuIdentifierUIView, NSCopying {
  let accessoryView: UIView
  let configuration: ContextMenuAccessoryConfiguration
  weak var interaction: UIContextMenuInteraction?

  init(accessoryView: UIView, configuration: ContextMenuAccessoryConfiguration) {
    self.accessoryView = accessoryView
    self.configuration = configuration
    super.init(frame: .zero)

    isHidden = true
    isUserInteractionEnabled = false
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  func copy(with zone: NSZone? = nil) -> Any {
    return self
  }
}

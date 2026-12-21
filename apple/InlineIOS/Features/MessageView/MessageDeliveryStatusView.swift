import InlineKit
import InlineUI
import UIKit

/// A fixed status slot shared by both message renderers. Only failures use a symbol image.
final class MessageDeliveryStatusView: UIImageView {
  private var status: MessageSendingStatus?
  private(set) var glyph: SendStatusGlyph?

  /// The bubble snapshot carries the text and timestamp. Reveal the current mark on the real row,
  /// including a check that arrived before the flight even started.
  var isInFlight = false {
    didSet {
      guard isInFlight != oldValue else { return }
      if isInFlight {
        glyph?.reset()
        isHidden = true
      } else {
        display(animated: true, delay: 0)
      }
    }
  }

  func configure(_ next: MessageSendingStatus?, sameMessage: Bool, animated: Bool = true) {
    guard !sameMessage || status != next else { return }
    let confirms = sameMessage && status == .sending && next == .sent
    status = next
    guard !isInFlight else { return }
    display(animated: animated && confirms, delay: SendStatusGlyph.grace)
  }

  func prepareForReuse() {
    status = nil
    glyph?.reset()
    image = nil
    isHidden = true
    isInFlight = false
  }

  func withoutStatus<T>(_ snapshot: () -> T) -> T {
    let hidden = isHidden
    isHidden = true
    defer { isHidden = hidden }
    return snapshot()
  }

  private func display(animated: Bool, delay: CFTimeInterval) {
    isHidden = status == nil
    image = nil
    switch status {
    case .sending, .sent:
      let glyph = glyph ?? makeGlyph()
      if status == .sending {
        glyph.showSending(reduceMotion: UIAccessibility.isReduceMotionEnabled, delay: delay)
      } else {
        glyph.showSent(animated: animated && !UIAccessibility.isReduceMotionEnabled)
      }
    case .failed:
      glyph?.reset()
      updateFailureSize()
      image = UIImage(systemName: "exclamationmark")
    case nil:
      glyph?.reset()
    }
  }

  private func makeGlyph() -> SendStatusGlyph {
    let glyph = SendStatusGlyph()
    glyph.setColor(tintColor.resolvedColor(with: traitCollection).cgColor)
    layer.addSublayer(glyph.layer)
    self.glyph = glyph
    setNeedsLayout()
    return glyph
  }

  func updateFailureSize() {
    guard status == .failed else { return }
    preferredSymbolConfiguration = UIImage.SymbolConfiguration(
      font: ChatTypography.font(11, weight: .medium, style: .caption2, compatibleWith: traitCollection)
    )
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    glyph?.layout(in: bounds, scale: traitCollection.displayScale)
  }

  override func tintColorDidChange() {
    super.tintColorDidChange()
    glyph?.setColor(tintColor.resolvedColor(with: traitCollection).cgColor)
  }
}

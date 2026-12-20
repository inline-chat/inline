import InlineKit
import UIKit

/// How far an audio file was played, as a thin line. It can be dragged while that file is the
/// current audio.
final class DocumentAudioProgressLine: UIControl {
  /// The touch area; the line is drawn along its bottom edge.
  static let height: CGFloat = 18
  private static let lineHeight: CGFloat = 2
  private static let scrubbingLineHeight: CGFloat = 4

  private let trackLayer = CALayer()
  private let fillLayer = CALayer()
  /// How far a touch moves along the line before it scrubs, so a tap on the text never loses the place.
  private static let scrubDistance: CGFloat = 4

  private(set) var fraction: Double = 0
  private(set) var isScrubbing = false
  /// Nil once the touch no longer counts, though UIKit may still track it.
  private var touchStart: CGFloat?

  /// Called while dragging, with where a release would go.
  var onScrub: ((Double) -> Void)?
  var onSeek: ((Double) -> Void)?
  /// The drag was taken over, by scrolling for example: show the playback position again.
  var onCancel: (() -> Void)?
  var onSkip: ((TimeInterval) -> Void)?

  var isScrubbable = false {
    didSet {
      guard isScrubbable != oldValue else { return }
      isUserInteractionEnabled = isScrubbable
      isAccessibilityElement = isScrubbable
    }
  }

  init() {
    super.init(frame: .zero)
    isUserInteractionEnabled = false
    accessibilityTraits = .adjustable
    accessibilityLabel = String(localized: "Playback position")
    for layer in [trackLayer, fillLayer] {
      layer.cornerCurve = .continuous
      self.layer.addSublayer(layer)
    }
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  func setColor(_ color: UIColor) {
    withoutAnimation {
      trackLayer.backgroundColor = color.withAlphaComponent(0.25).cgColor
      fillLayer.backgroundColor = color.cgColor
    }
  }

  /// Ignored during a drag, which owns the line.
  func setFraction(_ fraction: Double) {
    guard !isScrubbing else { return }
    show(fraction)
  }

  private func show(_ fraction: Double) {
    let fraction = min(max(fraction, 0), 1)
    guard self.fraction != fraction else { return }
    self.fraction = fraction
    layoutLine()
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    layoutLine()
  }

  private func layoutLine() {
    let height = isScrubbing ? Self.scrubbingLineHeight : Self.lineHeight
    let track = CGRect(x: 0, y: bounds.height - height, width: bounds.width, height: height)
    withoutAnimation {
      trackLayer.frame = track
      fillLayer.frame = CGRect(x: 0, y: track.minY, width: track.width * fraction, height: height)
      trackLayer.cornerRadius = height / 2
      fillLayer.cornerRadius = height / 2
    }
  }

  private func withoutAnimation(_ changes: () -> Void) {
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    changes()
    CATransaction.commit()
  }

  // MARK: - Scrubbing

  override func beginTracking(_ touch: UITouch, with event: UIEvent?) -> Bool {
    touchStart = touch.location(in: self).x
    return true
  }

  override func continueTracking(_ touch: UITouch, with event: UIEvent?) -> Bool {
    guard let touchStart else { return false }
    let x = touch.location(in: self).x
    if !isScrubbing {
      guard abs(x - touchStart) >= Self.scrubDistance else { return true }
      isScrubbing = true
      setNeedsLayout()
    }
    if bounds.width > 0 {
      show(x / bounds.width)
      onScrub?(fraction)
    }
    return true
  }

  override func endTracking(_ touch: UITouch?, with event: UIEvent?) {
    super.endTracking(touch, with: event)
    let wasScrubbing = isScrubbing
    finishScrubbing()
    if wasScrubbing { onSeek?(fraction) }
  }

  override func cancelTracking(with event: UIEvent?) {
    super.cancelTracking(with: event)
    cancelScrubbing()
  }

  /// Also called when the row shows another file, whose position a drag must not change.
  func cancelScrubbing() {
    let wasScrubbing = isScrubbing
    finishScrubbing()
    if wasScrubbing { onCancel?() }
  }

  private func finishScrubbing() {
    touchStart = nil
    isScrubbing = false
    setNeedsLayout()
  }

  /// Dragging along the line must not swipe the message to reply or go back; scrolling still works.
  /// A quick drag asks before the list has passed its touch on, so this cannot wait for tracking.
  override func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
    if let pan = gestureRecognizer as? UIPanGestureRecognizer {
      let velocity = pan.velocity(in: self)
      return abs(velocity.y) > abs(velocity.x)
    }
    return super.gestureRecognizerShouldBegin(gestureRecognizer)
  }

  override func accessibilityIncrement() { onSkip?(15) }
  override func accessibilityDecrement() { onSkip?(-15) }
}

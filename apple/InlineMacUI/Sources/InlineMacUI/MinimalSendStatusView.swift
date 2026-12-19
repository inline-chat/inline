import AppKit
import QuartzCore

/// The send status at the trailing edge of a minimal message row: a ticking clock while the message
/// sends, then a check that draws in and fades. Nothing stays once the message is sent.
public final class MinimalSendStatusView: NSView {
  public enum State: Equatable {
    case hidden
    case sending
    /// Sent just now: the clock gives way to a check, which holds and fades, then the view hides.
    case confirming
  }

  /// Odd, so one-point strokes through the center land on whole pixels.
  public static let side: CGFloat = 11

  public private(set) var state: State = .hidden

  /// Hidden without changing state, e.g. while the hover capsule covers this corner.
  public var isSuppressed = false {
    didSet {
      guard isSuppressed != oldValue else { return }
      updateVisibility()
    }
  }

  let clock = SendingClockLayer()
  let check = CAShapeLayer()
  /// Carries the check's fade and the color's alpha, apart from the stroke's own opacity while it draws.
  let checkHolder = CALayer()
  /// Bumped on every state change, so a finished fade from an earlier confirmation hides nothing.
  private var generation = 0

  override public init(frame frameRect: NSRect) {
    super.init(frame: frameRect)
    wantsLayer = true
    layer?.masksToBounds = false
    check.fillColor = nil
    check.lineWidth = 1.25
    check.lineCap = .round
    check.lineJoin = .round
    checkHolder.addSublayer(check)
    checkHolder.isHidden = true
    layer?.addSublayer(clock)
    layer?.addSublayer(checkHolder)
    isHidden = true
    applyColor()
  }

  @available(*, unavailable)
  required init?(coder _: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  /// `animated` is false for a row that shows a message already in this state.
  public func setState(_ next: State, animated: Bool = true) {
    guard next != state else { return }
    state = next
    generation += 1
    let animated = animated && !Self.reduceMotion
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    checkHolder.removeAnimation(forKey: "fade")
    SendStatusMotion.cancelCheck(check)
    checkHolder.isHidden = next != .confirming
    switch next {
    case .hidden:
      clock.hide(animated: false)
    case .sending:
      clock.show(animated: animated, ticking: !Self.reduceMotion)
    case .confirming:
      clock.hide(animated: animated)
      if animated { SendStatusMotion.drawCheck(check) }
      fadeCheck()
    }
    CATransaction.commit()
    updateVisibility()
  }

  private func fadeCheck() {
    let generation = generation
    let solid = SendStatusMotion.checkDelay + SendStatusMotion.checkDraw + SendStatusMotion.checkHold
    CATransaction.begin()
    CATransaction.setCompletionBlock { [weak self] in
      guard let self, self.generation == generation else { return }
      setState(.hidden)
    }
    let fade = CABasicAnimation(keyPath: "opacity")
    fade.toValue = 0
    fade.beginTime = checkHolder.convertTime(CACurrentMediaTime(), from: nil) + solid
    fade.duration = SendStatusMotion.checkOut
    fade.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
    // Held at zero until the completion hides the view: no flash of a full check in between.
    fade.fillMode = .forwards
    fade.isRemovedOnCompletion = false
    checkHolder.add(fade, forKey: "fade")
    CATransaction.commit()
  }

  private func updateVisibility() {
    isHidden = state == .hidden || isSuppressed
  }

  override public func layout() {
    super.layout()
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    clock.bounds = bounds
    clock.position = CGPoint(x: bounds.midX, y: bounds.midY)
    checkHolder.frame = bounds
    check.frame = checkHolder.bounds
    let side = Self.side
    let path = CGMutablePath()
    path.move(to: CGPoint(x: side * 0.17, y: side * 0.46))
    path.addLine(to: CGPoint(x: side * 0.4, y: side * 0.2))
    path.addLine(to: CGPoint(x: side * 0.83, y: side * 0.8))
    check.path = path
    CATransaction.commit()
  }

  override public func viewDidMoveToWindow() {
    super.viewDidMoveToWindow()
    updateScale()
  }

  override public func viewDidChangeBackingProperties() {
    super.viewDidChangeBackingProperties()
    updateScale()
  }

  private func updateScale() {
    guard let scale = window?.backingScaleFactor else { return }
    clock.contentsScale = scale
    check.contentsScale = scale
  }

  override public func viewDidChangeEffectiveAppearance() {
    super.viewDidChangeEffectiveAppearance()
    applyColor()
  }

  private func applyColor() {
    var color = NSColor.secondaryLabelColor.cgColor
    effectiveAppearance.performAsCurrentDrawingAppearance {
      color = NSColor.secondaryLabelColor.cgColor
    }
    clock.color = color
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    check.strokeColor = color.copy(alpha: 1)
    checkHolder.opacity = Float(color.alpha)
    CATransaction.commit()
  }

  private static var reduceMotion: Bool {
    NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
  }
}

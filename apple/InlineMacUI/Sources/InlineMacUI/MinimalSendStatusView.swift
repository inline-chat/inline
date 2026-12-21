import AppKit
import InlineUI
import QuartzCore

/// The send status at the trailing edge of a minimal message row: a sweeping clock while the message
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

  let glyph = SendStatusGlyph()
  /// Bumped on every state change, so a finished fade from an earlier confirmation hides nothing.
  private var generation = 0

  override public init(frame frameRect: NSRect) {
    super.init(frame: frameRect)
    wantsLayer = true
    layer?.masksToBounds = false
    layer?.addSublayer(glyph.layer)
    isHidden = true
    applyColor()
  }

  @available(*, unavailable)
  required init?(coder _: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  /// Only shows status: clicks go to the row and the content beneath.
  override public func hitTest(_: NSPoint) -> NSView? {
    nil
  }

  /// `animated` is false for a row that shows a message already in this state.
  public func setState(_ next: State, animated: Bool = true) {
    guard next != state else { return }
    state = next
    generation += 1
    switch next {
    case .hidden:
      glyph.reset()
    case .sending:
      glyph.showSending(reduceMotion: Self.reduceMotion, delay: animated ? SendStatusGlyph.grace : 0)
    case .confirming:
      glyph.showSent(animated: animated && !Self.reduceMotion)
      fadeCheck()
    }
    updateVisibility()
  }

  private func fadeCheck() {
    let generation = generation
    CATransaction.begin()
    CATransaction.setCompletionBlock { [weak self] in
      guard let self, self.generation == generation else { return }
      setState(.hidden)
    }
    let fade = CABasicAnimation(keyPath: "opacity")
    fade.toValue = 0
    fade.beginTime = glyph.layer.convertTime(CACurrentMediaTime(), from: nil) + 0.83
    fade.duration = 0.295
    fade.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
    // Held at zero until the completion hides the view: no flash of a full check in between.
    fade.fillMode = .forwards
    fade.isRemovedOnCompletion = false
    glyph.layer.add(fade, forKey: "fade")
    CATransaction.commit()
  }

  private func updateVisibility() {
    isHidden = state == .hidden || isSuppressed
  }

  override public func layout() {
    super.layout()
    updateScale()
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
    glyph.layout(in: bounds, scale: window?.backingScaleFactor ?? 2, isFlipped: isFlipped)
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
    glyph.setColor(color)
  }

  private static var reduceMotion: Bool {
    NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
  }
}

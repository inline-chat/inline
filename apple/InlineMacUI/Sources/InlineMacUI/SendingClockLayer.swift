import QuartzCore

/// The timing of a send's status: the clock arrives, gives way, and the check is drawn in its place.
public enum SendStatusMotion {
  static let clockIn: CFTimeInterval = 0.2
  static let clockOut: CFTimeInterval = 0.14
  /// The check starts as the last of the clock leaves: the spot is never empty, and the two never read at once.
  static let checkDelay: CFTimeInterval = 0.1
  static let checkDraw: CFTimeInterval = 0.3
  static let checkHold: CFTimeInterval = 0.9
  static let checkOut: CFTimeInterval = 0.3

  static var easeOut: CAMediaTimingFunction { CAMediaTimingFunction(controlPoints: 0.2, 0.8, 0.3, 1) }

  /// Draws `stroke` from its start, after the clock has begun to leave. The stroke stays invisible until then: a
  /// round cap shows as a dot even at zero length.
  public static func drawCheck(_ stroke: CAShapeLayer) {
    let begin = stroke.convertTime(CACurrentMediaTime(), from: nil) + checkDelay
    let draw = CABasicAnimation(keyPath: "strokeEnd")
    draw.fromValue = 0
    draw.duration = checkDraw
    draw.timingFunction = easeOut
    let appear = CABasicAnimation(keyPath: "opacity")
    appear.fromValue = 0
    appear.duration = 0.06
    for (animation, key) in [(draw, "draw"), (appear, "appear")] {
      animation.beginTime = begin
      animation.fillMode = .backwards
      stroke.add(animation, forKey: key)
    }
  }

  /// Uncovers a check image from its leading tip to its trailing one, after the clock has begun to leave. A check
  /// runs left to right, so this reads as drawing it, and it ends on the image's own pixels.
  public static func revealCheck(_ image: CALayer) {
    let cover = CALayer()
    cover.backgroundColor = CGColor(gray: 0, alpha: 1)
    cover.anchorPoint = CGPoint(x: 0, y: 0.5)
    cover.bounds = image.bounds
    cover.position = CGPoint(x: 0, y: image.bounds.midY)
    image.mask = cover
    let wipe = CABasicAnimation(keyPath: "bounds.size.width")
    wipe.fromValue = 0
    wipe.duration = checkDraw
    wipe.timingFunction = easeOut
    wipe.beginTime = image.convertTime(CACurrentMediaTime(), from: nil) + checkDelay
    wipe.fillMode = .backwards
    CATransaction.begin()
    CATransaction.setCompletionBlock { [weak image, weak cover] in
      guard let image, let cover, image.mask === cover else { return }
      image.mask = nil
    }
    cover.add(wipe, forKey: "reveal")
    CATransaction.commit()
  }

  public static func cancelCheck(_ stroke: CAShapeLayer) {
    stroke.removeAnimation(forKey: "draw")
    stroke.removeAnimation(forKey: "appear")
  }
}

/// A clock face whose hands sweep while a message sends. It fades and grows in, and shrinks away when the send ends.
/// Core Animation turns the hands, so nothing redraws. Each clock starts with its hands apart, so even a send that
/// ends in a tenth of a second reads as a clock.
///
/// Its coordinates are y-up: host it in a view that is not flipped.
public final class SendingClockLayer: CALayer {
  private static let tickKey = "tick"
  private static let presenceKey = "presence"
  private static let minuteTurn: CFTimeInterval = 1.5
  private static let hourTurn: CFTimeInterval = 18
  /// Clockwise from twelve: the hour hand at twelve, the minute hand a little past one. They part from there.
  private static let minuteStart: CGFloat = .pi / 4

  let face: CAShapeLayer
  let hourHand: CAShapeLayer
  let minuteHand: CAShapeLayer

  /// The strokes are drawn opaque and the color's alpha applies to the whole clock, so they don't darken where
  /// they meet.
  public var color: CGColor? {
    didSet {
      withoutActions {
        for shape in shapes {
          shape.strokeColor = color?.copy(alpha: 1)
        }
        if isShown { opacity = shownOpacity }
      }
    }
  }

  public var lineWidth: CGFloat = 1 {
    didSet { setNeedsLayout() }
  }

  public private(set) var isShown = false
  /// Bumped on every show and hide, so an exit that was interrupted cleans up nothing.
  private var generation = 0

  override public var contentsScale: CGFloat {
    didSet {
      for shape in shapes {
        shape.contentsScale = contentsScale
      }
    }
  }

  private var shapes: [CAShapeLayer] {
    [face, hourHand, minuteHand]
  }

  private var shownOpacity: Float {
    Float(color?.alpha ?? 1)
  }

  override public init() {
    face = CAShapeLayer()
    hourHand = CAShapeLayer()
    minuteHand = CAShapeLayer()
    super.init()
    allowsGroupOpacity = true
    opacity = 0
    isHidden = true
    for shape in shapes {
      shape.fillColor = nil
      shape.lineCap = .round
      addSublayer(shape)
    }
  }

  /// Presentation copies share the original's shape layers; they are never added to a tree.
  override public init(layer: Any) {
    let other = layer as? SendingClockLayer
    face = other?.face ?? CAShapeLayer()
    hourHand = other?.hourHand ?? CAShapeLayer()
    minuteHand = other?.minuteHand ?? CAShapeLayer()
    color = other?.color
    lineWidth = other?.lineWidth ?? 1
    isShown = other?.isShown ?? false
    super.init(layer: layer)
  }

  @available(*, unavailable)
  required init?(coder _: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  /// Nothing here moves on its own: every change is either immediate or one of the animations below.
  override public func action(forKey _: String) -> (any CAAction)? {
    nil
  }

  override public func layoutSublayers() {
    super.layoutSublayers()
    let bounds = bounds
    guard bounds.width > 0, bounds.height > 0 else { return }
    let center = CGPoint(x: bounds.midX, y: bounds.midY)
    let radius = (min(bounds.width, bounds.height) - lineWidth) / 2

    withoutActions {
      for shape in shapes {
        shape.bounds = bounds
        shape.position = center
        shape.lineWidth = lineWidth
      }
      face.path = CGPath(
        ellipseIn: CGRect(x: center.x - radius, y: center.y - radius, width: 2 * radius, height: 2 * radius),
        transform: nil
      )
      // Both point at twelve; the sweep turns them from there.
      hourHand.path = Self.hand(from: center, length: radius * 0.46)
      minuteHand.path = Self.hand(from: center, length: radius * 0.7)
    }
  }

  // MARK: - Showing

  public func show(animated: Bool, ticking: Bool) {
    generation += 1
    let from = isHidden ? nil : presentation()
    isShown = true
    withoutActions {
      isHidden = false
      opacity = shownOpacity
      // Where a clock that doesn't tick rests: three o'clock.
      hourHand.setAffineTransform(CGAffineTransform(rotationAngle: -.pi / 2))
    }
    removeAnimation(forKey: Self.presenceKey)
    if ticking { startTicking() } else { stopTicking() }
    guard animated else { return }
    add(
      Self.presence(
        fromOpacity: from?.opacity ?? 0, toOpacity: shownOpacity,
        fromScale: from.map(Self.scale) ?? 0.5, toScale: 1,
        duration: SendStatusMotion.clockIn, timing: SendStatusMotion.easeOut
      ),
      forKey: Self.presenceKey
    )
  }

  public func hide(animated: Bool) {
    guard isShown else {
      if !animated { finishHiding() }
      return
    }
    generation += 1
    isShown = false
    let from = presentation()
    guard animated else { return finishHiding() }
    let generation = generation
    withoutActions { opacity = 0 }
    CATransaction.begin()
    CATransaction.setCompletionBlock { [weak self] in
      guard let self, self.generation == generation else { return }
      finishHiding()
    }
    add(
      Self.presence(
        fromOpacity: from?.opacity ?? shownOpacity, toOpacity: 0,
        fromScale: from.map(Self.scale) ?? 1, toScale: 0.5,
        duration: SendStatusMotion.clockOut, timing: CAMediaTimingFunction(name: .easeIn)
      ),
      forKey: Self.presenceKey
    )
    CATransaction.commit()
  }

  private func finishHiding() {
    generation += 1
    isShown = false
    removeAnimation(forKey: Self.presenceKey)
    stopTicking()
    withoutActions {
      opacity = 0
      isHidden = true
    }
  }

  private static func presence(
    fromOpacity: Float, toOpacity: Float, fromScale: CGFloat, toScale: CGFloat,
    duration: CFTimeInterval, timing: CAMediaTimingFunction
  ) -> CAAnimation {
    let fade = CABasicAnimation(keyPath: "opacity")
    fade.fromValue = fromOpacity
    fade.toValue = toOpacity
    let scale = CABasicAnimation(keyPath: "transform.scale")
    scale.fromValue = fromScale
    scale.toValue = toScale
    let group = CAAnimationGroup()
    group.animations = [fade, scale]
    group.duration = duration
    group.timingFunction = timing
    return group
  }

  private static func scale(of layer: CALayer) -> CGFloat {
    layer.transform.m11
  }

  // MARK: - Ticking

  private func startTicking() {
    guard minuteHand.animation(forKey: Self.tickKey) == nil else { return }
    minuteHand.add(Self.sweep(turn: Self.minuteTurn, from: Self.minuteStart), forKey: Self.tickKey)
    hourHand.add(Self.sweep(turn: Self.hourTurn, from: 0), forKey: Self.tickKey)
  }

  private func stopTicking() {
    minuteHand.removeAnimation(forKey: Self.tickKey)
    hourHand.removeAnimation(forKey: Self.tickKey)
  }

  /// Clockwise on screen, which is negative with y up.
  private static func sweep(turn: CFTimeInterval, from start: CGFloat) -> CABasicAnimation {
    let animation = CABasicAnimation(keyPath: "transform.rotation.z")
    animation.fromValue = -start
    animation.toValue = -start - 2 * .pi
    animation.duration = turn
    animation.repeatCount = .infinity
    animation.isRemovedOnCompletion = false
    return animation
  }

  private static func hand(from center: CGPoint, length: CGFloat) -> CGPath {
    let path = CGMutablePath()
    path.move(to: center)
    path.addLine(to: CGPoint(x: center.x, y: center.y + length))
    return path
  }

  private func withoutActions(_ changes: () -> Void) {
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    changes()
    CATransaction.commit()
  }
}

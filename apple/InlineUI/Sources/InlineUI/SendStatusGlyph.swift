import QuartzCore

/// The clock and check share an 11 pt drawing space. Only a pending send needs the clock layers.
/// Core Animation runs both the sweep and the handoff without a display link or per-frame layout.
@MainActor
public final class SendStatusGlyph {
  public static let grace: CFTimeInterval = 0.16
  private static let entrance: CFTimeInterval = 0.11
  private static let size: CGFloat = 11
  private static let box = CGRect(x: 0, y: 0, width: size, height: size)
  private static let center = CGPoint(x: size / 2, y: size / 2)
  private static let smooth = CAMediaTimingFunction(controlPoints: 1 / 3, 0, 2 / 3, 1)
  private static let check = checkPath()
  private static let extendedCheck = checkPath(extensionFactor: 0.035)

  public let layer = CAShapeLayer()
  private(set) var clock: Clock?

  public init() {
    layer.bounds = Self.box
    layer.fillColor = nil
    layer.lineCap = .round
    layer.lineJoin = .round
    layer.lineWidth = 1.34
    layer.allowsGroupOpacity = true
    layer.isHidden = true
  }

  /// The paths use UIKit coordinates. In AppKit use the view's isFlipped value, since the backing
  /// layer can retain its previous parent's orientation until the next Core Animation commit.
  public func layout(in frame: CGRect, scale: CGFloat, isFlipped: Bool = true) {
    let factor = min(frame.width, frame.height) / Self.size
    guard factor > 0 else { return }
    let pixels = max(1, scale)
    let center = CGPoint(x: (frame.midX * pixels).rounded() / pixels, y: (frame.midY * pixels).rounded() / pixels)
    let transform = CGAffineTransform(scaleX: factor, y: isFlipped ? factor : -factor)
    let resolution = pixels * max(factor, 1)
    guard layer.position != center || layer.affineTransform() != transform || layer.contentsScale != resolution else { return }
    withoutActions {
      layer.position = center
      layer.setAffineTransform(transform)
      layer.contentsScale = resolution
      clock?.shapes.forEach { $0.contentsScale = resolution }
    }
  }

  /// Tint once, at group opacity. The two opaque hands cannot darken their shared joint.
  public func setColor(_ color: CGColor) {
    withoutActions {
      let ink = color.copy(alpha: 1)
      layer.strokeColor = ink
      layer.opacity = Float(color.alpha)
      clock?.shapes.forEach { $0.strokeColor = ink }
    }
  }

  public func reset() {
    withoutActions {
      layer.removeAllAnimations()
      clock?.layer.removeFromSuperlayer()
      clock = nil
      layer.path = nil
      layer.isHidden = true
    }
  }

  public func showSending(reduceMotion: Bool, delay: CFTimeInterval = grace) {
    reset()
    let start = layer.convertTime(CACurrentMediaTime(), from: nil) + delay
    let clock = Clock(start: start)
    self.clock = clock
    withoutActions {
      layer.isHidden = false
      layer.addSublayer(clock.layer)
      for shape in clock.shapes {
        shape.contentsScale = layer.contentsScale
        shape.strokeColor = layer.strokeColor
      }
      if reduceMotion {
        clock.hour.setAffineTransform(CGAffineTransform(rotationAngle: .pi / 2))
      } else {
        clock.startSweep()
      }
    }
  }

  /// A fast response or a confirmation held for a flying bubble starts directly with the pen.
  public func showSent(animated: Bool) {
    let now = layer.convertTime(CACurrentMediaTime(), from: nil)
    let age = clock.map { now - $0.start } ?? 0
    withoutActions {
      layer.removeAllAnimations()
      layer.isHidden = false
      layer.path = Self.check
      let unwind = animated && age >= 0.03
      if let clock, animated, age > 0 {
        CATransaction.begin()
        CATransaction.setCompletionBlock { [weak self, weak clock] in
          guard let self, let clock, self.clock === clock else { return }
          clock.layer.removeFromSuperlayer()
          self.clock = nil
        }
        if unwind {
          clock.unwind(at: now)
        } else {
          // A barely visible entrance should dissolve into the fast check without flashing a full dial.
          let progress = age / Self.entrance
          let opacity = progress * progress * (3 - 2 * progress)
          clock.layer.opacity = 0
          clock.layer.add(Self.animation("opacity", from: opacity, to: 0, start: now, duration: 0.042), forKey: "appear")
        }
        CATransaction.commit()
      } else {
        clock?.layer.removeFromSuperlayer()
        clock = nil
      }
      guard animated else { return }
      let start = now + (unwind ? 0.074 : 0)
      let draw = Self.animation("strokeEnd", from: 0, to: 1, start: start, duration: unwind ? 0.176 : 0.187)
      layer.add(draw, forKey: "draw")
      // A round cap can paint a dot even at zero length. Let it appear as the rim reaches it.
      if let ink = layer.strokeColor {
        layer.add(Self.animation("strokeColor", from: ink.copy(alpha: 0) ?? ink, to: ink,
                                 start: start, duration: 0.04), forKey: "pen")
      }
      let settle = Self.animation("path", from: Self.check, to: Self.extendedCheck,
                                  start: start + 0.135, duration: 0.054)
      settle.autoreverses = true
      layer.add(settle, forKey: "settle")
    }
  }

  private static func checkPath(extensionFactor: CGFloat = 0) -> CGPath {
    let path = CGMutablePath()
    path.move(to: CGPoint(x: 1.62, y: 5.52))
    path.addLine(to: CGPoint(x: 4.34, y: 8.42))
    path.addLine(to: CGPoint(x: 9.38 + extensionFactor * 5.04, y: 2.38 - extensionFactor * 6.04))
    return path
  }

  private static func animation(
    _ key: String, from: Any, to: Any, start: CFTimeInterval, duration: CFTimeInterval
  ) -> CABasicAnimation {
    let animation = CABasicAnimation(keyPath: key)
    animation.fromValue = from
    animation.toValue = to
    animation.beginTime = start
    animation.duration = duration
    animation.fillMode = .backwards
    animation.timingFunction = smooth
    return animation
  }

  private func withoutActions(_ changes: () -> Void) {
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    changes()
    CATransaction.commit()
  }

  @MainActor
  final class Clock {
    let layer = CALayer()
    let face = CAShapeLayer()
    private let hands = CALayer()
    let hour = CAShapeLayer()
    let minute = CAShapeLayer()
    let start: CFTimeInterval
    var shapes: [CAShapeLayer] { [face, hour, minute] }

    init(start: CFTimeInterval) {
      self.start = start
      layer.frame = box
      layer.allowsGroupOpacity = true
      layer.addSublayer(face)
      hands.frame = box
      hands.allowsGroupOpacity = true
      layer.addSublayer(hands)
      for shape in shapes {
        shape.frame = box
        shape.fillColor = nil
        shape.lineCap = .round
      }
      face.path = Self.fullRim
      face.lineWidth = 1.03
      for (hand, length) in [(hour, 2.27), (minute, 3.26)] {
        hands.addSublayer(hand)
        let path = CGMutablePath()
        path.move(to: center)
        path.addLine(to: CGPoint(x: center.x, y: center.y - length))
        hand.path = path
        hand.lineWidth = 1.06
      }
    }

    private static let fullRim = rim(radius: 4.94)
    private static let contractedRim = rim(radius: 3.88)

    /// The left edge is the first point of the check. Trimming this path brings the pen down to it.
    private static func rim(radius: CGFloat) -> CGPath {
      let path = CGMutablePath()
      path.addArc(center: center, radius: radius, startAngle: .pi, endAngle: 3 * .pi, clockwise: false)
      return path
    }

    // Six gentle accelerations per turn, with no stops between them.
    private static let sweepAngles = (0 ... 72).map { step in
      let turn = Double(step) / 72
      return 2 * Double.pi * (0.048 + turn - 0.0065 * sin(12 * .pi * turn))
    }

    func startSweep() {
      let turn = 1.72
      // Static snapshots draw model values. Keep both hands distinct there, too.
      let angle = -0.174 * 2 * Double.pi
      minute.setAffineTransform(CGAffineTransform(rotationAngle: Self.sweepAngles[0]))
      hour.setAffineTransform(CGAffineTransform(rotationAngle: angle))
      let sweep = CAKeyframeAnimation(keyPath: "transform.rotation.z")
      sweep.values = Self.sweepAngles
      sweep.duration = turn
      sweep.beginTime = start
      sweep.repeatCount = .infinity
      sweep.timingFunction = CAMediaTimingFunction(name: .linear)
      minute.add(sweep, forKey: "sweep")
      let slow = animation("transform.rotation.z", from: angle, to: angle + 2 * Double.pi, start: start, duration: 12 * turn)
      slow.timingFunction = CAMediaTimingFunction(name: .linear)
      slow.repeatCount = .infinity
      hour.add(slow, forKey: "sweep")
      layer.add(animation("opacity", from: 0, to: 1, start: start, duration: entrance), forKey: "appear")
      let grow = animation("transform.scale", from: 0.86, to: 1, start: start, duration: entrance)
      grow.timingFunction = CAMediaTimingFunction(controlPoints: 1 / 3, 1, 2 / 3, 1)
      layer.add(grow, forKey: "grow")
    }

    func unwind(at now: CFTimeInterval) {
      // Fade as a pair so the round caps never overlap at twice the opacity.
      hands.opacity = 0
      hands.add(animation("opacity", from: 1, to: 0, start: now, duration: 0.092), forKey: "fade")
      for hand in [hour, minute] {
        // Leave the sweep running while the ends retract, even in the middle of a turn.
        hand.strokeEnd = 0
        hand.add(animation("strokeEnd", from: 1, to: 0, start: now, duration: 0.092), forKey: "retract")
      }
      let contract = animation("path", from: Self.fullRim, to: Self.contractedRim, start: now + 0.051, duration: 0.043)
      face.add(contract, forKey: "contract")
      face.path = Self.contractedRim
      face.strokeEnd = 0
      face.opacity = 0
      face.add(animation("strokeEnd", from: 1, to: 0, start: now, duration: 0.159), forKey: "unwind")
      face.add(animation("opacity", from: 1, to: 0, start: now + 0.124, duration: 0.035), forKey: "fade")
    }
  }
}

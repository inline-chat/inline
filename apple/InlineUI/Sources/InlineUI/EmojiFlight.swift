import CoreText
import QuartzCore

/// An emoji in a message's text while it is pressed. A cut-out of it shrinks under the finger or pointer and springs
/// back, over a hole in the text behind it. Only the screen shows the press: the layers' own values look like the
/// resting text, so a picture of the message taken meanwhile (the message menu's) is right.
@MainActor
public final class EmojiPress {
  /// How small the emoji gets under the finger.
  public static let scale: CGFloat = 0.68

  private let cutout = CALayer()
  private let hole = CAShapeLayer()
  private weak var text: CALayer?
  private let reduceMotion: Bool
  private static let key = "emoji.press"

  /// - Parameters:
  ///   - picture: the emoji as the text draws it, `frame` in size.
  ///   - frame: where it is in `host`, a layer that shows the text.
  ///   - text: the layer drawing the text, which gets a hole at `rect` (in its own coordinates).
  ///   - size: how large the emoji is right now, from the press before this one.
  public init(
    picture: CGImage, frame: CGRect, in host: CALayer, over text: CALayer, at rect: CGRect, from size: CGFloat = 1,
    reduceMotion: Bool
  ) {
    self.text = text
    self.reduceMotion = reduceMotion
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    defer { CATransaction.commit() }
    cutout.contents = picture
    cutout.frame = frame
    cutout.zPosition = 1
    let path = CGMutablePath()
    // Past the text's edges: the text can grow while the hole is there.
    path.addRect(text.bounds.insetBy(dx: -600, dy: -600))
    path.addRect(rect)
    hole.path = path
    hole.fillRule = .evenOdd
    text.mask = hole
    host.addSublayer(cutout)

    let press = CABasicAnimation(keyPath: reduceMotion ? "opacity" : "transform.scale")
    press.fromValue = size
    press.toValue = reduceMotion ? 0.5 : Self.scale
    press.duration = 0.09
    press.timingFunction = CAMediaTimingFunction(name: .easeOut)
    press.fillMode = .forwards
    press.isRemovedOnCompletion = false
    cutout.add(press, forKey: Self.key)
  }

  /// How large the emoji is on screen now; with Reduce Motion, how opaque.
  public var shown: CGFloat {
    guard let now = cutout.presentation() else { return 1 }
    return reduceMotion ? CGFloat(now.opacity) : now.transform.m11
  }

  /// The press ended without a tap: back to rest.
  public func release() {
    settle(from: shown, damping: 1, delay: 0)
  }

  /// The emoji left for its pill: another one grows back in its place.
  public func regrow() {
    settle(from: reduceMotion ? 0.5 : 0.4, damping: 0.62, delay: reduceMotion ? 0 : 0.04)
  }

  /// Takes the cut-out away at once, for text that changed under it.
  public func remove() {
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    cutout.removeFromSuperlayer()
    if let text, text.mask === hole { text.mask = nil }
    CATransaction.commit()
  }

  private func settle(from value: CGFloat, damping: Double, delay: Double) {
    let back: CABasicAnimation
    if reduceMotion {
      back = CABasicAnimation(keyPath: "opacity")
      back.duration = 0.16
    } else {
      let spring = CASpringAnimation(keyPath: "transform.scale")
      let frequency = 2 * Double.pi / 0.28
      spring.mass = 1
      spring.stiffness = frequency * frequency
      spring.damping = 2 * damping * frequency
      spring.duration = spring.settlingDuration
      back = spring
    }
    back.fromValue = value
    back.toValue = 1
    back.beginTime = cutout.convertTime(CACurrentMediaTime(), from: nil) + delay
    back.fillMode = .backwards
    CATransaction.begin()
    CATransaction.setAnimationTimingFunction(nil)
    CATransaction.setCompletionBlock { [self] in remove() }
    cutout.add(back, forKey: Self.key)
    CATransaction.commit()
  }
}

/// A copy of a tapped emoji on its way to the reaction's pill: it pops up out of the text, swells at the top of an arc
/// and lands at the pill's size. The pill of a new reaction is only known once the message has it, so the flight starts
/// with the way up and waits at the top if it has to.
@MainActor
public final class EmojiFlight {
  /// From the tap to the pill.
  public static let duration = 0.4
  /// How far above the straight line the middle of the arc is, and how wide the emoji gets there.
  private static let arc: CGFloat = 40
  private static let widest: CGFloat = 50
  /// Where a flight without a pill waits: the top of the arc.
  private static let top = 0.5

  private struct Place {
    var center: CGPoint
    var width: CGFloat
  }

  private let ghost = CALayer()
  private weak var row: CALayer?
  private let up: CGFloat
  private let glyphWidth: CGFloat
  private let start: Place
  /// How much wider than on the straight line the emoji is at the top.
  private let swell: CGFloat
  private let began = CACurrentMediaTime()
  /// When the emoji lands, in `CACurrentMediaTime`. Nil until it has a pill to go to.
  public private(set) var landing: CFTimeInterval?
  private var goal: Place?
  /// The place on the arc when the goal became known: the way across starts there.
  private var turn = 0.0
  /// What a goal that moved leaves to catch up with, from `since` to the landing.
  private var lag: (x: CGFloat, y: CGFloat, width: CGFloat, since: CFTimeInterval)?
  private static let key = "emoji.flight"

  /// Starts at once. `width` is how wide the emoji is drawn in the text, and `center` its middle in `host`, where up is
  /// -1 or 1. `row` is the list's layer for the message, which comes in front of the other rows for the flight.
  public init?(
    emoji: String, from center: CGPoint, width: CGFloat, up: CGFloat = -1, in host: CALayer, row: CALayer?,
    displayScale: CGFloat
  ) {
    guard let glyph = EmojiGlyph(emoji, scale: displayScale), width > 0 else { return nil }
    self.row = row
    self.up = up < 0 ? -1 : 1
    glyphWidth = glyph.width
    start = Place(center: center, width: width * EmojiPress.scale)
    swell = max(Self.widest - width, 10)
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    ghost.contents = glyph.image
    ghost.bounds = CGRect(origin: .zero, size: glyph.size)
    ghost.position = center
    ghost.zPosition = 2
    // Only its flight shows it, so it is gone the moment that ends.
    ghost.opacity = 0
    host.addSublayer(ghost)
    CATransaction.commit()
    fly()
  }

  /// Seconds until the emoji lands, or would if it were sent to its pill now.
  public var remaining: TimeInterval {
    max(0, (landing ?? CACurrentMediaTime() + Self.duration * (1 - Self.time(at: climb))) - CACurrentMediaTime())
  }

  /// Sends the emoji to its pill, or after a pill that moved.
  public func land(at center: CGPoint, width: CGFloat) {
    let now = CACurrentMediaTime()
    let next = Place(center: center, width: width)
    if let goal, let landing {
      guard landing > now, hypot(goal.center.x - center.x, goal.center.y - center.y) > 0.5 || abs(goal.width - width) > 0.5
      else { return }
      let shown = place(at: now)
      self.goal = next
      lag = nil
      let planned = place(at: now)
      lag = (
        shown.center.x - planned.center.x, shown.center.y - planned.center.y, shown.width - planned.width, now
      )
    } else {
      turn = climb
      landing = now + Self.duration * (1 - Self.time(at: turn))
      goal = next
    }
    fly()
  }

  /// Takes the emoji away: at once, or shrinking where it is.
  public func cancel(animated: Bool) {
    guard animated, ghost.superlayer != nil else {
      ghost.removeFromSuperlayer()
      row?.removeAnimation(forKey: rowKey)
      return
    }
    let shown = place(at: CACurrentMediaTime())
    let shrink = CABasicAnimation(keyPath: "transform.scale")
    shrink.fromValue = shown.width / glyphWidth
    shrink.toValue = 0.01
    let stay = CABasicAnimation(keyPath: "position")
    stay.fromValue = shown.center
    stay.toValue = shown.center
    let fade = CABasicAnimation(keyPath: "opacity")
    fade.fromValue = 1
    fade.toValue = 0
    run([shrink, stay, fade], for: 0.18)
  }

  // MARK: The path

  /// How far along the arc a flight without a pill is.
  private var climb: Double {
    min(Self.top, Self.progress(at: (CACurrentMediaTime() - began) / Self.duration))
  }

  private func place(at time: CFTimeInterval) -> Place {
    let along: Double
    if let landing {
      // From the turn the clock runs to the landing, whatever the wait at the top was.
      along = time >= landing ? 1 : max(turn, Self.progress(at: 1 - (landing - time) / Self.duration))
    } else {
      along = min(Self.top, Self.progress(at: (time - began) / Self.duration))
    }
    let end = goal ?? start
    let across = goal == nil ? 0 : Self.smooth((along - turn) / (1 - turn))
    let lift = CGFloat(sin(.pi * along))
    var place = Place(
      center: CGPoint(
        x: start.center.x + (end.center.x - start.center.x) * across,
        y: start.center.y + (end.center.y - start.center.y) * across + up * Self.arc * lift
      ),
      width: start.width + (end.width - start.width) * across + swell * lift
    )
    if let lag, let landing, landing > lag.since {
      let left = 1 - Self.smooth((time - lag.since) / (landing - lag.since))
      place.center.x += lag.x * left
      place.center.y += lag.y * left
      place.width += lag.width * left
    }
    return place
  }

  /// Plays the rest of the path from now. The screen runs it, so a busy app does not hold it up.
  private func fly() {
    let now = CACurrentMediaTime()
    // Without a pill yet: the way up, then a wait at the top that a pill or `cancel` ends.
    let end = landing ?? max(now, began + Self.duration * Self.time(at: Self.top))
    let span = max(end - now, 0.001)
    let count = max(2, Int((span * 90).rounded(.up)))
    let places = (0 ... count).map { place(at: now + span * Double($0) / Double(count)) }
    let times = (0 ... count).map { NSNumber(value: Double($0) / Double(count)) }

    let move = CAKeyframeAnimation(keyPath: "position")
    move.values = places.map(\.center)
    let size = CAKeyframeAnimation(keyPath: "transform.scale")
    size.values = places.map { $0.width / glyphWidth }
    let show = CABasicAnimation(keyPath: "opacity")
    show.fromValue = 1
    show.toValue = 1
    for track in [move, size] {
      track.keyTimes = times
      track.calculationMode = .linear
    }
    run([move, size, show], for: span, stays: landing == nil)
  }

  private var rowKey: String { "\(Self.key).\(ObjectIdentifier(self).hashValue)" }

  private func run(_ tracks: [CAAnimation], for span: TimeInterval, stays: Bool = false) {
    let now = CACurrentMediaTime(), key = Self.key
    for track in tracks {
      track.duration = span
      track.fillMode = .forwards
    }
    let group = CAAnimationGroup()
    group.animations = tracks
    group.beginTime = ghost.convertTime(now, from: nil)
    // A wait at the top is as long as it takes; whoever waits ends it.
    group.duration = stays ? 10 : span
    CATransaction.begin()
    CATransaction.setAnimationTimingFunction(nil)
    if !stays {
      CATransaction.setCompletionBlock { [weak ghost] in
        guard let ghost, ghost.animation(forKey: key) == nil else { return }
        ghost.removeFromSuperlayer()
      }
    }
    ghost.add(group, forKey: key)
    CATransaction.commit()
    if let row {
      // On top of whatever order the list gives the row, and only on screen.
      let front = CABasicAnimation(keyPath: "zPosition")
      front.fromValue = 2
      front.toValue = 2
      front.isAdditive = true
      front.duration = group.duration
      row.add(front, forKey: rowKey)
    }
  }

  private static func smooth(_ value: Double) -> CGFloat {
    let value = min(1, max(0, value))
    return CGFloat(value * value * (3 - 2 * value))
  }

  /// Quick out of the text and easing into the pill: the curve 0.25, 0.55, 0.6, 1.
  private static func progress(at time: Double) -> Double {
    guard time > 0 else { return 0 }
    guard time < 1 else { return 1 }
    var low = 0.0, high = 1.0
    for _ in 0 ..< 20 {
      let middle = (low + high) / 2
      if bezier(middle, 0.25, 0.6) < time { low = middle } else { high = middle }
    }
    return bezier((low + high) / 2, 0.55, 1)
  }

  private static func time(at progress: Double) -> Double {
    guard progress > 0 else { return 0 }
    guard progress < 1 else { return 1 }
    var low = 0.0, high = 1.0
    for _ in 0 ..< 20 {
      let middle = (low + high) / 2
      if bezier(middle, 0.55, 1) < progress { low = middle } else { high = middle }
    }
    return bezier((low + high) / 2, 0.25, 0.6)
  }

  private static func bezier(_ t: Double, _ first: Double, _ second: Double) -> Double {
    let rest = 1 - t
    return 3 * rest * rest * t * first + 3 * rest * t * t * second + t * t * t
  }
}

/// An emoji drawn large enough for the top of its flight, its middle in the middle of the picture.
private struct EmojiGlyph {
  let image: CGImage
  let size: CGSize
  /// How wide the text lays it out at this size, to match it to the same emoji in a line of text.
  let width: CGFloat

  init?(_ emoji: String, scale: CGFloat) {
    let font = CTFontCreateWithName("AppleColorEmoji" as CFString, 40, nil)
    let text = NSAttributedString(string: emoji, attributes: [NSAttributedString.Key(kCTFontAttributeName as String): font])
    let line = CTLineCreateWithAttributedString(text)
    let width = CTLineGetTypographicBounds(line, nil, nil, nil)
    let side = ceil(max(width, 40) * 1.2)
    let pixels = Int((side * scale).rounded(.up))
    guard width > 0, let space = CGColorSpace(name: CGColorSpace.sRGB), let context = CGContext(
      data: nil, width: pixels, height: pixels, bitsPerComponent: 8, bytesPerRow: 0, space: space,
      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else { return nil }
    context.scaleBy(x: scale, y: scale)
    let ink = CTLineGetImageBounds(line, context)
    context.textPosition = CGPoint(x: side / 2 - ink.midX, y: side / 2 - ink.midY)
    CTLineDraw(line, context)
    guard let image = context.makeImage() else { return nil }
    self.image = image
    size = CGSize(width: side, height: side)
    self.width = width
  }
}

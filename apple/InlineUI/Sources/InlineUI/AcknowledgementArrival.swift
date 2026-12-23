import CoreText
import InlineKit
import QuartzCore

/// One pending pop for a visible pill. Server confirmation and avatar hydration can both arrive
/// before layout, so track people joining, independently of which faces we can draw.
public struct AcknowledgementArrival {
  public private(set) var enters = false
  public private(set) var userIds: Set<Int64> = []

  public init() {}

  public mutating func update(from previous: [FullAcknowledgement], to actors: [FullAcknowledgement], animated: Bool) {
    guard animated || !userIds.isEmpty else { return }
    let active = Set(actors.map(\.acknowledgement.userId))
    userIds.formIntersection(active)
    if animated {
      userIds.formUnion(active.subtracting(previous.map(\.acknowledgement.userId)))
      enters = enters || previous.isEmpty
    }
    if userIds.isEmpty { enters = false }
  }
}

@MainActor
public extension AcknowledgementArrival {
  static let motionKey = "ack.motion"
  static let nodKey = "ack.nod"
  static let highlightKey = "ack.highlight"

  /// Only presentation values change. Layout, hit targets and the resting colors stay put.
  func play(
    on pill: CALayer, check: CAShapeLayer, count: CATextLayer? = nil, fill: CGColor, ink: CGColor,
    openingSide: CGFloat, down: CGFloat = 1, delay: Double = 0, reduceMotion: Bool
  ) {
    guard !userIds.isEmpty else { return }
    let start = CACurrentMediaTime() + delay
    let duration = reduceMotion ? 0.16 : 0.48
    let smooth = CAMediaTimingFunction(name: .easeInEaseOut)

    // Ink stamp. Invert the check and count together, hold through the crest, then restore
    // the surface's actual resting colors. A join starts at rest rather than flashing on.
    func highlight(_ property: String, from base: Any, to peak: Any) -> CAKeyframeAnimation {
      let pulse = CAKeyframeAnimation(keyPath: property)
      pulse.values = [enters ? peak : base, peak, peak, base]
      pulse.keyTimes = [0, 0.16, 0.41, 1]
      pulse.timingFunctions = [smooth, smooth, smooth]
      pulse.duration = duration
      return pulse
    }
    if let base = pill.backgroundColor {
      let background = highlight("backgroundColor", from: base, to: fill)
      background.beginTime = pill.convertTime(start, from: nil)
      background.fillMode = .backwards
      pill.add(background, forKey: Self.highlightKey)
    }
    let mark = CAAnimationGroup()
    mark.animations = [
      highlight("strokeColor", from: check.strokeColor ?? ink, to: ink),
      highlight("lineWidth", from: check.lineWidth, to: 1.95),
    ]
    mark.duration = duration
    mark.beginTime = check.convertTime(start, from: nil)
    mark.fillMode = .backwards
    check.add(mark, forKey: Self.highlightKey)
    if let count, !count.isHidden, let base = count.foregroundColor {
      let counter = highlight("foregroundColor", from: base, to: ink)
      counter.beginTime = count.convertTime(start, from: nil)
      counter.fillMode = .backwards
      count.add(counter, forKey: Self.highlightKey)
    }

    if reduceMotion {
      if enters {
        let fade = CABasicAnimation(keyPath: "opacity")
        fade.fromValue = 0
        fade.duration = duration
        pill.add(fade, forKey: Self.motionKey)
      }
      return
    }

    // Open from the edge making room for the pill. Center the overshoot to keep it inside
    // the bubble even at three faces, allowing for AppKit's corner anchor.
    func scale(_ factor: CGFloat, side: CGFloat = 0.5) -> NSValue {
      let x = (side - pill.anchorPoint.x) * pill.bounds.width * (1 - factor)
      let y = (0.5 - pill.anchorPoint.y) * pill.bounds.height * (1 - factor)
      return NSValue(caTransform3D: CATransform3DScale(CATransform3DMakeTranslation(x, y, 0), factor, factor, 1))
    }
    let pop = CAKeyframeAnimation(keyPath: "transform")
    pop.values = [
      enters ? scale(0.1, side: openingSide) : scale(1),
      scale(enters ? 1.21 : 1.16), scale(0.95), scale(1.01), scale(1),
    ]
    pop.keyTimes = [0, 0.32, 0.59, 0.8, 1]
    pop.timingFunctions = [CAMediaTimingFunction(controlPoints: 0.2, 0.6, 0.4, 1), smooth, smooth, smooth]
    pop.duration = duration
    pop.beginTime = pill.convertTime(start, from: nil)
    pop.fillMode = .backwards
    pill.add(pop, forKey: Self.motionKey)

    let nod = CAKeyframeAnimation(keyPath: "position.y")
    let lift = down * (enters ? 1.7 : 0.97)
    nod.values = [0, -lift, lift * 0.71, -lift * 0.12, 0]
    nod.keyTimes = pop.keyTimes
    nod.timingFunctions = pop.timingFunctions
    nod.isAdditive = true
    nod.duration = duration
    nod.beginTime = pop.beginTime
    pill.add(nod, forKey: Self.nodKey)

    guard enters else { return }
    let draw = CABasicAnimation(keyPath: "strokeEnd")
    draw.fromValue = 0
    draw.duration = 0.19
    draw.timingFunction = CAMediaTimingFunction(name: .easeOut)
    draw.beginTime = check.convertTime(start, from: nil) + 0.05
    draw.fillMode = .backwards
    check.add(draw, forKey: Self.motionKey)
  }
}

/// A layer lets the digits follow the check's exact color curve, including on a white stamp.
@MainActor
public struct AcknowledgementCount {
  public let layer = CATextLayer()

  public init() {
    layer.alignmentMode = .center
    layer.isHidden = true
    layer.actions = [
      "foregroundColor": NSNull(), "string": NSNull(), "hidden": NSNull(), "contentsScale": NSNull(),
      "bounds": NSNull(), "position": NSNull(), "font": NSNull(), "fontSize": NSNull(),
    ]
  }

  public func layout(total: Int, faces: Int, width: CGFloat, font: CTFont, scale: CGFloat) {
    let remaining = total - faces
    layer.isHidden = remaining <= 0
    guard remaining > 0 else { return }
    let text = faces == 0 ? "\(remaining)" : "+\(remaining)"
    if layer.string as? String != text { layer.string = text }
    layer.font = font
    layer.fontSize = CTFontGetSize(font)
    layer.contentsScale = scale
    let x = AcknowledgementLayout.countOriginX(visibleAvatarCount: faces)
    let line = ceil(CTFontGetAscent(font) + CTFontGetDescent(font))
    layer.frame = CGRect(x: x, y: (16 - line) / 2, width: max(0, width - x - 2), height: line)
  }
}

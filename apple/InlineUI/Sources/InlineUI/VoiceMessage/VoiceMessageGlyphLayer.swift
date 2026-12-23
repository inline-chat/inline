import QuartzCore

/// The symbol in a voice message's button, with its download ring. Play turns into pause in one
/// shape; the others are strokes that swap in. Drawn in a 24 pt box and scaled to fit.
@MainActor
final class VoiceMessageGlyphLayer {
  enum Symbol: Equatable {
    case play
    case pause
    case download
    case cancel
    case retry

    fileprivate var isFilled: Bool { self == .play || self == .pause }
  }

  let layer = CALayer()
  private let filled = CAShapeLayer()
  private let stroked = CAShapeLayer()
  private let ringTrack = CAShapeLayer()
  private let ring = CAShapeLayer()
  private(set) var symbol: Symbol?

  private static let box = CGRect(x: 0, y: 0, width: 24, height: 24)
  private static let morphDuration: CFTimeInterval = 0.2
  private static let timing = CAMediaTimingFunction(controlPoints: 0.3, 0, 0.1, 1)

  init() {
    layer.bounds = Self.box
    for shape in [ringTrack, ring, stroked, filled] {
      shape.frame = Self.box
      shape.fillColor = nil
      shape.lineCap = .round
      shape.lineJoin = .round
      layer.addSublayer(shape)
    }
    stroked.lineWidth = 2.6
    for shape in [ringTrack, ring] {
      shape.lineWidth = 2
      shape.isHidden = true
    }
    ring.strokeEnd = 0
  }

  func setColors(symbol: CGColor, track: CGColor) {
    withoutLayerActions {
      filled.fillColor = symbol
      stroked.strokeColor = symbol
      ring.strokeColor = symbol
      ringTrack.strokeColor = track
    }
  }

  /// `glyphSize` is the symbol's box and `ringDiameter` the download ring's outer edge, both in points.
  func layout(center: CGPoint, glyphSize: CGFloat, ringDiameter: CGFloat, scale: CGFloat) {
    let factor = glyphSize / Self.box.width
    let lineWidth = 2 / factor
    let radius = (ringDiameter / factor - lineWidth) / 2
    let ringPath = CGPath(
      ellipseIn: CGRect(x: Self.box.midX - radius, y: Self.box.midY - radius, width: radius * 2, height: radius * 2),
      transform: nil
    )
    withoutLayerActions {
      layer.position = center
      layer.setAffineTransform(CGAffineTransform(scaleX: factor, y: factor))
      for shape in [filled, stroked, ringTrack, ring] {
        shape.contentsScale = scale * max(1, factor)
      }
      for shape in [ringTrack, ring] {
        shape.path = ringPath
        shape.lineWidth = lineWidth
      }
      // From the top, clockwise.
      ring.setAffineTransform(CGAffineTransform(rotationAngle: -.pi / 2))
    }
  }

  /// `nil` hides the ring.
  func setDownloadProgress(_ progress: CGFloat?) {
    let isHidden = progress == nil
    if ring.isHidden != isHidden {
      withoutLayerActions {
        ring.isHidden = isHidden
        ringTrack.isHidden = isHidden
        ring.strokeEnd = 0
      }
    }
    if let progress { ring.strokeEnd = max(0.04, min(progress, 1)) }
  }

  func setSymbol(_ symbol: Symbol, animated: Bool) {
    guard symbol != self.symbol else { return }
    let previous = self.symbol
    self.symbol = symbol
    let animated = animated && previous != nil
    if !animated {
      // A reused view must not finish the last message's morph.
      filled.removeAnimation(forKey: "morph")
      for shape in [filled, stroked] { shape.removeAnimation(forKey: "swap") }
    }

    if symbol.isFilled {
      let path = Self.filledPath(symbol)
      if animated, previous?.isFilled == true {
        let morph = CABasicAnimation(keyPath: "path")
        morph.fromValue = filled.presentation()?.path ?? filled.path
        morph.toValue = path
        morph.duration = Self.morphDuration
        morph.timingFunction = Self.timing
        filled.add(morph, forKey: "morph")
      }
      withoutLayerActions { filled.path = path }
    } else {
      withoutLayerActions { stroked.path = Self.strokedPath(symbol) }
    }
    show(filled, symbol.isFilled, animated: animated && previous?.isFilled != symbol.isFilled)
    show(stroked, !symbol.isFilled, animated: animated && previous?.isFilled != symbol.isFilled)
  }

  private func show(_ shape: CAShapeLayer, _ isShown: Bool, animated: Bool) {
    if animated {
      let fade = CABasicAnimation(keyPath: "opacity")
      fade.fromValue = shape.presentation()?.opacity ?? shape.opacity
      fade.toValue = isShown ? 1 : 0
      let grow = CABasicAnimation(keyPath: "transform.scale")
      grow.fromValue = isShown ? 0.5 : 1
      grow.toValue = isShown ? 1 : 0.5
      let group = CAAnimationGroup()
      group.animations = [fade, grow]
      group.duration = Self.morphDuration
      group.timingFunction = Self.timing
      shape.add(group, forKey: "swap")
    }
    withoutLayerActions { shape.opacity = isShown ? 1 : 0 }
  }

  // MARK: - Paths

  /// One side of the symbol: four corners, each a curve from `start` to `end`. Play and pause use the
  /// same number of them, which is what lets Core Animation turn one into the other.
  private typealias Corner = (start: CGPoint, control: CGPoint, end: CGPoint)

  static func filledPath(_ symbol: Symbol) -> CGPath {
    let path = CGMutablePath()
    for side in symbol == .pause ? pauseSides : playSides {
      path.move(to: side[0].start)
      for (index, corner) in side.enumerated() {
        path.addQuadCurve(to: corner.end, control: corner.control)
        path.addLine(to: side[(index + 1) % side.count].start)
      }
      path.closeSubpath()
    }
    return path
  }

  private static let pauseSides: [[Corner]] = [
    roundedBar(CGRect(x: 4.5, y: 3.5, width: 5.4, height: 17), radius: 2),
    roundedBar(CGRect(x: 14.1, y: 3.5, width: 5.4, height: 17), radius: 2),
  ]

  /// The triangle cut down the middle. The halves overlap a little so no seam shows.
  private static let playSides: [[Corner]] = {
    let top = CGPoint(x: 5.2, y: 2.4)
    let tip = CGPoint(x: 22, y: 12)
    let bottom = CGPoint(x: 5.2, y: 21.6)
    let radius: CGFloat = 3
    func onEdge(_ from: CGPoint, atX x: CGFloat) -> CGPoint {
      CGPoint(x: x, y: from.y + (tip.y - from.y) * (x - from.x) / (tip.x - from.x))
    }
    func toward(_ from: CGPoint, _ to: CGPoint, _ distance: CGFloat) -> CGPoint {
      let length = hypot(to.x - from.x, to.y - from.y)
      return CGPoint(x: from.x + (to.x - from.x) * distance / length, y: from.y + (to.y - from.y) * distance / length)
    }
    func sharp(_ point: CGPoint) -> Corner { (point, point, point) }
    func middle(_ a: CGPoint, _ b: CGPoint) -> CGPoint { CGPoint(x: (a.x + b.x) / 2, y: (a.y + b.y) / 2) }

    let left: [Corner] = [
      (toward(top, bottom, radius), top, toward(top, tip, radius)),
      sharp(onEdge(top, atX: 12.4)),
      sharp(onEdge(bottom, atX: 12.4)),
      (toward(bottom, tip, radius), bottom, toward(bottom, top, radius)),
    ]
    // The tip is one rounded corner split in two, to match a bar's two right corners.
    let upper = toward(tip, top, radius)
    let lower = toward(tip, bottom, radius)
    let upperControl = middle(upper, tip)
    let lowerControl = middle(tip, lower)
    let nose = middle(upperControl, lowerControl)
    let right: [Corner] = [
      sharp(onEdge(top, atX: 12)),
      (upper, upperControl, nose),
      (nose, lowerControl, lower),
      sharp(onEdge(bottom, atX: 12)),
    ]
    return [left, right]
  }()

  private static func roundedBar(_ rect: CGRect, radius: CGFloat) -> [Corner] {
    [
      (CGPoint(x: rect.minX, y: rect.minY + radius), CGPoint(x: rect.minX, y: rect.minY), CGPoint(x: rect.minX + radius, y: rect.minY)),
      (CGPoint(x: rect.maxX - radius, y: rect.minY), CGPoint(x: rect.maxX, y: rect.minY), CGPoint(x: rect.maxX, y: rect.minY + radius)),
      (CGPoint(x: rect.maxX, y: rect.maxY - radius), CGPoint(x: rect.maxX, y: rect.maxY), CGPoint(x: rect.maxX - radius, y: rect.maxY)),
      (CGPoint(x: rect.minX + radius, y: rect.maxY), CGPoint(x: rect.minX, y: rect.maxY), CGPoint(x: rect.minX, y: rect.maxY - radius)),
    ]
  }

  private static func strokedPath(_ symbol: Symbol) -> CGPath {
    let path = CGMutablePath()
    switch symbol {
    case .play, .pause:
      break
    case .download:
      path.move(to: CGPoint(x: 12, y: 4))
      path.addLine(to: CGPoint(x: 12, y: 20))
      path.move(to: CGPoint(x: 5.5, y: 13.5))
      path.addLine(to: CGPoint(x: 12, y: 20))
      path.addLine(to: CGPoint(x: 18.5, y: 13.5))
    case .cancel:
      // Smaller than the other symbols: the download ring is around it.
      path.move(to: CGPoint(x: 8, y: 8))
      path.addLine(to: CGPoint(x: 16, y: 16))
      path.move(to: CGPoint(x: 16, y: 8))
      path.addLine(to: CGPoint(x: 8, y: 16))
    case .retry:
      // Three quarters of a circle, clockwise on screen, with its arrow at the top right.
      let start = CGFloat.pi * 0.06
      path.addArc(center: CGPoint(x: 12, y: 12.5), radius: 8, startAngle: start, endAngle: -.pi * 0.28, clockwise: false)
      let end = path.currentPoint
      path.move(to: CGPoint(x: end.x + 0.6, y: end.y - 5.4))
      path.addLine(to: end)
      path.addLine(to: CGPoint(x: end.x - 5.4, y: end.y + 0.2))
    }
    return path
  }
}

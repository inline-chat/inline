import UIKit

/// A few specks thrown off a reaction's emoji as it lands. They leave out the side where the faces are.
enum ReactionSpark {
  enum Size {
    /// Your own reaction.
    case full
    /// Someone's reaction to your message, or one you jumped to.
    case small

    var count: Int { self == .full ? 9 : 7 }
    var distance: CGFloat { self == .full ? 24 : 21 }
    var speck: CGFloat { self == .full ? 3.4 : 2.8 }
  }

  /// After a pill that springs open.
  static let delay = 0.11
  private static let duration = 0.52
  /// The fan, in degrees clockwise from the faces.
  private static let firstAngle = 60.0
  private static let sweep = 240.0

  /// Adds the specks over `host`, around `center` in its coordinates, and takes them off when they are done.
  static func play(on host: CALayer, at center: CGPoint, colors: [CGColor], size: Size, delay: TimeInterval = delay) -> CALayer? {
    guard !colors.isEmpty else { return nil }
    let start = host.convertTime(CACurrentMediaTime(), from: nil) + delay
    let spark = CALayer()
    spark.position = center
    spark.zPosition = 1

    CATransaction.begin()
    CATransaction.setDisableActions(true)
    CATransaction.setCompletionBlock { [weak spark] in spark?.removeFromSuperlayer() }
    for index in 0 ..< size.count {
      let angle = (firstAngle + sweep * Double(index) / Double(size.count - 1)) * .pi / 180
      let isLarge = index.isMultiple(of: 2)
      let side = isLarge ? size.speck : size.speck * 0.72
      let reach = isLarge ? size.distance * 0.86 : size.distance

      let speck = CALayer()
      speck.bounds = CGRect(x: 0, y: 0, width: side, height: side)
      speck.cornerRadius = side / 2
      speck.backgroundColor = colors[index % colors.count]
      speck.opacity = 0

      let move = CAKeyframeAnimation(keyPath: "position")
      move.values = [7, reach * 0.68, reach * 0.93, reach].map {
        NSValue(cgPoint: CGPoint(x: cos(angle) * $0, y: sin(angle) * $0))
      }
      let scale = CAKeyframeAnimation(keyPath: "transform.scale")
      scale.values = [0, 1, 0.8, 0]
      let fade = CAKeyframeAnimation(keyPath: "opacity")
      fade.values = [0, 1, 1, 0.5]
      for animation in [move, scale, fade] { animation.keyTimes = [0, 0.3, 0.65, 1] }

      let flight = CAAnimationGroup()
      flight.animations = [move, scale, fade]
      flight.duration = duration
      flight.timingFunction = CAMediaTimingFunction(controlPoints: 0.3, 0.55, 0.6, 1)
      flight.beginTime = start
      speck.add(flight, forKey: "spark")
      spark.addSublayer(speck)
    }
    host.addSublayer(spark)
    CATransaction.commit()
    return spark
  }
}

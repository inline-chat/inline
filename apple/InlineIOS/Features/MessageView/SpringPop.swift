import UIKit

/// Springs a view's layer open in place, for marks that arrive on a message: an Ack, a reaction, a face.
enum SpringPop {
  struct Spring {
    let response: Double
    let damping: Double

    static let pill = Spring(response: 0.28, damping: 0.62)
    static let face = Spring(response: 0.3, damping: 0.6)
  }

  /// `side` is the point on the layer's middle line that stays put: 0 left, 1 right. Through the `delay` the layer
  /// already has its starting size, unless it `waits` at rest.
  static func add(
    to layer: CALayer, from scale: CGFloat, side: CGFloat = 0.5, spring: Spring, delay: Double = 0,
    waits: Bool = false, key: String
  ) {
    let animation = CASpringAnimation(keyPath: "transform")
    let frequency = 2 * Double.pi / spring.response
    animation.mass = 1
    animation.stiffness = frequency * frequency
    animation.damping = 2 * spring.damping * frequency
    animation.duration = animation.settlingDuration
    animation.fromValue = NSValue(caTransform3D: transform(scale, of: layer, side: side))
    animation.toValue = NSValue(caTransform3D: CATransform3DIdentity)
    animation.beginTime = layer.convertTime(CACurrentMediaTime(), from: nil) + delay
    animation.fillMode = waits ? .removed : .backwards
    layer.add(animation, forKey: key)
  }

  /// Scales about a point on the layer's middle line, whatever its anchor.
  static func transform(_ scale: CGFloat, of layer: CALayer, side: CGFloat = 0.5) -> CATransform3D {
    let x = (side - layer.anchorPoint.x) * layer.bounds.width
    let y = (0.5 - layer.anchorPoint.y) * layer.bounds.height
    let move = CATransform3DMakeTranslation(x * (1 - scale), y * (1 - scale), 0)
    return CATransform3DScale(move, scale, scale, 1)
  }

  /// Keeps `view` at the scale it has on screen, for one that comes back while it shrinks to almost nothing. UIKit's
  /// motions multiply, so growing on top of the shrinking would show it many times its size.
  static func holdScale(of view: UIView) {
    let layer = view.layer
    guard let shown = layer.presentation()?.affineTransform() else { return }
    for key in layer.animationKeys() ?? []
      where (layer.animation(forKey: key) as? CAPropertyAnimation)?.keyPath?.hasPrefix("transform") == true
    {
      layer.removeAnimation(forKey: key)
    }
    view.transform = shown
  }
}

import AppKit

/// Springs a view's layer open in place, for marks that arrive on a message: an Ack, a reaction, a face.
enum SpringPop {
  struct Spring {
    let response: Double
    let damping: Double

    static let pill = Spring(response: 0.28, damping: 0.62)
    static let face = Spring(response: 0.3, damping: 0.6)
    /// The row's own spring, without a bounce.
    static let settle = Spring(response: 0.2667, damping: 1)
  }

  /// `side` is the point on the layer's middle line that stays put: 0 left, 1 right. Through the `delay` the layer
  /// already has its starting size, unless it `waits` at rest.
  static func add(
    to layer: CALayer, from scale: CGFloat, side: CGFloat = 0.5, spring: Spring, delay: Double = 0,
    waits: Bool = false, key: String
  ) {
    // AppKit puts a view's anchor back at its corner once the view is in a window, which would move a pop under way.
    if layer.delegate is NSView, layer.anchorPoint != .zero {
      let frame = layer.frame
      layer.anchorPoint = .zero
      layer.frame = frame
    }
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

  /// Scales about a point on the layer's middle line, whatever its anchor: AppKit keeps a view's layer anchored at a corner.
  static func transform(_ scale: CGFloat, of layer: CALayer, side: CGFloat = 0.5) -> CATransform3D {
    let x = (side - layer.anchorPoint.x) * layer.bounds.width
    let y = (0.5 - layer.anchorPoint.y) * layer.bounds.height
    let move = CATransform3DMakeTranslation(x * (1 - scale), y * (1 - scale), 0)
    return CATransform3DScale(move, scale, scale, 1)
  }
}

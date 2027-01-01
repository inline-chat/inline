import AppKit

/// A drop shadow drawn only outside its shape. Glass and materials sample what is under them, so a
/// shadow that also fills the body gives the whole surface an uneven grey cast.
///
/// Add it to the host view's layer before the surface, and lay it out with the surface.
public final class OutsideShadowLayer: CALayer {
  private let shape = CALayer()
  /// Covers everything the shadow can reach, with the shape cut out.
  private let cutout = CAShapeLayer()
  private var body = CGRect.zero
  private var bodyCornerRadius: CGFloat = 0

  public init(opacity: Float, radius: CGFloat, offset: CGSize) {
    super.init()
    shape.shadowColor = NSColor.black.cgColor
    cutout.fillRule = .evenOdd
    cutout.contentsScale = 2
    mask = cutout
    addSublayer(shape)
    setShadow(opacity: opacity, radius: radius, offset: offset)
  }

  /// Core Animation copies layers through this for presentation.
  public override init(layer: Any) {
    super.init(layer: layer)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  public func setShadow(opacity: Float, radius: CGFloat, offset: CGSize) {
    withoutAnimation {
      shape.shadowOpacity = opacity
      shape.shadowRadius = radius
      shape.shadowOffset = offset
    }
    // The cutout reaches as far as the shadow does.
    layout(around: body, cornerRadius: bodyCornerRadius)
  }

  /// `body` is the surface's frame in the host view.
  public func layout(around body: CGRect, cornerRadius: CGFloat) {
    self.body = body
    bodyCornerRadius = cornerRadius
    let radius = min(cornerRadius, body.width / 2, body.height / 2)
    let reach = shape.shadowRadius * 3 + max(abs(shape.shadowOffset.width), abs(shape.shadowOffset.height))
    let outside = CGMutablePath()
    outside.addRect(body.insetBy(dx: -reach, dy: -reach))
    outside.addPath(CGPath(roundedRect: body, cornerWidth: radius, cornerHeight: radius, transform: nil))

    withoutAnimation {
      frame = CGRect(x: 0, y: 0, width: body.maxX, height: body.maxY)
      cutout.frame = bounds
      cutout.path = outside
      shape.frame = body
      shape.shadowPath = CGPath(
        roundedRect: CGRect(origin: .zero, size: body.size),
        cornerWidth: radius,
        cornerHeight: radius,
        transform: nil
      )
    }
  }

  private func withoutAnimation(_ change: () -> Void) {
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    change()
    CATransaction.commit()
  }
}

import AppKit

/// Animate the existing content layers. The panels stay at their final hit-test and accessibility frames.
@MainActor
enum MenuMotion {
  private static let scale: CGFloat = 0.96
  private static let easeOut = CAMediaTimingFunction(controlPoints: 1 / 3, 1, 2 / 3, 1)

  static func show(
    _ surface: ContextMenuSurface, from point: NSPoint, animation: ContextMenuOptions.Animation,
    accessory: ContextMenuPanel? = nil, above: Bool = true
  ) {
    let panels = [accessory, surface.panel].compactMap { $0 }
    let duration = surface.parentRowIndex == nil ? 0.14 : 0.10
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    for panel in panels {
      panel.alphaValue = 1
      if animation != .none, let layer = panel.contentView?.layer {
        animate(layer, "opacity", from: 0, to: 1, duration: animation == .fade ? 0.10 : 0.06)
      }
    }
    if animation == .pop, let layer = surface.chrome.layer {
      let body = surface.bodyScreenFrame
      let pivot = NSPoint(x: max(body.minX, min(point.x, body.maxX)), y: max(body.minY, min(point.y, body.maxY)))
      let local = surface.panel.convertPoint(fromScreen: pivot)
      let x = local.x - layer.bounds.width * layer.anchorPoint.x
      let y = local.y - layer.bounds.height * layer.anchorPoint.y
      let start = CGAffineTransform(a: scale, b: 0, c: 0, d: scale, tx: x * (1 - scale), ty: y * (1 - scale))
      animate(layer, "transform", from: NSValue(caTransform3D: CATransform3DMakeAffineTransform(start)),
              to: NSValue(caTransform3D: CATransform3DIdentity), duration: duration)

      if let accessory, let bar = accessory.contentView?.layer {
        // Follow the moving edge exactly, without scaling the emoji or their hit targets.
        let edge = above ? body.maxY : body.minY
        animate(bar, "transform.translation.y", from: (pivot.y - edge) * (1 - scale), to: 0, duration: duration)
        if accessory.contentView is ContextMenuChromeView {
          let margin = surface.metrics.shadowMargin
          let rect = bar.bounds.insetBy(dx: margin, dy: margin)
          revealCapsule(bar, rect: rect, from: accessory.convertPoint(fromScreen: point).x, duration: duration)
        }
      }
    }
    // Install both starting poses before either window can draw.
    for panel in panels { panel.orderFront(nil) }
    CATransaction.commit()
  }

  private static func animate(_ layer: CALayer, _ key: String, from: Any, to: Any, duration: TimeInterval) {
    let animation = CABasicAnimation(keyPath: key)
    animation.fromValue = from
    animation.toValue = to
    animation.duration = duration
    animation.timingFunction = easeOut
    layer.add(animation, forKey: "menu." + key)
  }

  private static func revealCapsule(_ layer: CALayer, rect: NSRect, from x: CGFloat, duration: TimeInterval) {
    let radius = min(rect.height, rect.width) / 2
    let center = max(rect.minX + radius, min(x, rect.maxX - radius))
    // Feather the moving ends so the glass, glyphs and shadow appear together without a hard cut.
    let mask = CAGradientLayer()
    mask.frame = layer.bounds.insetBy(dx: -radius, dy: 0)
    mask.startPoint = CGPoint(x: 0, y: 0.5)
    mask.endPoint = CGPoint(x: 1, y: 0.5)
    let clear = NSColor.clear.cgColor, opaque = NSColor.black.cgColor
    mask.colors = [clear, opaque, opaque, clear]
    func stops(_ left: CGFloat, _ right: CGFloat) -> [NSNumber] {
      [left - radius, left, right, right + radius].map {
        NSNumber(value: Double(($0 - mask.frame.minX) / mask.frame.width))
      }
    }
    let start = stops(center - radius / 2, center + radius / 2)
    let end = stops(layer.bounds.minX, layer.bounds.maxX)
    mask.locations = end
    layer.mask = mask
    CATransaction.setCompletionBlock { [weak layer, weak mask] in
      if layer?.mask === mask { layer?.mask = nil }
    }
    animate(mask, "locations", from: start, to: end, duration: duration)
  }

  static func finishOpening(_ panel: NSPanel) {
    guard let layer = panel.contentView?.layer else { return }
    layer.removeAnimation(forKey: "menu.opacity")
    layer.removeAnimation(forKey: "menu.transform")
    layer.removeAnimation(forKey: "menu.transform.translation.y")
    if layer.mask?.animation(forKey: "menu.locations") != nil { layer.mask = nil }
  }
}

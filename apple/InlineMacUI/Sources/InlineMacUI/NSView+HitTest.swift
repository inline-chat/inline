import AppKit

public extension NSView {
  /// The view under `point`, given in `view`'s coordinates: this view, one inside it, or nil.
  ///
  /// `hitTest(_:)` takes a point in the superview's coordinates. Given one in this view's own, it
  /// answers for a spot off by this view's origin, which is the next row in a stack of files.
  func hitTest(_ point: NSPoint, from view: NSView) -> NSView? {
    guard let superview else { return nil }
    return hitTest(superview.convert(point, from: view))
  }
}

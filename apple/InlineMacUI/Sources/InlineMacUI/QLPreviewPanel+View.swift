import AppKit
import Quartz

public extension QLPreviewPanel {
  /// Whether the panel is open on `view`'s item, rather than on another view's.
  func isShowing(_ view: NSView) -> Bool {
    isVisible && (dataSource as AnyObject?) === view
  }

  /// Opens the panel on `view`'s item, or moves it there when it shows something else.
  func show(_ view: NSView) {
    view.window?.makeFirstResponder(view)
    updateController()
    // Something outside the responder chain (chat info) can fill the panel while `view` stays its controller.
    if isVisible, !isShowing(view) { view.beginPreviewPanelControl(self) }
    makeKeyAndOrderFront(nil)
  }
}

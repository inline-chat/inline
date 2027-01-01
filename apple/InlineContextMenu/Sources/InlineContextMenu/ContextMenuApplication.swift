import AppKit

/// The application class for an app that shows a `ContextMenu`: an open menu gets every event first, as
/// a native menu does. Local event monitors run inside `super.sendEvent`, in no fixed order, so a menu
/// that relied on one could lose Escape or the arrow keys to another part of the app.
///
/// Create it before anything else touches `NSApplication.shared`: `let app = ContextMenuApplication.shared`.
public final class ContextMenuApplication: NSApplication {
  override public func sendEvent(_ event: NSEvent) {
    if let menu = ContextMenuSession.current {
      if let event = menu.handle(event) { super.sendEvent(event) }
      return
    }
    super.sendEvent(event)
    if event.type == .mouseExited, event.window is ContextMenuPanel { ContextMenuSession.pointerLeftClosedPanel() }
  }
}

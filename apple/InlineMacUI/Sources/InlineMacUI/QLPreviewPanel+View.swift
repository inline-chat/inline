import AppKit
import Quartz

/// A view that gives Quick Look its own item.
public typealias QuickLookSource = NSView & QLPreviewPanelDataSource & QLPreviewPanelDelegate

@MainActor
public extension QLPreviewPanel {
  /// Whether the panel is open on `source`'s item, rather than on another view's or chat info's.
  func isShowing(_ source: some QuickLookSource) -> Bool {
    isVisible && isSource(source)
  }

  /// Opens the panel on `source`'s item, or moves it there when it shows something else. A panel already open takes
  /// the keyboard only when `makingKey`.
  func show(_ source: some QuickLookSource, makingKey: Bool = true) {
    source.window?.makeFirstResponder(source)
    updateController()
    // Chat info can fill the panel while `source` stays its controller. Only the controller takes the panel: AppKit
    // ends control for no one else.
    if (currentController as AnyObject?) === source, !isSource(source) { begin(source) }
    if makingKey || !isVisible { makeKeyAndOrderFront(nil) } else { orderFront(nil) }
  }

  /// Makes `source` the panel's data source. Call from `beginPreviewPanelControl`.
  func begin(_ source: some QuickLookSource) {
    dataSource = source
    delegate = source
    reloadData()
  }

  /// Clears the data source if it is still `source`; chat info may have filled the panel since. Call from
  /// `endPreviewPanelControl`.
  func end(_ source: some QuickLookSource) {
    guard isSource(source) else { return }
    dataSource = nil
    delegate = nil
  }

  /// Closes the panel if `source` fills it. Call when the view is reused for another item, leaves its window or goes
  /// away: the panel shows only what the view holds now, and keeps its data source unretained.
  static func stopShowing(_ source: some QuickLookSource) {
    guard sharedPreviewPanelExists(), let panel = shared(), panel.isSource(source) else { return }
    panel.dataSource = nil
    panel.delegate = nil
    panel.orderOut(nil)
  }

  private func isSource(_ view: NSView) -> Bool {
    (dataSource as AnyObject?) === view
  }
}

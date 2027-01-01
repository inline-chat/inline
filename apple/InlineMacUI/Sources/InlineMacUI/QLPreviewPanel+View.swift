import AppKit
import Quartz

/// A view that gives Quick Look its own item.
@MainActor
public protocol QuickLookSource: NSView, QLPreviewPanelDataSource, QLPreviewPanelDelegate {
  /// The item the view holds now. When the view is reused for another item, Quick Look stays on the one it opened on.
  var quickLookItemID: AnyHashable { get }
  /// Laid over the whole panel while it shows the item the view holds as the panel opens, such as actions on it.
  func makeQuickLookOverlay() -> NSView?
}

public extension QuickLookSource {
  /// A view that never holds another item.
  var quickLookItemID: AnyHashable { ObjectIdentifier(self) }

  func makeQuickLookOverlay() -> NSView? { nil }
}

@MainActor
public extension QLPreviewPanel {
  /// Whether the panel is open on the item `source` holds, rather than on another one or on chat info's.
  func isShowing(_ source: some QuickLookSource) -> Bool {
    isVisible && shown(by: source)?.holdsItem == true
  }

  /// Whether `view` filled the panel, with the item it holds now or one it held before.
  func isFilled(by view: NSView) -> Bool {
    shown(by: view) != nil
  }

  /// Opens the panel on `source`'s item, or moves it there when it shows something else. A panel already open takes
  /// the keyboard only when `makingKey`.
  func show(_ source: some QuickLookSource, makingKey: Bool = true) {
    source.window?.makeFirstResponder(source)
    updateController()
    // Chat info, or the item the view held before it was reused, can fill the panel while `source` stays its
    // controller. Only the controller takes the panel: AppKit ends control for no one else.
    if (currentController as AnyObject?) === source, shown(by: source)?.holdsItem != true { begin(source) }
    if makingKey || !isVisible { makeKeyAndOrderFront(nil) } else { orderFront(nil) }
  }

  /// Fills the panel with `source`'s item. Call from `beginPreviewPanelControl`.
  func begin(_ source: some QuickLookSource) {
    let shown = QuickLookShown(source)
    Self.shown = shown
    dataSource = shown
    delegate = shown
    reloadData()
    setOverlay(source.makeQuickLookOverlay())
  }

  /// Lays `view` over the panel in place of the last one; nil takes that away. The panel has no title bar to add
  /// buttons to. Everything that fills the panel says what goes over it, so one item's actions never stay on another.
  func setOverlay(_ view: NSView?) {
    Self.overlay?.removeFromSuperview()
    Self.overlay = view
    guard let view, let contentView else { return }
    view.frame = contentView.bounds
    view.autoresizingMask = [.width, .height]
    contentView.addSubview(view)
  }

  /// Clears the panel if `source` still fills it; chat info may have filled it since. Call from
  /// `endPreviewPanelControl`.
  func end(_ source: some QuickLookSource) {
    guard shown(by: source) != nil else { return }
    clear()
  }

  /// Closes the panel if `source` fills it, for a view whose item goes away.
  static func stopShowing(_ source: some QuickLookSource) {
    guard sharedPreviewPanelExists(), let panel = shared(), panel.shown(by: source) != nil else { return }
    panel.clear()
    panel.orderOut(nil)
  }

  /// What fills the panel. The panel keeps its data source unretained; this keeps it, and it keeps its view.
  private static var shown: QuickLookShown?
  private static var overlay: NSView?

  private func shown(by view: NSView) -> QuickLookShown? {
    guard let shown = Self.shown, (dataSource as AnyObject?) === shown, shown.source === view else { return nil }
    return shown
  }

  private func clear() {
    dataSource = nil
    delegate = nil
    Self.shown = nil
    setOverlay(nil)
  }
}

/// What the panel shows. While the view holds the item the panel opened on, the panel reads it from the view, so a file
/// that arrives shows; once the view is reused for another item, the panel keeps the copy it read last.
@MainActor
private final class QuickLookShown: NSObject {
  let source: any QuickLookSource
  private let itemID: AnyHashable
  private var count = 0
  private var items: [Int: QuickLookItemCopy] = [:]

  init(_ source: some QuickLookSource) {
    self.source = source
    itemID = source.quickLookItemID
  }

  /// Whether the view still holds the item the panel opened on.
  var holdsItem: Bool {
    source.quickLookItemID == itemID
  }
}

extension QuickLookShown: @preconcurrency QLPreviewPanelDataSource {
  func numberOfPreviewItems(in panel: QLPreviewPanel!) -> Int {
    if holdsItem { count = source.numberOfPreviewItems(in: panel) }
    return count
  }

  func previewPanel(_ panel: QLPreviewPanel!, previewItemAt index: Int) -> (any QLPreviewItem)! {
    if holdsItem, let item = source.previewPanel(panel, previewItemAt: index) {
      let url: URL? = item.previewItemURL
      let title: String? = item.previewItemTitle.flatMap { $0 }
      if items[index]?.url != url || items[index]?.title != title {
        items[index] = QuickLookItemCopy(url: url, title: title)
      }
    }
    return items[index]
  }
}

extension QuickLookShown: @preconcurrency QLPreviewPanelDelegate {
  func previewPanel(_ panel: QLPreviewPanel!, handle event: NSEvent!) -> Bool {
    (source as any QLPreviewPanelDelegate).previewPanel?(panel, handle: event) ?? false
  }

  // The panel zooms in from and out to the view only while the view holds the item.
  func previewPanel(_ panel: QLPreviewPanel!, sourceFrameOnScreenFor item: (any QLPreviewItem)!) -> NSRect {
    guard holdsItem else { return .zero }
    return (source as any QLPreviewPanelDelegate).previewPanel?(panel, sourceFrameOnScreenFor: item) ?? .zero
  }

  func previewPanel(
    _ panel: QLPreviewPanel!,
    transitionImageFor item: (any QLPreviewItem)!,
    contentRect: UnsafeMutablePointer<NSRect>!
  ) -> Any! {
    guard holdsItem else { return nil }
    return (source as any QLPreviewPanelDelegate).previewPanel?(
      panel,
      transitionImageFor: item,
      contentRect: contentRect
    ) ?? nil
  }
}

/// A view's item as the panel last read it.
private final class QuickLookItemCopy: NSObject, QLPreviewItem {
  let url: URL?
  let title: String?

  init(url: URL?, title: String?) {
    self.url = url
    self.title = title
  }

  var previewItemURL: URL! {
    url
  }

  var previewItemTitle: String! {
    title
  }
}

#if os(macOS)
import AppKit
import WebKit

/// A widget in its own window: the page at full height, scrolling itself, and
/// sized to the page until the viewer resizes it. Esc or ⌘W closes it.
@MainActor
final class WidgetWindowController: NSWindowController, NSWindowDelegate, WidgetExpandedPresenting {
  static let minimumSize = NSSize(width: 360, height: 160)

  var onClose: (() -> Void)?
  private var followsPage = true
  private let maxContentHeight: CGFloat

  init(title: String, webView: WidgetWebView, contentSize: NSSize, parent: NSWindow?) {
    let visible = (parent?.screen ?? NSScreen.main)?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
    maxContentHeight = max(Self.minimumSize.height, visible.height - 96)
    let size = NSSize(
      width: min(contentSize.width, visible.width - 48),
      height: min(maxContentHeight, max(Self.minimumSize.height, contentSize.height))
    )
    let window = WidgetWindow(
      contentRect: NSRect(origin: .zero, size: size),
      styleMask: [.titled, .closable, .miniaturizable, .resizable],
      backing: .buffered,
      defer: false
    )
    window.title = title
    window.isReleasedWhenClosed = false
    window.tabbingMode = .disallowed
    window.contentMinSize = Self.minimumSize
    window.backgroundColor = .windowBackgroundColor
    let container = NSView(frame: NSRect(origin: .zero, size: size))
    webView.frame = container.bounds
    webView.autoresizingMask = [.width, .height]
    webView.alphaValue = 1
    container.addSubview(webView)
    window.contentView = container
    window.initialFirstResponder = webView
    super.init(window: window)
    window.delegate = self
    place(window, over: parent, in: visible)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) { fatalError() }

  func bringForward() { window?.makeKeyAndOrderFront(nil) }

  /// Centered on the chat's window, kept on its screen.
  private func place(_ window: NSWindow, over parent: NSWindow?, in visible: NSRect) {
    guard let parent else { return window.center() }
    let size = window.frame.size
    var origin = NSPoint(x: parent.frame.midX - size.width / 2, y: parent.frame.midY - size.height / 2)
    origin.x = min(max(origin.x, visible.minX), visible.maxX - size.width)
    origin.y = min(max(origin.y, visible.minY), visible.maxY - size.height)
    window.setFrameOrigin(origin)
  }

  /// Grows or shrinks the window to the page, keeping its top edge, until the viewer resizes it.
  func pageHeightChanged(_ height: CGFloat) {
    guard followsPage, let window else { return }
    let current = window.contentRect(forFrameRect: window.frame)
    let target = min(maxContentHeight, max(Self.minimumSize.height, height))
    guard abs(target - current.height) >= 1 else { return }
    var frame = window.frameRect(forContentRect: NSRect(x: current.minX, y: current.minY, width: current.width, height: target))
    frame.origin.y = window.frame.maxY - frame.height
    if let visible = window.screen?.visibleFrame, frame.minY < visible.minY {
      frame.origin.y = visible.minY
    }
    window.setFrame(frame, display: true, animate: false)
  }

  func windowWillStartLiveResize(_ notification: Notification) {
    followsPage = false
  }

  func windowWillClose(_ notification: Notification) {
    let onClose = onClose
    self.onClose = nil
    onClose?()
  }
}

private final class WidgetWindow: NSWindow {
  override func cancelOperation(_ sender: Any?) {
    performClose(sender)
  }

  override func performKeyEquivalent(with event: NSEvent) -> Bool {
    if event.modifierFlags.intersection(.deviceIndependentFlagsMask) == .command,
       event.charactersIgnoringModifiers == "w"
    {
      performClose(nil)
      return true
    }
    return super.performKeyEquivalent(with: event)
  }
}
#endif

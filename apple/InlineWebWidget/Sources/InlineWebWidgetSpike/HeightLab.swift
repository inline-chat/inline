import AppKit
import InlineWebWidget
import WebKit

/// `--height-lab [--viewport legacy|page|row] [--out dir]`: a tabbed widget in a
/// message-list-shaped column, switched between short, medium and tall tabs, with
/// a focus-scroll probe and the widget's own window. Compares who sizes the page's
/// viewport:
/// - legacy: the row's last configured height or the row, whichever is taller
///   (the app before this change: `updateLayout` never passed new heights on)
/// - page: the page's own reported height, applied the moment it reports
/// - row: the row's planned height (the page scrolls inside a capped row)
/// The list relayout runs one turn later, as the app's notification does.
@MainActor
final class HeightLab: NSObject, WidgetCoordinatorDelegate {
  enum Viewport: String { case legacy, page, row }

  static let cap: CGFloat = 720
  static let width: CGFloat = 640

  let viewport: Viewport
  let outDir: URL
  let window: NSWindow
  let coordinator: WidgetCoordinator
  let host = WidgetHostView(frame: .zero)
  let content = WidgetContent(key: "m42r1", title: "Study time tracker mockup", html: HeightLab.tabsHTML, heightHint: 300)
  private var rowContentHeight: CGFloat = 300
  private var configuredHeight: CGFloat = 300
  private var relayouts = 0
  var results: [[String: Any]] = []

  init(viewport: Viewport, outDir: URL) {
    self.viewport = viewport
    self.outDir = outDir
    window = NSWindow(contentRect: NSRect(x: -6000, y: 200, width: Self.width + 32, height: 1000), styleMask: [.borderless], backing: .buffered, defer: false)
    coordinator = WidgetCoordinator(theme: WidgetTheme.current(for: NSAppearance(named: .aqua)!))
    super.init()
    coordinator.delegate = self
    window.isReleasedWhenClosed = false
    let column = FlippedView(frame: NSRect(x: 0, y: 0, width: Self.width + 32, height: 1000))
    column.addSubview(host)
    window.contentView = column
    host.onExpand = { _ in }
    host.configure(content: content, snapshot: nil, contentHeight: configuredHeight, isClipped: false)
    layoutRow()
    window.orderFrontRegardless()
  }

  func layoutRow() {
    host.frame = NSRect(x: 16, y: 40, width: Self.width, height: WidgetHostView.headerHeight + rowContentHeight)
    host.layoutSubtreeIfNeeded()
  }

  /// WebKit throttles pages in occluded windows (rAF stops); this lab's window is off screen.
  func unthrottle() {
    let selector = NSSelectorFromString("_setWindowOcclusionDetectionEnabled:")
    for webView in coordinator.allWebViews + windowWebViews() where webView.responds(to: selector) {
      webView.perform(selector, with: nil)
    }
  }

  func windowWebViews() -> [WidgetWebView] {
    NSApp.windows.compactMap { $0.contentView?.subviews.first as? WidgetWebView }
  }

  func sleep(_ ms: Int) async { try? await Task.sleep(for: .milliseconds(ms)) }

  func js(_ webView: WKWebView, _ body: String) async -> [String: Any] {
    let result = try? await webView.callAsyncJavaScript(body, arguments: [:], in: nil, contentWorld: .page)
    return result as? [String: Any] ?? [:]
  }

  var checkedPeerConnections = false

  static let peerConnectionProbe = """
  const out = {page: typeof window.RTCPeerConnection};
  try {
    const f = document.createElement("iframe");
    document.body.appendChild(f);
    out.frame = f.contentWindow ? typeof f.contentWindow.RTCPeerConnection : "no window";
    f.remove();
  } catch (e) { out.frame = "blocked: " + e.name; }
  return out;
  """

  static let probe = """
  const r = document.documentElement.getBoundingClientRect();
  return {page: Math.ceil(r.height), viewport: window.innerHeight, scrollY: Math.round(window.scrollY), scrollable: document.scrollingElement.scrollHeight > window.innerHeight};
  """

  func step(_ name: String, _ script: String?) async {
    guard let webView = coordinator.liveWebView(for: content.key) else {
      results.append(["step": name, "error": "not live"])
      return
    }
    // Where the page stands right after the script, before the runtime's scroll pin reacts.
    var immediateScroll = 0
    if let script {
      let r = await js(webView, script + "; return {scrollY: Math.round(window.scrollY)}")
      immediateScroll = (r["scrollY"] as? NSNumber)?.intValue ?? 0
    }
    await sleep(700)
    let page = await js(webView, Self.probe)
    let pageHeight = CGFloat((page["page"] as? NSNumber)?.doubleValue ?? 0)
    let scrollY = (page["scrollY"] as? NSNumber)?.intValue ?? -1
    let expectedRow = min(Self.cap, max(80, pageHeight))
    let rowOK = abs(rowContentHeight - expectedRow) <= 1
    // What the reader sees: the page from its top, as far as the row shows it.
    let viewportOK = CGFloat((page["viewport"] as? NSNumber)?.doubleValue ?? 0) >= min(pageHeight, rowContentHeight) - 1
    let verdict = rowOK && scrollY == 0 && viewportOK ? "ok" : [
      rowOK ? nil : "row \(Int(rowContentHeight)) != \(Int(expectedRow))",
      scrollY == 0 ? nil : "page scrolled \(scrollY)px",
      viewportOK ? nil : "viewport short",
    ].compactMap { $0 }.joined(separator: ", ")
    results.append([
      "step": name,
      "page": Int(pageHeight),
      "viewport": page["viewport"] ?? 0,
      "webViewFrame": Int(webView.frame.height),
      "row": Int(rowContentHeight),
      "scrollY": scrollY,
      "scrollYBeforePin": immediateScroll,
      "verdict": verdict,
    ])
    if !checkedPeerConnections {
      checkedPeerConnections = true
      // WebRTC must be gone in the page and in a blank child frame (which would hand it back).
      let rtc = await js(webView, Self.peerConnectionProbe)
      let gone = (rtc["page"] as? String) == "undefined" && (rtc["frame"] as? String) != "function"
      results.append(["step": "webrtc", "page": rtc["page"] ?? "?", "frame": rtc["frame"] ?? "?", "verdict": gone ? "ok" : "PEER CONNECTIONS AVAILABLE"])
    }
    await snapshot(webView, name: name)
  }

  func snapshot(_ webView: WKWebView, name: String) async {
    let config = WKSnapshotConfiguration()
    config.rect = NSRect(x: 0, y: 0, width: webView.bounds.width, height: min(webView.bounds.height, rowContentHeight))
    guard let image = try? await webView.takeSnapshot(configuration: config),
          let tiff = image.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
          let png = rep.representation(using: .png, properties: [:]) else { return }
    try? png.write(to: outDir.appendingPathComponent("\(viewport.rawValue)-\(name).png"))
  }

  static func tab(_ name: String) -> String {
    "document.querySelector('[data-tab=\"\(name)\"]').click()"
  }

  func run() async {
    try? FileManager.default.createDirectory(at: outDir, withIntermediateDirectories: true)
    coordinator.prewarm()
    unthrottle()
    coordinator.mount(host)
    for _ in 0..<50 where coordinator.liveWebView(for: content.key) == nil { await sleep(50) }
    unthrottle()
    await sleep(1200)
    await step("1-load-short", nil)
    await step("2-medium", Self.tab("medium"))
    await step("3-tall-capped", Self.tab("tall"))
    await step("4-focus-bottom", "const b = document.querySelector('#last'); b.focus(); b.scrollIntoView()")
    await step("5-short-again", Self.tab("short"))
    await step("6-medium-again", Self.tab("medium"))

    // The widget's own window: full height, sized to the page, scrolls itself.
    coordinator.openWindow(for: content, inlineWidth: Self.width, inlineHeight: rowContentHeight, from: window)
    for w in NSApp.windows where w !== window {
      w.alphaValue = 0
      w.setFrameOrigin(NSPoint(x: -6000, y: 0))
    }
    await sleep(200)
    unthrottle()
    await sleep(1000)
    if let webView = windowWebViews().first, let win = webView.window {
      let raf = await js(webView, "return {raf: await Promise.race([new Promise(r => requestAnimationFrame(() => r('runs'))), new Promise(r => setTimeout(() => r('throttled'), 500))])}")
      results.append(["windowFrame": NSStringFromRect(win.frame), "windowRaf": raf["raf"] ?? "", "visible": win.isVisible, "occlusion": win.occlusionState.contains(.visible)])
      // rAF is throttled in this hidden window; the runtime's load handler measures without it.
      let measureNow = "; window.dispatchEvent(new Event('load')); return {}"
      _ = await js(webView, Self.tab("tall") + measureNow)
      await sleep(700)
      let tall = await js(webView, Self.probe)
      let tallWindow = Int(win.contentRect(forFrameRect: win.frame).height)
      _ = await js(webView, "window.scrollTo(0, 200); return {}")
      await sleep(200)
      let scrolled = await js(webView, "return {scrollY: Math.round(window.scrollY)}")
      _ = await js(webView, Self.tab("short") + measureNow)
      await sleep(700)
      let short = await js(webView, Self.probe)
      results.append([
        "step": "7-window",
        "tallPage": tall["page"] ?? 0,
        "tallWindowContent": tallWindow,
        "canScrollItself": (scrolled["scrollY"] as? NSNumber)?.intValue ?? 0,
        "shortPage": short["page"] ?? 0,
        "shortWindowContent": Int(win.contentRect(forFrameRect: win.frame).height),
        "isExpanded": await js(webView, "return {v: inline.context.isExpanded}")["v"] ?? "",
      ])
      _ = await js(webView, Self.tab("medium") + measureNow)
      await sleep(700)
      let config = WKSnapshotConfiguration()
      if let image = try? await webView.takeSnapshot(configuration: config), let tiff = image.tiffRepresentation,
         let rep = NSBitmapImageRep(data: tiff), let png = rep.representation(using: .png, properties: [:]) {
        try? png.write(to: outDir.appendingPathComponent("\(viewport.rawValue)-7-window.png"))
      }
      coordinator.closeAllWindows()
      await sleep(300)
    }
    results.append(["relayouts": relayouts, "windowStillOpen": coordinator.isWindowOpen(for: content.key)])
  }

  // MARK: Delegate: the list's relayout, one turn later, per viewport policy

  func widgetCoordinator(_ coordinator: WidgetCoordinator, heightChangedFor key: String) {}

  func widgetCoordinator(_ coordinator: WidgetCoordinator, didEmit event: WidgetEvent) {
    guard case let .heightReported(_, height) = event else { return }
    // The coordinator already gave the host the page height (page policy); the others undo that.
    switch viewport {
    case .page: break
    case .legacy: host.contentHeight = max(rowContentHeight, configuredHeight)
    case .row: host.contentHeight = rowContentHeight
    }
    DispatchQueue.main.async { [self] in
      let next = min(Self.cap, max(80, CGFloat(height)))
      guard next != rowContentHeight else { return }
      relayouts += 1
      rowContentHeight = next
      switch viewport {
      case .page: break
      case .legacy: host.contentHeight = max(rowContentHeight, configuredHeight)
      case .row: host.contentHeight = rowContentHeight
      }
      host.isClipped = CGFloat(height) > Self.cap
      layoutRow()
    }
  }

  func widgetCoordinator(_ coordinator: WidgetCoordinator, perform request: WidgetRequest, for key: String) -> String? { nil }

  static let tabsHTML = """
  <style>
    .tabs{display:flex;gap:4px;margin-bottom:12px}
    .tabs button[aria-selected=true]{background:var(--primary);color:var(--primary-foreground)}
    .pane{display:none}.pane.on{display:block}
    .block{border-radius:8px;background:var(--muted);margin-bottom:8px}
  </style>
  <div class="tabs" role="tablist">
    <button data-tab="short" aria-selected="true">Study</button>
    <button data-tab="medium" aria-selected="false">Widgets</button>
    <button data-tab="tall" aria-selected="false">Settings</button>
  </div>
  <div class="pane on" id="short"><div class="block" style="height:90px"></div></div>
  <div class="pane" id="medium"><div class="block" style="height:150px"></div><div class="block" style="height:200px"></div></div>
  <div class="pane" id="tall">
    <div class="card" style="height:260px">Timeout</div><div class="card" style="height:300px;margin-top:8px">Daily goal</div>
    <div class="card" style="height:380px;margin-top:8px">What counts as studying</div>
    <div class="row" style="margin-top:8px"><button class="btn-primary">Looks good</button><button id="last">Change something…</button></div>
  </div>
  <script>
    document.querySelectorAll('[data-tab]').forEach(b => b.addEventListener('click', () => {
      document.querySelectorAll('[data-tab]').forEach(x => x.setAttribute('aria-selected', String(x === b)));
      document.querySelectorAll('.pane').forEach(p => p.classList.toggle('on', p.id === b.dataset.tab));
    }));
  </script>
  """
}

final class FlippedView: NSView {
  override var isFlipped: Bool { true }
}

#if canImport(AppKit)
import AppKit
#else
import UIKit
#endif
import WebKit

#if canImport(AppKit)
public typealias WidgetImage = NSImage
#else
public typealias WidgetImage = UIImage
#endif

public enum WidgetRequest: Sendable, Equatable {
  case copy(String)
  case sendPrompt(String)
  case action(name: String, payloadJSON: String)
  case openLink(URL)
  case openImage(src: String, name: String)
}

public enum WidgetEvent: Sendable {
  case mountStarted(key: String, cold: Bool)
  case rendered(key: String, milliseconds: Double, cold: Bool)
  case unmounted(key: String, snapshotted: Bool)
  case heightReported(key: String, height: Int)
  case scriptError(key: String, message: String)
  case rejected(key: String, method: String, reason: String)
  case processTerminated(key: String)
  /// The widget's own window, or its full screen, closed.
  case windowClosed(key: String)
}

@MainActor
public protocol WidgetCoordinatorDelegate: AnyObject {
  /// A widget's planned height changed; note the row height (no animation).
  func widgetCoordinator(_ coordinator: WidgetCoordinator, heightChangedFor key: String)
  /// A gesture-checked bridge request. Return nil to accept, or a reason to reject.
  func widgetCoordinator(_ coordinator: WidgetCoordinator, perform request: WidgetRequest, for key: String) -> String?
  func widgetCoordinator(_ coordinator: WidgetCoordinator, didEmit event: WidgetEvent)
}

/// Where a widget shows on its own: a window on the Mac, a full screen on the iPhone.
@MainActor
protocol WidgetExpandedPresenting: AnyObject {
  func bringForward()
  func close()
  func pageHeightChanged(_ height: CGFloat)
}

/// Owns the shared web view configuration, the pool, the live budget, and the
/// height, snapshot and state caches. Rows never create web views themselves.
@MainActor
public final class WidgetCoordinator: NSObject {
  public struct Configuration: Sendable {
    public var originMode: WidgetOriginMode = .perWidget
    public var maxLive = 3
    public var poolSize = 3
    public var inlineHeightCap = 720
    public var gestureWindow: TimeInterval = 10
    public var actionsPerMinute = 10
    public init() {}
  }

  private struct LiveEntry {
    var webView: WidgetWebView
    weak var host: WidgetHostView?
    var content: WidgetContent
    var startedAt: CFAbsoluteTime
    var cold: Bool
    var rendered = false
    var actionTimes: [Date] = []
  }

  /// A widget open in its own window. Its document key is the widget's key plus
  /// `-x`, so it has its own origin and never fights the row's live view.
  private struct ExpandedEntry {
    var webView: WidgetWebView
    var content: WidgetContent
    var controller: any WidgetExpandedPresenting
    var actionTimes: [Date] = []
  }

  public weak var delegate: WidgetCoordinatorDelegate?
  public let configuration: Configuration
  public let schemeHandler = WidgetSchemeHandler()
  public private(set) var theme: WidgetTheme

  private lazy var webViewConfiguration: WKWebViewConfiguration = {
    let configuration = makeWebViewConfiguration()
    #if os(iOS)
    // A hold on a page in a message opens the message's menu, so nothing in it selects.
    configuration.preferences.isTextInteractionEnabled = false
    #endif
    return configuration
  }()
  #if os(iOS)
  private lazy var expandedConfiguration: WKWebViewConfiguration = makeWebViewConfiguration()
  #endif
  private var idle: [WidgetWebView] = []
  private var live: [String: LiveEntry] = [:]
  private var expanded: [String: ExpandedEntry] = [:]
  private var lruKeys: [String] = []
  private var heights: [String: Int] = [:]
  private let snapshots = NSCache<NSString, WidgetImage>()
  private var states: [String: String] = [:]
  public private(set) var webViewsCreated = 0

  public init(configuration: Configuration = Configuration(), theme: WidgetTheme) {
    self.configuration = configuration
    self.theme = theme
    super.init()
    snapshots.countLimit = 200
    // Decoded snapshots are large; a disk cache of compressed images backs this in the app.
    snapshots.totalCostLimit = 64 * 1024 * 1024
  }

  // MARK: First-frame data (no WebKit)

  static func widthBucket(_ width: CGFloat) -> Int { Int(width / 16) }

  /// Content height for a row of the given width: measured, then the sender's hint, then 240.
  public func plannedHeight(for content: WidgetContent, width: CGFloat) -> Int {
    let measured = heights["\(content.key)|\(Self.widthBucket(width))"]
    let raw = measured ?? content.heightHint ?? 240
    return min(configuration.inlineHeightCap, WidgetDocument.clampHeight(raw))
  }

  public func measuredHeight(for content: WidgetContent, width: CGFloat) -> Int? {
    heights["\(content.key)|\(Self.widthBucket(width))"]
  }

  public func snapshot(for content: WidgetContent, width: CGFloat) -> WidgetImage? {
    snapshots.object(forKey: snapshotKey(content.key, width: width) as NSString)
  }

  private func snapshotKey(_ key: String, width: CGFloat) -> String {
    "\(key)|\(theme.cacheKey)|\(Self.widthBucket(width))"
  }

  public func isLive(_ key: String) -> Bool { live[key] != nil }
  public var liveKeys: [String] { lruKeys }
  public var idleCount: Int { idle.count }

  public func liveWebView(for key: String) -> WidgetWebView? { live[key]?.webView }
  public var allWebViews: [WidgetWebView] { live.values.map(\.webView) + idle }

  // MARK: Mounting

  /// Mounts a live web view into a visible, settled row. Evicts the least
  /// recently used widget that is not in `keep` when over budget.
  public func mount(_ host: WidgetHostView, keep: Set<String> = []) {
    guard let content = host.content else { return }
    if live[content.key] != nil {
      touch(content.key)
      return
    }
    while live.count >= configuration.maxLive {
      guard let victim = lruKeys.first(where: { !keep.contains($0) }) else { return }
      unmount(key: victim)
    }
    let cold = idle.isEmpty
    let webView = idle.popLast() ?? makeWebView()
    webView.widgetKey = content.key
    #if os(macOS)
    webView.forwardsScrollWheel = true
    #endif
    webView.resetInteraction()
    let width = host.contentWidth
    let document = WidgetDocument.build(
      content: content,
      theme: theme,
      state: states[content.key],
      context: context(width: width, expanded: false)
    )
    schemeHandler.register(content: content, document: document, mode: configuration.originMode)
    live[content.key] = LiveEntry(webView: webView, host: host, content: content, startedAt: CFAbsoluteTimeGetCurrent(), cold: cold)
    touch(content.key)
    host.attach(webView)
    delegate?.widgetCoordinator(self, didEmit: .mountStarted(key: content.key, cold: cold))
    webView.load(URLRequest(url: WidgetURL.documentURL(for: content.key, mode: configuration.originMode)))
  }

  /// Moves a live widget's web view into a new host without reloading it, as when
  /// a row is rebuilt after a height change. Returns false when the key isn't live.
  @discardableResult
  public func rehost(_ host: WidgetHostView) -> Bool {
    guard let content = host.content, var entry = live[content.key] else { return false }
    if entry.host === host { return true }
    if let previous = entry.host, previous.content?.key == content.key { previous.detach(showing: nil) }
    entry.host = host
    live[content.key] = entry
    touch(content.key)
    host.attach(entry.webView)
    if entry.rendered { host.showLive() }
    return true
  }

  /// Whether this host currently shows the live web view for its widget.
  public func isHosting(_ host: WidgetHostView) -> Bool {
    guard let key = host.content?.key else { return false }
    return live[key]?.host === host
  }

  /// Starts one pooled web view, so the first widget skips WebContent process launch.
  public func prewarm() {
    guard idle.isEmpty, live.isEmpty else { return }
    let webView = makeWebView()
    webView.loadHTMLString("", baseURL: nil)
    idle.append(webView)
  }

  /// Snapshots (when rendered) and returns the web view to the pool.
  public func unmount(key: String, snapshot: Bool = true, completion: (@MainActor () -> Void)? = nil) {
    guard let entry = live.removeValue(forKey: key) else {
      completion?()
      return
    }
    lruKeys.removeAll { $0 == key }
    let finish: @MainActor (WidgetImage?) -> Void = { [weak self] image in
      guard let self else { return }
      if let image, let host = entry.host {
        #if canImport(AppKit)
        let pixels = image.representations.map { $0.pixelsWide * $0.pixelsHigh }.max() ?? 0
        #else
        let pixels = image.cgImage.map { $0.width * $0.height } ?? 0
        #endif
        self.snapshots.setObject(image, forKey: self.snapshotKey(key, width: host.contentWidth) as NSString, cost: pixels * 4)
      }
      // The same widget can be mounted again while the snapshot is taken (a row scrolled back
      // within the settle delay). The host's web view and the document registration then belong
      // to that mount: only this mount's own web view goes away.
      let remounted = self.live[key] != nil
      if !remounted, let host = entry.host, host.content?.key == key {
        host.detach(showing: image)
      } else {
        entry.webView.removeFromSuperview()
      }
      self.recycle(entry.webView)
      if !remounted {
        self.schemeHandler.unregister(key: key, mode: self.configuration.originMode)
      }
      self.delegate?.widgetCoordinator(self, didEmit: .unmounted(key: key, snapshotted: image != nil))
      completion?()
    }
    guard snapshot, entry.rendered, entry.webView.window != nil else { return finish(nil) }
    let config = WKSnapshotConfiguration()
    config.afterScreenUpdates = false
    // Only what the row shows: a 1,900pt page capped at 720pt would otherwise cost ~4x the pixels.
    let visibleHeight = min(entry.webView.bounds.height, entry.host?.visibleContentHeight ?? entry.webView.bounds.height)
    config.rect = CGRect(x: 0, y: 0, width: entry.webView.bounds.width, height: visibleHeight)
    entry.webView.takeSnapshot(with: config) { image, _ in
      MainActor.assumeIsolated { finish(image) }
    }
  }

  /// Lets the waiting web views go, for when memory is short.
  public func trim() {
    idle.removeAll()
  }

  public func unmountAll() {
    for key in lruKeys { unmount(key: key, snapshot: false) }
  }

  private func touch(_ key: String) {
    lruKeys.removeAll { $0 == key }
    lruKeys.append(key)
  }

  private func recycle(_ webView: WidgetWebView) {
    webView.widgetKey = nil
    webView.removeFromSuperview()
    if idle.count < configuration.poolSize {
      // Releases the previous page's JS heap and DOM while pooled.
      webView.loadHTMLString("", baseURL: nil)
      idle.append(webView)
    }
  }

  public func setTheme(_ theme: WidgetTheme) {
    guard theme != self.theme else { return }
    self.theme = theme
    snapshots.removeAllObjects()
    for (webView, theme) in live.values.map({ ($0.webView, theme) }) + expanded.values.map({ ($0.webView, theme.expanded) }) {
      send(to: webView, message: [
        "jsonrpc": "2.0",
        "method": "ui/notifications/host-context-changed",
        "params": ["theme": theme.appearance.rawValue, "styles": ["variables": theme.variables]],
      ])
    }
  }

  private func context(width: CGFloat, expanded: Bool) -> [String: String] {
    #if os(iOS)
    let platform = "ios"
    #else
    let platform = "macos"
    #endif
    return [
      "appearance": theme.appearance.rawValue,
      "platform": platform,
      "width": String(Int(width)),
      "locale": Locale.current.identifier,
      "isExpanded": expanded ? "true" : "false",
    ]
  }

  // MARK: On its own

  static func expandedKey(_ key: String) -> String { key + "-x" }

  public func isWindowOpen(for key: String) -> Bool { expanded[Self.expandedKey(key)] != nil }

  #if os(macOS)
  /// Opens the widget in its own resizable window at full height (or brings it
  /// forward). The page gets `isExpanded`, scrolls itself, and shares the row's state.
  public func openWindow(for content: WidgetContent, inlineWidth: CGFloat, inlineHeight: CGFloat, from parent: NSWindow?) {
    let key = Self.expandedKey(content.key)
    if let entry = expanded[key] {
      entry.controller.bringForward()
      return
    }
    let width = min(1024, max(640, inlineWidth + 40))
    let webView = idle.popLast() ?? makeWebView()
    webView.widgetKey = key
    webView.forwardsScrollWheel = false
    webView.resetInteraction()
    var served = content
    served.key = key
    let document = WidgetDocument.build(
      content: content,
      theme: theme.expanded,
      state: states[content.key],
      context: context(width: width, expanded: true)
    )
    schemeHandler.register(content: served, document: document, mode: configuration.originMode)
    // The inline page plus the window's wider padding, until the page reports its own height.
    let controller = WidgetWindowController(
      title: content.title,
      webView: webView,
      contentSize: NSSize(width: width, height: inlineHeight + 24),
      parent: parent
    )
    controller.onClose = { [weak self] in self?.closeWindow(key: key) }
    expanded[key] = ExpandedEntry(webView: webView, content: content, controller: controller)
    controller.showWindow(nil)
    webView.load(URLRequest(url: WidgetURL.documentURL(for: key, mode: configuration.originMode)))
  }
  #else
  /// The widget on a screen of its own, for the app to present: the page gets `isExpanded`,
  /// scrolls itself, and shares the row's state. Nil when it already shows.
  public func screen(for content: WidgetContent, width: CGFloat) -> UIViewController? {
    let key = Self.expandedKey(content.key)
    guard expanded[key] == nil else { return nil }
    let webView = makeWebView(isExpanded: true)
    webView.widgetKey = key
    var served = content
    served.key = key
    let document = WidgetDocument.build(
      content: content,
      theme: theme.expanded,
      state: states[content.key],
      context: context(width: width, expanded: true)
    )
    schemeHandler.register(content: served, document: document, mode: configuration.originMode)
    let controller = WidgetScreenController(title: content.title, webView: webView)
    controller.onClose = { [weak self] in self?.closeWindow(key: key) }
    expanded[key] = ExpandedEntry(webView: webView, content: content, controller: controller)
    webView.load(URLRequest(url: WidgetURL.documentURL(for: key, mode: configuration.originMode)))
    return controller.inNavigation()
  }
  #endif

  /// `done` runs once nothing covers the messages any more.
  public func closeAllWindows(then done: (@MainActor () -> Void)? = nil) {
    #if os(iOS)
    let screens = expanded.values.compactMap { $0.controller as? WidgetScreenController }
    screens.dropLast().forEach { $0.close() }
    guard let last = screens.last else {
      done?()
      return
    }
    last.close(then: done)
    #else
    for entry in expanded.values { entry.controller.close() }
    done?()
    #endif
  }

  /// Sign-out: closes windows, unmounts live views, and forgets per-viewer state,
  /// heights and snapshots.
  public func reset() {
    closeAllWindows()
    unmountAll()
    states.removeAll()
    heights.removeAll()
    snapshots.removeAllObjects()
  }

  private func closeWindow(key: String) {
    guard let entry = expanded.removeValue(forKey: key) else { return }
    schemeHandler.unregister(key: key, mode: configuration.originMode)
    #if os(macOS)
    entry.webView.forwardsScrollWheel = true
    recycle(entry.webView)
    #else
    // Made for the full screen, with its own settings: it never goes to a row.
    entry.webView.widgetKey = nil
    entry.webView.removeFromSuperview()
    #endif
    delegate?.widgetCoordinator(self, didEmit: .windowClosed(key: entry.content.key))
  }

  // MARK: Web view setup

  private func makeWebViewConfiguration() -> WKWebViewConfiguration {
    let config = WKWebViewConfiguration()
    config.websiteDataStore = .nonPersistent()
    config.setURLSchemeHandler(schemeHandler, forURLScheme: WidgetURL.scheme)
    config.userContentController.add(WeakScriptHandler(self), contentWorld: .page, name: WidgetRuntime.messageHandlerName)
    // The content policy does not govern WebRTC: a peer connection's STUN request to a server the
    // widget names would reveal the viewer's address and carry data out with no gesture. The
    // constructors are removed before any page script runs, in every frame (a blank child frame
    // would otherwise hand them back).
    config.userContentController.addUserScript(WKUserScript(
      source: WidgetRuntime.withoutPeerConnectionsScript, injectionTime: .atDocumentStart, forMainFrameOnly: false
    ))
    config.preferences.javaScriptCanOpenWindowsAutomatically = false
    config.preferences.isElementFullscreenEnabled = false
    config.mediaTypesRequiringUserActionForPlayback = .all
    config.suppressesIncrementalRendering = false
    #if os(iOS)
    config.allowsInlineMediaPlayback = true
    config.allowsAirPlayForMediaPlayback = false
    config.allowsPictureInPictureMediaPlayback = false
    config.dataDetectorTypes = []
    config.userContentController.add(
      WeakScriptHandler(self), contentWorld: WidgetWebView.gestureWorld, name: WidgetRuntime.gestureHandlerName
    )
    config.userContentController.addUserScript(WKUserScript(
      source: WidgetRuntime.gestureScript, injectionTime: .atDocumentStart, forMainFrameOnly: true,
      in: WidgetWebView.gestureWorld
    ))
    #endif
    return config
  }

  private func makeWebView(isExpanded: Bool = false) -> WidgetWebView {
    webViewsCreated += 1
    let frame = CGRect(x: 0, y: 0, width: 600, height: 240)
    #if os(macOS)
    let webView = WidgetWebView(frame: frame, configuration: webViewConfiguration)
    webView.allowsMagnification = false
    webView.setValue(false, forKey: "drawsBackground")
    #else
    let webView = WidgetWebView(
      frame: frame, configuration: isExpanded ? expandedConfiguration : webViewConfiguration, isExpanded: isExpanded
    )
    #endif
    webView.navigationDelegate = self
    webView.uiDelegate = self
    webView.allowsLinkPreview = false
    webView.allowsBackForwardNavigationGestures = false
    #if DEBUG
    webView.isInspectable = true
    #endif
    return webView
  }

  // MARK: Bridge

  fileprivate func handle(_ message: WKScriptMessage) {
    guard let webView = message.webView as? WidgetWebView, let key = webView.widgetKey else { return }
    // The row's live view, or the widget's own window.
    let content: WidgetContent
    let isExpanded: Bool
    if let entry = live[key] {
      content = entry.content
      isExpanded = false
    } else if let entry = expanded[key] {
      content = entry.content
      isExpanded = true
    } else {
      return
    }
    #if os(iOS)
    if message.name == WidgetRuntime.gestureHandlerName {
      // From the isolated world, which the page can't post from.
      if message.world == WidgetWebView.gestureWorld, let event = message.body as? String {
        webView.noteUserEvent(event)
      }
      return
    }
    #endif
    guard let body = message.body as? [String: Any], let method = body["method"] as? String else { return }
    let id = body["id"]
    let params = body["params"] as? [String: Any] ?? [:]

    // Only the widget's own main frame, on its own origin and document.
    let expected = WidgetURL.documentURL(for: key, mode: configuration.originMode)
    let origin = message.frameInfo.securityOrigin
    guard message.frameInfo.isMainFrame,
          origin.protocol == WidgetURL.scheme,
          origin.host == expected.host,
          message.frameInfo.request.url?.path == expected.path
    else {
      return reject(webView, key: content.key, id: id, method: method, reason: "Untrusted frame")
    }

    let height = (params["height"] as? NSNumber)?.intValue ?? 0
    switch method {
    case "ui/notifications/size-changed":
      if height > 0 { pageHeightChanged(height, key: key, isExpanded: isExpanded) }
    case "inline/notifications/rendered":
      if !isExpanded, var entry = live[key], !entry.rendered {
        entry.rendered = true
        live[key] = entry
        let ms = (CFAbsoluteTimeGetCurrent() - entry.startedAt) * 1000
        entry.host?.showLive()
        delegate?.widgetCoordinator(self, didEmit: .rendered(key: key, milliseconds: ms, cold: entry.cold))
      }
      if height > 0 { pageHeightChanged(height, key: key, isExpanded: isExpanded) }
    case "inline/notifications/error":
      delegate?.widgetCoordinator(self, didEmit: .scriptError(key: content.key, message: params["message"] as? String ?? ""))
    case "inline/state":
      // One state per widget, shared by its row and its window.
      let value = params["state"] ?? NSNull()
      if let data = try? JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed]), data.count <= 16 * 1024 {
        states[content.key] = String(decoding: data, as: UTF8.self)
      } else {
        delegate?.widgetCoordinator(self, didEmit: .rejected(key: content.key, method: method, reason: "State over 16 KiB"))
      }
    case "inline/copy", "ui/message", "inline/action", "ui/open-link", "inline/open-image":
      guard let request = Self.request(method: method, params: params) else {
        return reject(webView, key: content.key, id: id, method: method, reason: "Invalid parameters")
      }
      guard let touched = webView.lastUserInteraction, Date().timeIntervalSince(touched) <= configuration.gestureWindow else {
        return reject(webView, key: content.key, id: id, method: method, reason: "Needs a user gesture")
      }
      guard allowAction(key: key, isExpanded: isExpanded) else {
        return reject(webView, key: content.key, id: id, method: method, reason: "Too many requests")
      }
      if let reason = delegate?.widgetCoordinator(self, perform: request, for: content.key) {
        return reject(webView, key: content.key, id: id, method: method, reason: reason)
      }
      if let id { send(to: webView, message: ["jsonrpc": "2.0", "id": id, "result": [String: Any]()]) }
    default:
      reject(webView, key: content.key, id: id, method: method, reason: "Unknown method")
    }
  }

  /// The per-minute action budget, per row view or window.
  private func allowAction(key: String, isExpanded: Bool) -> Bool {
    let now = Date()
    var times = (isExpanded ? expanded[key]?.actionTimes : live[key]?.actionTimes) ?? []
    times = times.filter { now.timeIntervalSince($0) < 60 }
    guard times.count < configuration.actionsPerMinute else { return false }
    times.append(now)
    if isExpanded { expanded[key]?.actionTimes = times } else { live[key]?.actionTimes = times }
    return true
  }

  /// The page's height changed. In a row the web view takes it at once, so the page never has
  /// a short viewport to scroll in; the row itself follows through the list's relayout.
  private func pageHeightChanged(_ height: Int, key: String, isExpanded: Bool) {
    if isExpanded {
      expanded[key]?.controller.pageHeightChanged(CGFloat(height))
      return
    }
    guard let entry = live[key], let host = entry.host, host.content?.key == key else { return }
    host.contentHeight = CGFloat(min(WidgetDocument.maxHeight, height))
    recordHeight(height, for: entry.content, host: host)
  }

  static func request(method: String, params: [String: Any]) -> WidgetRequest? {
    switch method {
    case "inline/copy":
      guard let text = params["text"] as? String, text.utf8.count <= 64 * 1024 else { return nil }
      return .copy(text)
    case "ui/message":
      guard let text = params["text"] as? String, !text.isEmpty, text.utf8.count <= 4 * 1024 else { return nil }
      return .sendPrompt(text)
    case "inline/action":
      guard let name = params["name"] as? String, !name.isEmpty, name.count <= 64 else { return nil }
      let payload = params["payload"] ?? NSNull()
      guard let data = try? JSONSerialization.data(withJSONObject: ["name": name, "payload": payload]), data.count <= 4 * 1024 else { return nil }
      return .action(name: name, payloadJSON: String(decoding: data, as: UTF8.self))
    case "ui/open-link":
      guard let string = params["url"] as? String, let url = URL(string: string), url.scheme == "https" else { return nil }
      return .openLink(url)
    case "inline/open-image":
      guard let src = params["src"] as? String, src.count <= 2_000_000 else { return nil }
      return .openImage(src: src, name: params["name"] as? String ?? "")
    default:
      return nil
    }
  }

  private func recordHeight(_ height: Int, for content: WidgetContent, host: WidgetHostView) {
    let width = host.contentWidth
    let before = plannedHeight(for: content, width: width)
    heights["\(content.key)|\(Self.widthBucket(width))"] = height
    delegate?.widgetCoordinator(self, didEmit: .heightReported(key: content.key, height: height))
    if plannedHeight(for: content, width: width) != before {
      delegate?.widgetCoordinator(self, heightChangedFor: content.key)
    }
  }

  private func reject(_ webView: WidgetWebView, key: String, id: Any?, method: String, reason: String) {
    delegate?.widgetCoordinator(self, didEmit: .rejected(key: key, method: method, reason: reason))
    if let id { send(to: webView, message: ["jsonrpc": "2.0", "id": id, "error": ["code": -32000, "message": reason]]) }
  }

  private func send(to webView: WKWebView, message: [String: Any]) {
    webView.callAsyncJavaScript(
      "window.__inlineWidgetReceive && window.__inlineWidgetReceive(m)",
      arguments: ["m": message],
      in: nil,
      in: .page,
      completionHandler: nil
    )
  }
}

extension WidgetCoordinator: WKNavigationDelegate, WKUIDelegate {
  public func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
    let url = navigationAction.request.url
    // Only host-initiated loads: the widget document and the blank page used while pooled.
    if let url, let key = (webView as? WidgetWebView)?.widgetKey,
       url == WidgetURL.documentURL(for: key, mode: configuration.originMode),
       navigationAction.navigationType == .other {
      return decisionHandler(.allow)
    }
    if url?.absoluteString == "about:blank" { return decisionHandler(.allow) }
    decisionHandler(.cancel)
  }

  public func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
    nil
  }

  public func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType, decisionHandler: @escaping @MainActor (WKPermissionDecision) -> Void) {
    decisionHandler(.deny)
  }

  #if os(iOS)
  public func webView(_ webView: WKWebView, requestDeviceOrientationAndMotionPermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo, decisionHandler: @escaping @MainActor (WKPermissionDecision) -> Void) {
    decisionHandler(.deny)
  }

  /// No file or camera picker, as on the Mac.
  @available(iOS 18.4, *)
  public func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor ([URL]?) -> Void) {
    completionHandler(nil)
  }
  #endif

  public func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
    guard let key = (webView as? WidgetWebView)?.widgetKey else { return }
    if let entry = expanded[key] {
      delegate?.widgetCoordinator(self, didEmit: .processTerminated(key: entry.content.key))
      entry.controller.close()
      return
    }
    delegate?.widgetCoordinator(self, didEmit: .processTerminated(key: key))
    unmount(key: key, snapshot: false)
  }
}

/// Breaks the retain cycle between the content controller and the coordinator.
@MainActor
private final class WeakScriptHandler: NSObject, WKScriptMessageHandler {
  weak var coordinator: WidgetCoordinator?
  init(_ coordinator: WidgetCoordinator) { self.coordinator = coordinator }
  func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
    coordinator?.handle(message)
  }
}

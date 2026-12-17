import AppKit
import InlineKit
import InlineProtocol
import InlineWebWidget
import Logger
import TimelineAppKit

/// Measured widget heights, readable from layout on any thread. Keys are a
/// message revision's widget key, so an edit starts from the sender's hint again.
final class MessageWidgetHeights: @unchecked Sendable {
  static let shared = MessageWidgetHeights()

  private let lock = NSLock()
  private var heights: [String: Int] = [:]
  private var expanded: Set<String> = []
  private var recency: [String] = []
  private let capacity = 512

  private init() {}

  /// Planner input for a message with block content.
  func layout(for message: InlineKit.Message) -> RichBlockWidgetLayout? {
    guard let payload = message.blockContentPayload else { return nil }
    let key = MessageWidgetKey.make(message: message, payload: payload)
    lock.lock()
    defer { lock.unlock() }
    guard let widgetID = MessageWidgetKey.firstWidget(in: payload.content.blocks)?.widgetID else {
      return RichBlockWidgetLayout(measuredHeights: [:])
    }
    return RichBlockWidgetLayout(
      measuredHeights: heights[key].map { [widgetID: $0] } ?? [:],
      expandedIDs: expanded.contains(key) ? [widgetID] : []
    )
  }

  func height(forKey key: String) -> Int? {
    lock.lock()
    defer { lock.unlock() }
    return heights[key]
  }

  func toggleExpanded(forKey key: String) {
    lock.lock()
    defer { lock.unlock() }
    if expanded.remove(key) == nil { expanded.insert(key) }
  }

  /// Returns true when the stored height changed.
  func record(_ height: Int, forKey key: String) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    guard heights[key] != height else { return false }
    heights[key] = height
    recency.removeAll { $0 == key }
    recency.append(key)
    while recency.count > capacity {
      let evicted = recency.removeFirst()
      heights[evicted] = nil
      expanded.remove(evicted)
    }
    return true
  }
}

enum MessageWidgetKey {
  /// One widget per message, so the message and its revision identify it. The
  /// key also names the widget's origin, so it stays DNS-safe.
  static func make(message: InlineKit.Message, payload: BlockContentPayload) -> String {
    "m\(message.stableId)r\(String(UInt(bitPattern: payload.cacheSignature), radix: 36))"
  }

  static func firstWidget(in blocks: [InlineProtocol.Block]) -> InlineProtocol.BlockWidget? {
    for block in blocks {
      switch block.kind {
      case let .widget(widget): return widget
      case let .disclosure(disclosure): if let found = firstWidget(in: disclosure.children) { return found }
      case let .quote(quote): if let found = firstWidget(in: quote.children) { return found }
      case let .callout(callout): if let found = firstWidget(in: callout.children) { return found }
      case let .list(list):
        for item in list.items { if let found = firstWidget(in: item.children) { return found } }
      default: break
      }
    }
    return nil
  }

  /// Follows a planner path: `.block(i)` steps into a block, `.listItem(i)` into a list item.
  static func widget(at path: BlockContentPath, in content: InlineProtocol.BlockContent) -> InlineProtocol.BlockWidget? {
    var blocks = content.blocks
    var current: InlineProtocol.Block?
    for component in path.components {
      switch component {
      case let .block(index):
        if let parent = current {
          switch parent.kind {
          case let .disclosure(value): blocks = value.children
          case let .quote(value): blocks = value.children
          case let .callout(value): blocks = value.children
          case let .planProposal(value): blocks = value.children
          case let .approval(value): blocks = value.children
          default: break
          }
        }
        guard blocks.indices.contains(index) else { return nil }
        current = blocks[index]
      case let .listItem(index):
        guard case let .list(list)? = current?.kind, list.items.indices.contains(index) else { return nil }
        blocks = list.items[index].children
        current = nil
      case .albumImage, .part:
        return nil
      }
    }
    guard case let .widget(widget)? = current?.kind else { return nil }
    return widget
  }
}

/// A list that moves its rows without an NSScrollView (the timeline list), so a
/// view's `visibleRect` doesn't say what shows: it answers from what's presented.
@MainActor
protocol MessageWidgetViewport: AnyObject {
  func widgetVisibleHeight(of view: NSView) -> CGFloat
}

extension TimelineListView: MessageWidgetViewport {
  func widgetVisibleHeight(of view: NSView) -> CGFloat {
    guard let frame = presentedFrame(of: view) else { return 0 }
    return max(0, frame.intersection(bounds).height)
  }
}

/// The app's one widget coordinator: mounts live web views into settled,
/// visible rows within the live budget, feeds measured heights back into
/// layout, and carries out bridge requests.
@MainActor
final class MessageWidgetHost: NSObject, WidgetCoordinatorDelegate {
  static let shared = MessageWidgetHost()

  private struct Registration {
    weak var view: RichBlockWidgetNodeView?
    var message: InlineKit.Message
  }

  private let log = Log.scoped("MessageWidgets")
  private var registrations: [String: Registration] = [:]
  /// Messages of widgets open in their own window, which outlive their rows.
  private var windowMessages: [String: InlineKit.Message] = [:]
  private var isLiveScrolling = false
  private var evaluation: DispatchWorkItem?
  private var appearanceObservation: NSKeyValueObservation?

  private var hasCoordinator = false

  private(set) lazy var coordinator: WidgetCoordinator = {
    hasCoordinator = true
    let coordinator = WidgetCoordinator(theme: WidgetTheme.current(for: NSApp.effectiveAppearance))
    coordinator.delegate = self
    appearanceObservation = NSApp.observe(\.effectiveAppearance) { _, _ in
      MainActor.assumeIsolated {
        MessageWidgetHost.shared.coordinator.setTheme(WidgetTheme.current(for: NSApp.effectiveAppearance))
      }
    }
    let center = NotificationCenter.default
    center.addObserver(self, selector: #selector(liveScrollStarted), name: NSScrollView.willStartLiveScrollNotification, object: nil)
    center.addObserver(self, selector: #selector(liveScrollEnded), name: NSScrollView.didEndLiveScrollNotification, object: nil)
    center.addObserver(self, selector: #selector(viewportChanged(_:)), name: NSView.boundsDidChangeNotification, object: nil)
    return coordinator
  }()

  // MARK: Rows

  func register(_ view: RichBlockWidgetNodeView, key: String, message: InlineKit.Message) {
    registrations[key] = Registration(view: view, message: message)
    coordinator.prewarm()
    if coordinator.isLive(key) { coordinator.rehost(view.host) }
    scheduleEvaluation()
  }

  func unregister(_ view: RichBlockWidgetNodeView, key: String) {
    guard registrations[key]?.view === view else { return }
    registrations[key] = nil
    if coordinator.isHosting(view.host) { coordinator.unmount(key: key) }
  }

  /// The header's expand icon: the widget in its own window, at full height.
  func openWindow(_ view: RichBlockWidgetNodeView, content: WidgetContent, message: InlineKit.Message) {
    windowMessages[content.key] = message
    coordinator.openWindow(
      for: content,
      inlineWidth: view.host.contentWidth,
      inlineHeight: CGFloat(MessageWidgetHeights.shared.height(forKey: content.key) ?? Int(view.host.visibleContentHeight)),
      from: view.window
    )
  }

  /// Sign-out: closes widget windows, drops live views and per-viewer widget state.
  /// Only touches the coordinator if one was ever made.
  func reset() {
    windowMessages.removeAll()
    guard hasCoordinator else { return }
    coordinator.reset()
  }

  /// Show all / Show less: relayout the row with the other height cap.
  func toggleExpanded(key: String, message: InlineKit.Message) {
    MessageWidgetHeights.shared.toggleExpanded(forKey: key)
    NotificationCenter.default.post(
      name: .richBlockLayoutStateDidChange,
      object: self,
      userInfo: ["messageStableID": message.stableId]
    )
  }

  // MARK: Mounting

  // The table list reports scrolling through NSScrollView; the timeline list calls these.

  func listScrollBegan() {
    guard !registrations.isEmpty else { return }
    isLiveScrolling = true
  }

  func listScrollEnded() {
    isLiveScrolling = false
    guard !registrations.isEmpty else { return }
    scheduleEvaluation()
  }

  func listLaidOut() {
    guard !registrations.isEmpty else { return }
    scheduleEvaluation()
  }

  @objc private func liveScrollStarted() { isLiveScrolling = true }

  @objc private func liveScrollEnded() {
    isLiveScrolling = false
    scheduleEvaluation()
  }

  @objc private func viewportChanged(_ notification: Notification) {
    // Only a scroll view's clip moving; every other view's bounds change is noise.
    guard !registrations.isEmpty, notification.object is NSClipView else { return }
    scheduleEvaluation()
  }

  private func scheduleEvaluation() {
    evaluation?.cancel()
    let item = DispatchWorkItem { [weak self] in
      MainActor.assumeIsolated { self?.evaluate() }
    }
    evaluation = item
    // Mount only once scrolling has settled for 150ms.
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.15, execute: item)
  }

  private func evaluate() {
    guard !isLiveScrolling else { return }
    var visible: [(key: String, host: WidgetHostView, shown: CGFloat)] = []
    for (key, registration) in registrations {
      guard let view = registration.view, view.window != nil, !view.isHiddenOrHasHiddenAncestor else { continue }
      let host = view.host
      let shown = Self.visibleHeight(of: host)
      guard host.bounds.height > 0, shown >= min(host.bounds.height, 200) * 0.5 else { continue }
      visible.append((key, host, shown))
    }
    let visibleKeys = Set(visible.map(\.key))
    for key in coordinator.liveKeys where !visibleKeys.contains(key) {
      coordinator.unmount(key: key)
    }
    let ranked = visible.sorted { $0.shown > $1.shown }.prefix(coordinator.configuration.maxLive)
    let keep = Set(ranked.map(\.key))
    for entry in ranked {
      if coordinator.isLive(entry.key) {
        coordinator.rehost(entry.host)
      } else {
        coordinator.mount(entry.host, keep: keep)
      }
    }
  }

  private static func visibleHeight(of view: NSView) -> CGFloat {
    var ancestor = view.superview
    while let current = ancestor {
      if let viewport = current as? MessageWidgetViewport { return viewport.widgetVisibleHeight(of: view) }
      ancestor = current.superview
    }
    return view.visibleRect.height
  }

  // MARK: WidgetCoordinatorDelegate

  func widgetCoordinator(_ coordinator: WidgetCoordinator, heightChangedFor key: String) {}

  func widgetCoordinator(_ coordinator: WidgetCoordinator, didEmit event: WidgetEvent) {
    switch event {
    case let .heightReported(key, height):
      guard MessageWidgetHeights.shared.record(height, forKey: key),
            let message = registrations[key]?.message
      else { return }
      NotificationCenter.default.post(
        name: .richBlockLayoutStateDidChange,
        object: self,
        userInfo: ["messageStableID": message.stableId]
      )
    case let .rejected(key, method, reason):
      log.debug("Widget \(key) request \(method) rejected: \(reason)")
    case let .scriptError(key, message):
      log.debug("Widget \(key) script error: \(message)")
    case let .processTerminated(key):
      log.warning("Widget \(key) web content process terminated")
    case let .windowClosed(key):
      windowMessages[key] = nil
    case .mountStarted, .rendered, .unmounted:
      break
    }
  }

  func widgetCoordinator(_ coordinator: WidgetCoordinator, perform request: WidgetRequest, for key: String) -> String? {
    guard let message = registrations[key]?.message ?? windowMessages[key] else { return "Widget is not visible" }
    switch request {
    case let .copy(text):
      NSPasteboard.general.clearContents()
      NSPasteboard.general.setString(text, forType: .string)
      ToastCenter.shared.showSuccess(String(localized: "Copied"))
    case let .openLink(url):
      InlineWebLinkOpener.open(url)
    case let .sendPrompt(text):
      if case let .user(id) = message.peerId, id == message.fromId, message.out != true {
        // A DM with the widget's bot: the prompt goes only to that bot, so send it as a reply.
        let peer = message.peerId
        let chatID = message.chatId
        let replyTo = message.messageId
        Task {
          _ = await Api.realtime.sendQueued(.sendMessage(text: text, peerId: peer, chatId: chatID, replyToMsgId: replyTo))
        }
      } else {
        // Others would see it under the viewer's name: put it in the composer to review and send.
        ChatsManager.get(for: message.peerId, chatId: message.chatId)
          .prefillPrompt(text, replyingTo: message.messageId)
      }
    case let .action(name, payloadJSON):
      guard let widget = message.blockContentPayload.flatMap({ MessageWidgetKey.firstWidget(in: $0.content.blocks) }) else {
        return "Widget is gone"
      }
      invoke(message: message, widgetID: widget.widgetID, name: name, payloadJSON: payloadJSON)
    case .openImage:
      return "Images are not supported yet"
    }
    return nil
  }

  private func invoke(message: InlineKit.Message, widgetID: String, name: String, payloadJSON: String) {
    // The bridge wraps calls as {"name", "payload"}; the server wants the payload alone.
    let payload: Data? = (try? JSONSerialization.jsonObject(with: Data(payloadJSON.utf8)) as? [String: Any])
      .flatMap { $0["payload"] }
      .flatMap { $0 is NSNull ? nil : try? JSONSerialization.data(withJSONObject: $0, options: [.fragmentsAllowed]) }
    let peer = message.peerId.toInputPeer()
    let messageID = message.messageId
    let log = log
    Task {
      do {
        _ = try await Api.realtime.callRpcDirect(
          method: .invokeMessageAction,
          input: .invokeMessageAction(.with {
            $0.peerID = peer
            $0.messageID = messageID
            $0.actionID = widgetID
            $0.widgetCall = .with {
              $0.name = name
              if let payload { $0.payload = payload }
            }
          })
        )
      } catch {
        log.error("Widget action failed", error: error)
      }
    }
  }
}

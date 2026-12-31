import InlineKit
import InlineWebWidget
import Logger
import TimelineUIKit
import UIKit

/// The live pages in chats: puts them into rows on screen once the chat rests, at most two at a time,
/// tells rows how tall their page is, and carries out what a page asks for after a tap.
@MainActor
final class MessagePageHost: NSObject, WidgetCoordinatorDelegate {
  static let shared = MessagePageHost()

  /// How much of a page a message shows; the rest is one tap away, full screen.
  private static let shownHeight: CGFloat = 560
  private static let settleDelay: TimeInterval = 0.15

  private struct Row {
    weak var view: RichPageView?
    var message: Message
  }

  private let log = Log.scoped("MessagePages")
  private var rows: [String: Row] = [:]
  /// Messages of pages open full screen, which outlive their rows.
  private var openMessages: [String: Message] = [:]
  private static var heights: [String: Int] = [:]
  /// Pages whose process ended twice: they stay a picture instead of taking the phone down with them.
  private var terminations: [String: Int] = [:]
  private var evaluation: DispatchWorkItem?
  private var hasCoordinator = false
  private var themeKey: [AnyHashable] = []

  private(set) lazy var coordinator: WidgetCoordinator = {
    hasCoordinator = true
    var configuration = WidgetCoordinator.Configuration()
    configuration.maxLive = 2
    configuration.poolSize = 1
    configuration.inlineHeightCap = Int(Self.shownHeight)
    let coordinator = WidgetCoordinator(configuration: configuration, theme: Self.theme(for: .current))
    coordinator.delegate = self
    let center = NotificationCenter.default
    // iOS ends pages' processes while the app is in the background.
    center.addObserver(self, selector: #selector(appIsActive), name: UIApplication.didBecomeActiveNotification, object: nil)
    center.addObserver(self, selector: #selector(memoryIsLow), name: UIApplication.didReceiveMemoryWarningNotification, object: nil)
    return coordinator
  }()

  // MARK: - Heights

  /// The page's own height, measured on this phone or as its sender hinted, and how much of it shows.
  static func height(forKey key: String, hint: Int?) -> (page: CGFloat, shown: CGFloat) {
    let page = CGFloat(WidgetDocument.clampHeight(heights[key] ?? hint ?? 240))
    return (page, min(page, shownHeight))
  }

  // MARK: - Theme

  private static func theme(for traits: UITraitCollection) -> WidgetTheme {
    let theme = ThemeManager.shared.selected
    return .current(for: traits, accent: theme.accent, background: theme.incomingBubbleBackground)
  }

  func updateTheme(for traits: UITraitCollection) {
    let key: [AnyHashable] = [traits.userInterfaceStyle, traits.accessibilityContrast, ThemeManager.shared.selected.id]
    guard key != themeKey else { return }
    themeKey = key
    coordinator.setTheme(Self.theme(for: traits))
  }

  // MARK: - Rows

  func register(_ view: RichPageView, content: WidgetContent, message: Message) {
    rows[content.key] = Row(view: view, message: message)
    coordinator.prewarm()
    if coordinator.isLive(content.key) { coordinator.rehost(view.host) }
    evaluateSoon()
  }

  func unregister(_ view: RichPageView, key: String) {
    guard rows[key]?.view === view else { return }
    rows[key] = nil
    if coordinator.isHosting(view.host) { coordinator.unmount(key: key) }
  }

  func openFullScreen(_ content: WidgetContent, message: Message, from view: UIView) {
    guard let presenter = view.topPresenter,
          let screen = coordinator.screen(for: content, width: view.window?.bounds.width ?? 390)
    else { return }
    openMessages[content.key] = message
    presenter.present(screen, animated: true)
  }

  /// Sign-out: closes a page's screen and drops live pages and what they kept. Makes no coordinator
  /// when there never was a page.
  func reset() {
    evaluation?.cancel()
    rows.removeAll()
    openMessages.removeAll()
    terminations.removeAll()
    Self.heights.removeAll()
    if hasCoordinator { coordinator.reset() }
  }

  // MARK: - Mounting

  /// A list came to rest, so pages that are on screen now can go live.
  func listSettled() {
    if !rows.isEmpty { evaluateSoon() }
  }

  /// Rows moved, by a drag, a new message or the keyboard. Runs on every frame of a scroll.
  func listMoved() {
    if !rows.isEmpty, evaluation == nil { evaluateSoon() }
  }

  /// What iOS ended meanwhile was no page's fault.
  @objc private func appIsActive() {
    terminations.removeAll()
    listSettled()
  }

  @objc private func memoryIsLow() {
    coordinator.trim()
  }

  private func evaluateSoon() {
    evaluation?.cancel()
    let work = DispatchWorkItem { [weak self] in self?.evaluate() }
    evaluation = work
    DispatchQueue.main.asyncAfter(deadline: .now() + Self.settleDelay, execute: work)
  }

  private func evaluate() {
    evaluation = nil
    var visible: [(key: String, view: RichPageView, shown: CGFloat)] = []
    for (key, row) in rows {
      guard let view = row.view, let window = view.window else { continue }
      // Starting a page costs frames, so it waits for the list to rest.
      if view.isInMovingList { return evaluateSoon() }
      let shown = view.host.convert(view.host.bounds, to: window).intersection(window.bounds).height
      guard view.host.bounds.height > 0, shown >= min(view.host.bounds.height, 200) * 0.5 else { continue }
      visible.append((key, view, shown))
    }
    let live = visible.sorted { $0.shown > $1.shown }
      .filter { terminations[$0.key, default: 0] < 2 }
      .prefix(coordinator.configuration.maxLive)
    let keep = Set(live.map(\.key))
    for key in coordinator.liveKeys where !keep.contains(key) {
      coordinator.unmount(key: key)
    }
    for entry in live {
      if coordinator.isLive(entry.key) {
        coordinator.rehost(entry.view.host)
      } else {
        coordinator.mount(entry.view.host, keep: keep)
      }
    }
  }

  // MARK: - WidgetCoordinatorDelegate

  func widgetCoordinator(_: WidgetCoordinator, heightChangedFor _: String) {}

  func widgetCoordinator(_: WidgetCoordinator, didEmit event: WidgetEvent) {
    switch event {
    case let .heightReported(key, height):
      guard Self.heights[key] != height else { return }
      Self.heights[key] = height
      rows[key]?.view?.onHeightChange?()
    case let .rejected(key, method, reason):
      log.debug("Page \(key) request \(method) rejected: \(reason)")
    case let .scriptError(key, message):
      log.debug("Page \(key) script error: \(message)")
    case let .processTerminated(key):
      terminations[key, default: 0] += 1
      log.warning("Page \(key) web content process terminated")
      if UIApplication.shared.applicationState == .active { evaluateSoon() }
    case let .windowClosed(key):
      openMessages[key] = nil
    case .mountStarted, .rendered, .unmounted:
      break
    }
  }

  func widgetCoordinator(_: WidgetCoordinator, perform request: WidgetRequest, for key: String) -> String? {
    guard let message = openMessages[key] ?? rows[key]?.message else { return "Widget is not visible" }
    switch request {
    case let .copy(text):
      UIPasteboard.general.string = text
      ToastManager.shared.showToast(String(localized: "Copied"), type: .success, systemImage: "doc.on.doc")
    case let .openLink(url):
      InAppBrowser.shared.open(url, from: rows[key]?.view?.topPresenter)
    case let .sendPrompt(text):
      if case let .user(id) = message.peerId, id == message.fromId, message.out != true {
        // A chat with the page's bot: only that bot gets it, so it goes out as a reply.
        let peer = message.peerId, chatID = message.chatId, replyTo = message.messageId
        coordinator.closeAllWindows()
        Task {
          _ = await Api.realtime.sendQueued(.sendMessage(text: text, peerId: peer, chatId: chatID, replyToMsgId: replyTo))
        }
      } else {
        // Others would see it under this person's name: it goes in the composer, to look over and send.
        ChatState.shared.setReplyingMessageId(peer: message.peerId, id: message.messageId)
        // The composer takes it only once it is on screen again.
        coordinator.closeAllWindows { MessageComposeRequests.shared.post(text, from: message) }
      }
    case let .action(name, payloadJSON):
      let widget = message.blockContentPayload.flatMap { MessageWidgetKey.firstWidget(in: $0.content.blocks) }
      guard let widgetID = widget?.widgetID else { return "Widget is gone" }
      Task { [log] in
        do {
          try await MessageWidgetCalls.send(name: name, payloadJSON: payloadJSON, widgetID: widgetID, message: message)
        } catch {
          log.error("Page action failed", error: error)
        }
      }
    case .openImage:
      return "Images are not supported yet"
    }
    return nil
  }
}

private extension UIView {
  var topPresenter: UIViewController? {
    var presenter = window?.rootViewController
    while let presented = presenter?.presentedViewController, !presented.isBeingDismissed {
      presenter = presented
    }
    return presenter
  }

  /// Whether a list this view is in moves under a finger or by itself.
  var isInMovingList: Bool {
    var ancestor = superview
    while let current = ancestor {
      if let list = current as? TimelineListView<ChatRowID>, list.isTracking || list.isDecelerating { return true }
      if let list = current as? UIScrollView, list.isTracking || list.isDragging || list.isDecelerating { return true }
      ancestor = current.superview
    }
    return false
  }
}

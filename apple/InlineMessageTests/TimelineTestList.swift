@testable import InlineIOS
@testable import InlineKit
import InlineIOSUI
import InlineTheme
import Testing
import UIKit

/// The production timeline message list (`TimelineMessagesView`) over in-memory rows, alone in a window, for
/// device tests.
///
/// The list's view model listens to `MessagesPublisher.shared` and reads `AppDatabase.shared` (in memory under
/// tests), so each fixture uses its own peer, and its rows are certified as the chat's whole history: no page,
/// jump or latest fetch goes to the network. Message holds use UIKit's menu (`TimelineMessageMenu`'s system
/// path, as VoiceOver gets it), so tests can drive it through its interaction delegate.
@MainActor final class TimelineTestList {
  let window: UIWindow
  let controller: UIViewController
  let view: TimelineMessagesView
  let peer: Peer
  let publisher = MessagesPublisher.shared
  private let isPreview: Bool
  private let previousSystemMenu: Bool
  private let previousHoldAction: MessageGestureAction?

  var list: TimelineListView<ChatRowID> { view.list }
  var model: MessagesProgressiveViewModel { view.viewModel }

  init(
    peer: Peer,
    chatId: Int64,
    rows: [FullMessage],
    threadAnchor: FullMessage? = nil,
    width: CGFloat? = nil,
    style: UIUserInterfaceStyle? = nil,
    contentSizeCategory: UIContentSizeCategory? = nil,
    isPreview: Bool = true,
    holdAction: MessageGestureAction = .reactionsMenu
  ) async throws {
    let scene = try #require(UIApplication.shared.connectedScenes.first as? UIWindowScene)
    window = UIWindow(windowScene: scene)
    if let style { window.overrideUserInterfaceStyle = style }
    controller = UIViewController()
    if let contentSizeCategory { controller.traitOverrides.preferredContentSizeCategory = contentSizeCategory }
    window.rootViewController = controller
    controller.view.backgroundColor = .systemBackground
    window.isHidden = false
    self.peer = peer
    self.isPreview = isPreview
    previousSystemMenu = TimelineMessageMenu.debugPrefersSystemMenu
    previousHoldAction = TimelineMessageMenu.debugHoldAction
    TimelineMessageMenu.debugPrefersSystemMenu = true
    TimelineMessageMenu.debugHoldAction = holdAction
    let state = MessagesProgressiveViewModel.InitialState(
      messages: rows,
      threadAnchor: .resolved(threadAnchor),
      loadedWindowMetadata: .init(messages: rows, holes: [])
    )
    view = TimelineMessagesView(
      peer: peer, chatId: chatId, spaceId: nil, initialState: state, collapsedMaxId: nil,
      theme: ThemeManager.shared.snapshot(variant: style == .dark ? .dark : .light), isPreview: isPreview
    )
    controller.view.addSubview(view)
    var frame = controller.view.bounds
    if let width { frame.size.width = width }
    view.frame = frame
    view.layoutIfNeeded()
    try await Task.sleep(for: .milliseconds(100))
    view.layoutIfNeeded()
  }

  func close() {
    view.cancelPendingMessageFocus()
    view.removeFromSuperview()
    window.isHidden = true
    model.dispose()
    if !isPreview { ChatReadingPlaceStore.shared.clear(for: peer) }
    TimelineMessageMenu.debugPrefersSystemMenu = previousSystemMenu
    TimelineMessageMenu.debugHoldAction = previousHoldAction
  }

  func settle(milliseconds: Int = 250) async throws {
    try await Task.sleep(for: .milliseconds(milliseconds))
    view.layoutIfNeeded()
  }

  // MARK: - Rows

  /// Message rows in the list's latest snapshot (day separators and notices left out).
  var displayedMessageCount: Int {
    model.rowFeed.snapshot?.rows.filter { $0.content.message != nil }.count ?? 0
  }

  /// The ids of the snapshot's message rows, oldest first.
  var messageRowIDs: [ChatRowID] {
    model.rowFeed.snapshot?.rows.filter { $0.content.message != nil }.map(\.id) ?? []
  }

  /// The newest message the view model holds.
  var newestMessage: FullMessage? {
    model.messages.max { $0.message.messageId < $1.message.messageId }
  }

  /// Rows that show a message and intersect the usable area, top to bottom.
  var visibleCells: [TimelineRowView] {
    list.layout.visible.compactMap { list.view(for: $0.id) as? TimelineRowView }.filter { $0.message != nil }
  }

  func row(_ id: ChatRowID) -> TimelineRowView? {
    list.view(for: id) as? TimelineRowView
  }

  func row(for message: FullMessage) -> TimelineRowView? {
    row(.message(message.id))
  }

  /// The id of the row a view shows, while it is placed.
  func id(of row: TimelineRowView) -> ChatRowID? {
    list.layout.placements.first { list.view(for: $0.id) === row }?.id
  }

  /// The message the list's snapshot puts on a row, to check what the row view draws against.
  func snapshotMessage(_ id: ChatRowID) -> FullMessage? {
    model.rowFeed.snapshot?.row(for: id)?.content.message
  }

  // MARK: - Updates

  @discardableResult
  func addMessage(id: Int64, nextDay: Bool = false, text: String? = nil) throws -> FullMessage {
    var value = try #require(newestMessage)
    value.message.globalId = (value.message.globalId ?? 0) + id * 1_000
    value.message.messageId = id
    value.message.date = value.message.date.addingTimeInterval(nextDay ? 86_400 : 1)
    value.message.text = text ?? "New message while holding the menu: \(id)"
    value.reactions = []
    publisher.publisher.send(.add(.init(messages: [value], peer: peer)))
    return value
  }

  func update(_ message: FullMessage, animated: Bool = true) {
    publisher.publisher.send(.update(.init(message: message, animated: animated, peer: peer)))
  }

  func delete(_ message: FullMessage) {
    publisher.publisher.send(.delete(.init(messageIds: [message.message.messageId], peer: peer)))
  }

  // MARK: - Scrolling and the compose area

  /// Pins the list to the newest row, at once.
  func scrollToLatest() {
    list.apply(TimelineTransaction(scroll: .latest))
    view.layoutIfNeeded()
  }

  /// Moves the content by `distance` at once (positive: towards older rows).
  func scroll(by distance: CGFloat) {
    list.apply(TimelineTransaction(scroll: .by(distance)))
    view.layoutIfNeeded()
  }

  /// Puts a row in the middle of the usable area, at once.
  func center(_ id: ChatRowID) {
    list.apply(TimelineTransaction(scroll: .to(id, .center)))
    view.layoutIfNeeded()
  }

  /// The compose area as the container reports it: the keyboard plus the composer.
  func composeArea(_ height: CGFloat) {
    view.composeAreaDidChange(bottomInset: height, timing: .none, isInteractive: false)
    view.layoutIfNeeded()
  }

  /// The row the list keeps in place while it is not pinned (its lowest visible row) and its top.
  var readingPlace: (id: ChatRowID, top: CGFloat)? {
    if case let .row(id, top) = list.layout.position { (id, top) } else { nil }
  }

  /// A row's top below the viewport's top edge, as the list places it.
  func top(of id: ChatRowID) -> CGFloat? {
    list.layout.placement(for: id)?.y
  }

  /// The row's height on screen right now: from its presented top to the next row's (or the usable bottom),
  /// so it follows the row's growth whichever side of it moves.
  func presentedHeight(of id: ChatRowID) -> CGFloat? {
    guard let top = list.presentedFrame(for: id)?.minY else { return nil }
    let placements = list.layout.placements
    if let index = placements.firstIndex(where: { $0.id == id }), index + 1 < placements.count,
       let next = list.presentedFrame(for: placements[index + 1].id)?.minY
    {
      return next - top
    }
    return list.layout.viewport.usableBottom - top
  }

  /// Puts each message row in the middle of the list in turn and hands over its view.
  func eachRow(_ body: (TimelineRowView) async throws -> Void) async throws {
    for id in messageRowIDs {
      center(id)
      try await Task.sleep(for: .milliseconds(80))
      guard let row = row(id), row.message != nil else { continue }
      try await body(row)
    }
  }

  // MARK: - UIKit's message menu

  var menuInteraction: UIContextMenuInteraction? {
    list.interactions.compactMap { $0 as? UIContextMenuInteraction }.first
  }

  var menu: TimelineMessageMenu? {
    menuInteraction?.delegate as? TimelineMessageMenu
  }

  /// The usable area, between the insets, in the list's coordinates. Only rows here take a hold.
  var usableRect: CGRect {
    let viewport = list.layout.viewport
    return CGRect(x: 0, y: viewport.usableTop, width: list.bounds.width, height: viewport.usableHeight)
  }

  /// The part of the row's bubble in the usable area, in the list's coordinates (null when none is).
  func shownBubble(_ row: TimelineRowView) -> CGRect {
    let bubble: UIView = row.shownMessageView?.bubbleContentView ?? row.shownLegacyView?.bubbleView ?? row
    return bubble.convert(bubble.bounds, to: list).intersection(usableRect)
  }

  /// Where a hold on the row's bubble lands, in the list: the middle of the part of the bubble on screen.
  func menuPoint(_ row: TimelineRowView) -> CGPoint {
    let shown = shownBubble(row)
    return CGPoint(x: shown.midX, y: shown.midY)
  }

  /// The lowest row whose bubble shows in the usable area (the newest message while the list is pinned).
  func lowestBubbleRow() throws -> TimelineRowView {
    try #require(visibleCells.last { row in
      let shown = shownBubble(row)
      return !shown.isNull && shown.height > 8
    })
  }

  /// The configuration UIKit asks the menu for when a hold lands at `point` (the row's bubble by default).
  func menuConfiguration(_ row: TimelineRowView, at point: CGPoint? = nil) -> UIContextMenuConfiguration? {
    guard let interaction = menuInteraction, let menu else { return nil }
    return menu.contextMenuInteraction(interaction, configurationForMenuAtLocation: point ?? menuPoint(row))
  }

  func highlightPreview(_ configuration: UIContextMenuConfiguration) -> UITargetedPreview? {
    guard let interaction = menuInteraction, let menu else { return nil }
    return menu.contextMenuInteraction(
      interaction, configuration: configuration, highlightPreviewForItemWithIdentifier: NSString(string: "")
    )
  }

  func dismissalPreview(_ configuration: UIContextMenuConfiguration) -> UITargetedPreview? {
    guard let interaction = menuInteraction, let menu else { return nil }
    return menu.contextMenuInteraction(
      interaction, configuration: configuration, dismissalPreviewForItemWithIdentifier: NSString(string: "")
    )
  }

  func displayMenu(_ configuration: UIContextMenuConfiguration, animator: (any UIContextMenuInteractionAnimating)? = nil) {
    guard let interaction = menuInteraction, let menu else { return }
    menu.contextMenuInteraction(interaction, willDisplayMenuFor: configuration, animator: animator)
  }

  /// Opens UIKit's menu on a row the way UIKit drives its delegate: the configuration, the lift, the display.
  func beginMenu(_ row: TimelineRowView) throws -> UIContextMenuConfiguration {
    let configuration = try #require(menuConfiguration(row))
    _ = highlightPreview(configuration)
    displayMenu(configuration)
    return configuration
  }

  func endMenu(_ configuration: UIContextMenuConfiguration, animator: (any UIContextMenuInteractionAnimating)?) {
    guard let interaction = menuInteraction, let menu else { return }
    menu.contextMenuInteraction(interaction, willEndFor: configuration, animator: animator)
  }
}

extension TimelineRowView {
  /// The message the row's view draws, by the production view or the older one.
  var message: FullMessage? {
    shownMessageView?.content?.message ?? shownLegacyView?.fullMessage
  }

  var nextMessageView: MessageView? { shownMessageView }

  var showsNextMessageView: Bool { shownMessageView != nil }
}

/// UIKit's menu animator, run by hand.
@MainActor final class TimelineTestMenuAnimator: NSObject, UIContextMenuInteractionAnimating {
  var previewViewController: UIViewController? { nil }
  private var animations: [() -> Void] = []
  private var completions: [() -> Void] = []
  func addAnimations(_ animations: @escaping () -> Void) { self.animations.append(animations) }
  func addCompletion(_ completion: @escaping () -> Void) { completions.append(completion) }
  func animate() { animations.forEach { $0() } }
  func complete() { completions.forEach { $0() } }
}

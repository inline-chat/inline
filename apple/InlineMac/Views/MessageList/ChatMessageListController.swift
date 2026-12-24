import AppKit
import InlineKit
import TextProcessing

/// The compose/route boundary of the message list.
@MainActor
protocol ChatMessageListController: NSViewController {
  var viewModel: MessagesProgressiveViewModel { get }
  var highestPositiveMessageId: Int64? { get }
  var onMessageSelectionChange: ((MessageListSelectionUpdate) -> Void)? { get set }
  var isMessageSelectionActive: Bool { get }
  var selectedMessagesInLoadedOrder: [FullMessage] { get }
  /// Where the list's rows are, for selecting by dragging and the selection keys.
  var messageSelectionRows: any MessageListRowGeometry { get }
  var messageSelectionInset: CGFloat? { get set }
  var messageColumnGuide: NSLayoutGuide { get }
  func setMaximumContentWidth(_ width: CGFloat?)
  /// Keeps messages and the pinned header clear of a bar floating under the toolbar.
  func setTopOverlayHeight(_ height: CGFloat)
  func canSelectMessage(atRow row: Int) -> Bool
  func isMessageSelected(atRow row: Int) -> Bool
  /// The selection identity of a selectable row; nil for dates, service messages and the like.
  func messageSelectionStableId(atRow row: Int) -> Int64?
  func messageSelectionRow(forStableId stableId: Int64) -> Int?
  var selectedMessageStableIds: Set<Int64> { get }
  /// Replaces the whole selection; unselectable or unloaded ids are dropped.
  func setSelectedMessageStableIds(_ stableIds: Set<Int64>)
  @discardableResult func beginMessageSelection(atRow row: Int) -> Bool
  @discardableResult func toggleMessageSelection(atRow row: Int) -> Bool
  @discardableResult func extendMessageSelection(toRow row: Int) -> Bool
  @discardableResult func selectAllMessages() -> Bool
  @discardableResult func clearMessageSelection() -> Bool
  func updateInsetForCompose(_ height: CGFloat, animate: Bool)
  /// The composer's height on screen changed (each frame of its own height animation).
  func composerHeightDidChange(_ height: CGFloat)
  /// The reader typed (not a draft loading), before the composer's height follows: a held opening place is let go.
  func readerUsedComposer()
  /// The composer is sending a message typed as `text`: the list starts the sent message's arrival there. `ghost`, a
  /// picture of that text (`text.frame`), stands in for it in `composer` until the message shows. True when the list
  /// takes the send: the composer then keeps its height until the list calls `land` (in the frame the message shows,
  /// or after a moment if it does not), which changes it on `SendMotion`.
  func prepareOutgoingArrival(
    text: OutgoingTextGeometry, ghost: NSImage?, over composer: NSView?, land: @escaping @MainActor () -> Void
  ) -> Bool
  /// A whole message as copy blocks, keeping rich structure when it is on screen.
  func clipboardBlocks(for message: FullMessage) -> [MessageClipboardDocument.Block]
  func collapseHistory(maxID: Int64?) async throws
  func setCollapsedMaxId(_ collapsedMaxId: Int64?)
  func dispose()
}

extension ChatMessageListController {
  func updateInsetForCompose(_ height: CGFloat) {
    updateInsetForCompose(height, animate: true)
  }

  /// The composer's height on screen changed (each frame of its own height animation). A list that follows it frame by
  /// frame (the timeline list) overrides this.
  func composerHeightDidChange(_ height: CGFloat) {}

  func readerUsedComposer() {}

  func prepareOutgoingArrival(
    text: OutgoingTextGeometry, ghost: NSImage?, over composer: NSView?, land: @escaping @MainActor () -> Void
  ) -> Bool { false }
}

extension MessageListAppKit: ChatMessageListController {}

/// The motion of a send: the composer's height, the list making room and the message arriving move on it together,
/// from the same frame. A cubic fit of the list's standard spring (within 2.8 pt over a 120 pt move), so a send moves
/// like the list's other changes and AppKit's animation groups can run it too.
enum SendMotion {
  static let duration: CGFloat = 0.3832
  static let controlPoints: (Float, Float, Float, Float) = (0.3, 0.51, 0.055, 1)
  static var timingFunction: CAMediaTimingFunction {
    let (c1x, c1y, c2x, c2y) = controlPoints
    return CAMediaTimingFunction(controlPoints: c1x, c1y, c2x, c2y)
  }
}

/// Where a message's text was in the composer as it was sent, in window coordinates: its lines' box, where its glyphs
/// start and its last baseline (the sent message's text lands on them).
struct OutgoingTextGeometry {
  var frame: NSRect
  var leading: CGFloat
  var lastBaseline: CGFloat
}

import InlineIOSUI
import InlineKit
import UIKit

/// What `ChatContainerView` asks of its message list. The container owns the composer, the
/// pinned header and the floating buttons once; the list is `MessagesCollectionView` or, behind
/// its switch, `TimelineMessagesView`.
@MainActor
protocol ChatMessageListHosting: UIView {
  var highestPositiveMessageId: Int64? { get }
  var isContextMenuInteractionActive: Bool { get }
  var isReactionPickerPresented: Bool { get }
  /// Something hides the whole list, such as the matches of a search: nothing in it is seen, so nothing is
  /// read. What it shows is read once it is uncovered.
  var isCovered: Bool { get set }

  func updatePinnedHeaderHeight(_ height: CGFloat)
  func scrollToMessageWhenAvailable(_ messageID: Int64, requiresExactMessage: Bool)
  /// Scrolls to `messageID` for the reaction button: the landing also marks the message's newest reaction.
  func jumpToReaction(on messageID: Int64)
  func cancelPendingMessageFocus()
  func setInitialComposeHeight(_ height: CGFloat)
  func collapseHistory(maxID: Int64?) async throws
  func setComposeBottomOffset(_ offset: CGFloat)
  func setCollapsedMaxId(_ collapsedMaxId: Int64?)
  func applyTheme(_ theme: IOSThemeSnapshot)
  func scrollToBottom()
  func setUnreadState(_ state: ChatActivityNavigator.State)
  func updateComposeInset(composeHeight: CGFloat, animation: ComposeHeightChangeAnimation)
  func deferComposeInsetForPendingSendAnimation(composeHeight: CGFloat)
  func cancelContextMenuKeyboardRestoration()
  func preserveContextMenuViewportForKeyboardRestoration()

  /// The compose area's top moved: the keyboard, a drag of it, the composer's height, or a
  /// layout pass. `bottomInset` is the distance from the container's bottom to the compose
  /// area's top; the list moves with `timing` in this call. Lists that follow the keyboard
  /// themselves ignore it.
  func composeAreaDidChange(bottomInset: CGFloat, timing: TimelineTiming, isInteractive: Bool)
}

/// The scroll-to-bottom button's state, as either list reports it.
struct ChatScrollAffordanceState: Equatable {
  var isVisible = false
  /// Unread messages below the reader; see `ChatUnreadBadgeCount`.
  var unreadCount = 0
}

/// The collection view lets the composer prepare a flight at the bottom (within 44 pt), or when empty.
extension MessagesCollectionView: SendMessageAnimationListGate {
  var acceptsSendAnimation: Bool { itemsEmpty || shouldScrollToBottom }
}

/// A message list that opens the chat's media gallery: every photo and video of the chat, paged from
/// cache and server. Media views inside a row find it among their superviews.
@MainActor
protocol ChatMediaGalleryPresenting: UIView {
  /// Opens the gallery at `message`. False when it can't open now.
  func presentMediaGallery(for message: FullMessage, sourceImage: UIImage?) -> Bool

  /// The part of the list between the navigation bar and the composer or keyboard, in the list's
  /// own coordinates: where a video counts as seen. Empty in a preview, where nothing plays.
  var mediaViewport: CGRect { get }
}

extension MessagesCollectionView: ChatMediaGalleryPresenting {}

extension ChatMessageListHosting {
  func scrollToMessageWhenAvailable(_ messageID: Int64) {
    scrollToMessageWhenAvailable(messageID, requiresExactMessage: false)
  }
}

/// The current list follows the keyboard from its own notifications.
extension MessagesCollectionView: ChatMessageListHosting {
  func composeAreaDidChange(bottomInset _: CGFloat, timing _: TimelineTiming, isInteractive _: Bool) {}
}

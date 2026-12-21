import InlineKit
import UIKit

/// The scroll-to-bottom button's state, as the list reports it.
struct ChatScrollAffordanceState: Equatable {
  var isVisible = false
  /// Unread messages below the reader; see `ChatUnreadBadgeCount`.
  var unreadCount = 0
}

/// A message list that opens the chat's media gallery: every photo and video of the chat, paged from
/// cache and server. Media views inside a row find it among their superviews.
@MainActor
protocol ChatMediaGalleryPresenting: UIView {
  /// Opens the gallery at `message`. False when it can't open now.
  func presentMediaGallery(for message: FullMessage, sourceImage: UIImage?) -> Bool
}

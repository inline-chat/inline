import Auth
import Foundation

/// The one destructive way out of a thread: its creator deletes it, anyone
/// else in a private space thread leaves it.
public enum ChatDestructiveAction: Equatable, Sendable {
  case delete
  case leave

  public var title: String {
    switch self {
    case .delete:
      String(localized: "Delete Chat")
    case .leave:
      String(localized: "Leave Chat")
    }
  }

  public var shortTitle: String {
    switch self {
    case .delete:
      String(localized: "Delete")
    case .leave:
      String(localized: "Leave")
    }
  }

  public var systemImage: String {
    switch self {
    case .delete:
      "trash"
    case .leave:
      "rectangle.portrait.and.arrow.right"
    }
  }

  public var loadingTitle: String {
    switch self {
    case .delete:
      String(localized: "Deleting chat...")
    case .leave:
      String(localized: "Leaving chat...")
    }
  }

  public var successTitle: String {
    switch self {
    case .delete:
      String(localized: "Chat deleted")
    case .leave:
      String(localized: "Left chat")
    }
  }

  public var failureTitle: String {
    switch self {
    case .delete:
      String(localized: "Failed to delete chat")
    case .leave:
      String(localized: "Failed to leave chat")
    }
  }

  public func confirmationTitle(chatTitle: String) -> String {
    switch self {
    case .delete:
      String(localized: "Delete “\(chatTitle)” for everyone?")
    case .leave:
      title
    }
  }

  /// The app doesn't always know whether the thread has reply threads, so deleting says the same for every thread.
  public func confirmationMessage(chatTitle: String) -> String {
    switch self {
    case .delete:
      String(localized: "All its messages and any reply threads are deleted. This can’t be undone.")
    case .leave:
      String(localized: "Leave \"\(chatTitle)\"? This removes it from your chat list.")
    }
  }
}

public enum ChatDestructiveActionResolver {
  public static func action(
    peer: Peer,
    chat: Chat?,
    currentUserId: Int64? = Auth.shared.getCurrentUserId()
  ) -> ChatDestructiveAction? {
    guard let chat else { return nil }
    return action(
      peer: peer,
      chatType: chat.type,
      chatCreatedBy: chat.createdBy,
      chatSpaceId: chat.spaceId,
      chatIsPublic: chat.isPublic,
      currentUserId: currentUserId
    )
  }

  public static func action(
    peer: Peer,
    chatType: ChatType?,
    chatCreatedBy: Int64?,
    chatSpaceId: Int64?,
    chatIsPublic: Bool?,
    currentUserId: Int64? = Auth.shared.getCurrentUserId()
  ) -> ChatDestructiveAction? {
    guard peer.isThread, chatType == .thread else { return nil }

    guard let currentUserId else {
      return nil
    }

    if chatCreatedBy == nil || chatCreatedBy == currentUserId {
      return .delete
    }

    guard chatSpaceId != nil, chatIsPublic == false else {
      return nil
    }

    return .leave
  }
}

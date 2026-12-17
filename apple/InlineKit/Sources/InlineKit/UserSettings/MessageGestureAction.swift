import Foundation

public enum MessageGestureAction: String, CaseIterable, Identifiable, Codable, Sendable {
  case none
  case toggleAck
  case reply
  case toggleHeart
  case toggleThumbsUp
  case reactionsMenu

  public static let defaultDoubleClick: Self = .toggleAck
  public static let defaultHold: Self = .reactionsMenu

  public var id: String { rawValue }

  public var title: String {
    switch self {
    case .none:
      return String(localized: "Nothing")
    case .toggleAck:
      return String(localized: "Toggle Ack")
    case .reply:
      return String(localized: "Reply")
    case .toggleHeart:
      return String(localized: "Toggle heart")
    case .toggleThumbsUp:
      return String(localized: "Toggle thumbs up")
    case .reactionsMenu:
      return String(localized: "Reactions menu")
    }
  }

  public var reactionEmoji: String? {
    let emoji: String? = switch self {
    case .toggleAck:
      nil
    case .toggleHeart:
      "❤️"
    case .toggleThumbsUp:
      "👍"
    case .none, .reply, .reactionsMenu:
      nil
    }

    return emoji
  }
}

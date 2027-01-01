import Combine
import Foundation
import InlineProtocol

// FIXME: need @unchecked Sendable for usage in transaction
public class NotificationSettingsManager: ObservableObject, Codable, @unchecked Sendable {
  @Published public var mode: NotificationMode
  @Published public var silent: Bool
  @Published public var disableDmNotifications: Bool
  /// Notify when someone reacts to the user's message. Off by default.
  @Published public var reactions: Bool
  /// Zen: quiet until this time. Ask `QuietMonitor` whether it is quiet now.
  @Published public var quietUntil: Date?
  /// Nil until the user sets quiet hours.
  @Published public var quietHours: QuietHours?

  init() {
    mode = .all
    silent = false
    disableDmNotifications = false
    reactions = false
  }

  // MARK: - Codable

  // Kept for caches and queued transactions written by earlier versions.
  private enum CodingKeys: String, CodingKey {
    case mode, silent, disableDmNotifications, reactions
  }

  public required init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)

    let decodedMode = try container.decode(NotificationMode.self, forKey: .mode)
    let decodedDisable = try container.decode(Bool.self, forKey: .disableDmNotifications)
    let mode = NotificationSettingsCompat.mode(from: decodedMode, disableDmNotifications: decodedDisable)
    self.mode = mode
    silent = try container.decode(Bool.self, forKey: .silent)
    disableDmNotifications = mode == .onlyMentions
    reactions = try container.decodeIfPresent(Bool.self, forKey: .reactions) ?? false
  }

  public func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)

    try container.encode(mode, forKey: .mode)
    try container.encode(silent, forKey: .silent)
    try container.encode(mode == .onlyMentions, forKey: .disableDmNotifications)
    try container.encode(reactions, forKey: .reactions)
  }
}

// MARK: - Types

public enum NotificationMode: String, Codable, Sendable {
  case all
  case none
  case mentions
  case importantOnly
  case onlyMentions
}

import Foundation
import GRDB
import InlineProtocol
import Logger
import RealtimeV2

public struct UpdateUserSettingsTransaction: Transaction2 {
  // Properties
  public var method: InlineProtocol.Method = .updateUserSettings
  public var context: Context
  public var type: TransactionKindType = .mutation()

  public struct Context: Sendable, Codable {
    /// Only the sections and fields to change; the server keeps everything else.
    public var userSettings: InlineProtocol.UserSettings

    enum CodingKeys: String, CodingKey {
      case userSettings
      // Written by earlier versions, which sent whole sections.
      case notificationSettings
      case privacySettings
      case composeSettings
      case messageGestureSettings
    }

    public init(userSettings: InlineProtocol.UserSettings) {
      self.userSettings = userSettings
    }

    public init(from decoder: Decoder) throws {
      let container = try decoder.container(keyedBy: CodingKeys.self)
      if let data = try container.decodeIfPresent(Data.self, forKey: .userSettings) {
        userSettings = try InlineProtocol.UserSettings(serializedBytes: data)
        return
      }

      let notification = try container.decode(NotificationSettingsManager.self, forKey: .notificationSettings)
      let privacy = try container.decodeIfPresent(PrivacySettingsManager.self, forKey: .privacySettings)
      let compose = try container.decodeIfPresent(ComposeSettingsManager.self, forKey: .composeSettings)
      let gestures = try container.decodeIfPresent(MessageGestureValues.self, forKey: .messageGestureSettings)
      userSettings = .with {
        $0.notificationSettings = .with {
          $0.mode = NotificationSettingsCompat.protocolMode(from: notification.mode)
          $0.silent = notification.silent
          $0.disableDmNotifications = notification.mode == .onlyMentions
        }
        if let privacy { $0.privacySettings = privacy.toProtocol() }
        if let compose { $0.composeSettings = compose.toProtocol() }
        if let gestures { $0.messageGestureSettings = gestures.toProtocol() }
      }
    }

    public func encode(to encoder: Encoder) throws {
      var container = encoder.container(keyedBy: CodingKeys.self)
      try container.encode(try userSettings.serializedData(), forKey: .userSettings)
    }
  }

  enum CodingKeys: String, CodingKey {
    case context
  }

  // Private
  private var log = Log.scoped("Transactions/UpdateUserSettings")

  public init(userSettings: InlineProtocol.UserSettings) {
    context = Context(userSettings: userSettings)
  }

  public func input(from context: Context) -> InlineProtocol.RpcCall.OneOf_Input? {
    .updateUserSettings(.with {
      $0.userSettings = context.userSettings
    })
  }

  /// Global settings edits must not overtake an already dispatched edit. The
  /// transaction owner scopes this fixed lane to the authenticated account.
  public var executionKey: TransactionExecutionKey? {
    TransactionExecutionKey(namespace: "user-settings", value: "global")
  }

  // MARK: - Transaction Methods

  public func apply(_ rpcResult: RpcResult.OneOf_Result?) async throws(TransactionExecutionError) {
    guard case let .updateUserSettings(result) = rpcResult else {
      throw TransactionExecutionError.invalid
    }

    log.trace("updateUserSettings result: \(result)")

    await Api.realtime.applyUpdatesAndWait(result.updates)
  }
}

// Helper

public extension Transaction2 where Self == UpdateUserSettingsTransaction {
  static func updateUserSettings(_ userSettings: InlineProtocol.UserSettings) -> UpdateUserSettingsTransaction {
    UpdateUserSettingsTransaction(userSettings: userSettings)
  }
}

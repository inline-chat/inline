import AppIntents
@preconcurrency import UserNotifications

public enum InlineSiriNotification {
  /// Tells Siri which message a notification is about. The notification stores the calling bundle's
  /// ID with it, so the notification extension has to link this module; it must not link InlineKit.
  public static func setMessage(
    accountID: Int64,
    chatID: Int64,
    messageID: Int64,
    on content: UNMutableNotificationContent
  ) {
    #if compiler(>=6.4)
    guard #available(iOS 27.0, macOS 27.0, *) else { return }
    let id = InlineIntentMessageID(chat: .init(accountID: accountID, chatID: chatID), messageID: messageID)
    content.appEntityIdentifiers = [EntityIdentifier(for: InlineSiriMessageEntity.self, identifier: id.rawValue)]
    #endif
  }
}

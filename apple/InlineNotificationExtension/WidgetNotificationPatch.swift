import Foundation
import InlineNotificationFence
import InlineSharedSnapshot
import UserNotifications

/// Keeps the Home Screen widgets current while the app is suspended: each decrypted message
/// moves its chat to the top of the widget snapshot, and reads from other devices clear unread.
/// The app replaces the patched snapshot with a full one the next time it runs.
enum WidgetNotificationPatch {
  static func apply(message: WidgetIncomingMessage?, syncOps: NotificationSyncOps?) {
    guard message != nil || syncOps?.reads.isEmpty == false,
          let store = SharedSnapshotStore.appGroup()
    else { return }

    let changed = (try? store.update(WidgetChatsSnapshot.self) { snapshot in
      var changed = syncOps.map { snapshot.applyReads($0) } ?? false
      if var message {
        if message.deepLink == nil {
          message.deepLink = deepLink(for: message, in: snapshot)
        }
        changed = snapshot.applyIncomingMessage(message) || changed
      }
      return changed
    }) ?? false
    if changed { WidgetSnapshotReloads.reloadAll() }
  }

  /// A message notification as the extension decrypted it; nil for alerts and placeholders.
  static func incomingMessage(content: UNNotificationContent) -> WidgetIncomingMessage? {
    let userInfo = content.userInfo
    guard let chatID = WidgetIncomingMessage.chatID(fromThreadIdentifier: userInfo["threadId"] as? String),
          let messageID = int64(userInfo["messageId"]),
          let sender = userInfo["sender"] as? [String: Any]
    else { return nil }

    let isThread = (userInfo["isThread"] as? Bool) ?? false
    let senderName = (sender["displayName"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
    var text = content.body
    // Thread alerts read "Sender: text"; the widget shows the sender on its own.
    if isThread, let senderName, !senderName.isEmpty, text.hasPrefix("\(senderName): ") {
      text = String(text.dropFirst(senderName.count + 2))
    }
    let shortSender = senderName?.split(separator: " ").first.map(String.init) ?? senderName

    return WidgetIncomingMessage(
      chatID: chatID,
      messageID: messageID,
      isThread: isThread,
      senderID: int64(sender["id"]),
      senderName: shortSender,
      chatTitle: isThread ? content.title : (senderName ?? content.title),
      text: text,
      threadEmoji: userInfo["threadEmoji"] as? String,
      date: Date(),
      deepLink: nil
    )
  }

  /// A link for a chat the snapshot doesn't hold yet, in the scheme the app wrote its links with.
  private static func deepLink(for message: WidgetIncomingMessage, in snapshot: WidgetChatsSnapshot) -> String? {
    guard let scheme = snapshot.newThreadLink.flatMap(URL.init(string:))?.scheme else { return nil }
    if !message.isThread, let senderID = message.senderID {
      return "\(scheme)://user/\(senderID)"
    }
    return "\(scheme)://chat/\(message.chatID)"
  }

  private static func int64(_ value: Any?) -> Int64? {
    switch value {
    case let value as Int64: value
    case let value as Int: Int64(value)
    case let value as NSNumber: value.int64Value
    case let value as String: Int64(value)
    default: nil
    }
  }
}

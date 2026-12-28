/// These identifiers are persisted by Shortcuts and carried by delivered notifications. Keep the
/// version and namespaces stable.
package struct InlineIntentChatID: Equatable, Sendable {
  package let accountID: Int64
  package let chatID: Int64

  package var rawValue: String { "v1:\(accountID):\(chatID)" }

  package init(accountID: Int64, chatID: Int64) {
    self.accountID = accountID
    self.chatID = chatID
  }

  package init?(_ rawValue: String) {
    let parts = rawValue.split(separator: ":", omittingEmptySubsequences: false)
    guard parts.count == 3, parts[0] == "v1",
          let accountID = Int64(parts[1]), accountID > 0,
          let chatID = Int64(parts[2]), chatID > 0
    else { return nil }
    self.init(accountID: accountID, chatID: chatID)
  }
}

package struct InlineIntentMessageID: Equatable, Sendable {
  package let chat: InlineIntentChatID
  package let messageID: Int64
  package var rawValue: String { "m1:\(chat.accountID):\(chat.chatID):\(messageID)" }

  /// The identifier iOS gives the message's notification: the collapse ID the server puts on its
  /// push (`buildApnNotification`).
  package var pushNotificationIdentifier: String { "chat_\(chat.chatID):\(messageID)" }

  package init(chat: InlineIntentChatID, messageID: Int64) {
    self.chat = chat
    self.messageID = messageID
  }

  package init?(_ value: String) {
    let parts = value.split(separator: ":", omittingEmptySubsequences: false)
    guard parts.count == 4, parts[0] == "m1",
          let chat = InlineIntentChatID("v1:\(parts[1]):\(parts[2])"),
          let messageID = Int64(parts[3]), messageID > 0 else { return nil }
    self.init(chat: chat, messageID: messageID)
  }
}

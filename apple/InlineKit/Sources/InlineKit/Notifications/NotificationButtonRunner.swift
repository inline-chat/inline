import Auth
import Foundation
import InlineNotificationFence
import InlineProtocol
@preconcurrency import UserNotifications

/// Runs what was pressed or typed on a notification, without opening the chat: a bot's button, or
/// a reply on macOS. On a failure the person gets a notification that opens the chat instead.
public enum NotificationButtonRunner {
  public static let timeout: Duration = .seconds(20)
  public static let replyActionIdentifier = NotificationButtons.replyActionIdentifier

  /// The bot's action ID when `actionIdentifier` is one of its buttons.
  public static func buttonID(fromActionIdentifier actionIdentifier: String) -> String? {
    NotificationButtons.buttonID(fromActionIdentifier: actionIdentifier)
  }

  /// Registers the Reply category, keeping button categories delivered notifications use.
  public static func registerReplyCategory() async {
    await NotificationButtons.register([])
  }

  /// The message's buttons that can run from a notification, by the server's rules: callbacks
  /// without a confirm step, whose grant the viewer is known to hold.
  public static func buttons(
    for actions: InlineProtocol.MessageActions,
    satisfies: (InlineProtocol.AgentGrantRequirement) -> Bool
  ) -> [NotificationButton] {
    var buttons: [NotificationButton] = []
    for action in actions.rows.flatMap(\.actions) {
      guard buttons.count < NotificationButtons.maximumButtons else { break }
      guard case .callback = action.action, !action.hasConfirm else { continue }
      let id = action.actionID.trimmingCharacters(in: .whitespacesAndNewlines)
      let title = action.text.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !id.isEmpty, id.count <= NotificationButtons.maximumIDLength, !title.isEmpty,
            !buttons.contains(where: { $0.id == id })
      else { continue }
      guard action.requiredGrant == .none || satisfies(action.requiredGrant) else { continue }
      let style: NotificationButton.Style = switch action.style {
      case .primary: .primary
      case .destructive: .destructive
      case .default, .UNRECOGNIZED: .standard
      }
      buttons.append(NotificationButton(
        id: id,
        title: String(title.prefix(NotificationButtons.maximumTitleLength)),
        style: style
      ))
    }
    return buttons
  }

  /// Returns whether the server took the press; it checks the grant again. Opens the connection
  /// itself: a press can wake a suspended app that has none.
  public static func run(
    buttonID: String,
    target: MessageNotificationTarget,
    account: AuthAccountMutationToken,
    timeout: Duration = timeout
  ) async -> Bool {
    guard let messageID = target.messageID else { return false }
    do {
      return try await Api.realtime.withUserInitiatedConnection(accountToken: account, timeout: timeout) { realtime in
        guard let peer = await target.resolvePeer(fetchIfMissingFor: account) else { return false }
        let result = try await realtime.send(
          .invokeMessageAction(peerId: peer, messageId: messageID, actionId: buttonID),
          expectedAccount: account
        )
        guard case .invokeMessageAction? = result else { return false }
        return true
      }
    } catch {
      return false
    }
  }

  /// Sends a reply typed into a notification, as a reply to its message. It goes through the
  /// composer's queue: the chat shows it at once, it survives a restart, and a send the server
  /// refuses reports itself. Returns false only when nothing was queued.
  public static func sendReply(
    text: String,
    entities: MessageEntities?,
    target: MessageNotificationTarget,
    account: AuthAccountMutationToken
  ) async -> Bool {
    guard let peer = await target.resolvePeer(fetchIfMissingFor: account),
          let reply = replyTransaction(text: text, entities: entities, target: target, peer: peer),
          let messageID = reply.context.replyToMsgId,
          MessageNotificationAccount.isCurrent(account),
          await Api.realtime.sendQueuedIfAccepted(reply) != nil
    else { return false }
    // Answering a message means it was read, as when replying in the chat.
    UnreadManager.shared.readVisible(
      peerId: peer,
      chatId: reply.context.chatId,
      highestVisibleIncomingID: messageID
    )
    return true
  }

  /// Whether `userInfo` belongs to a `FailureNotice`. The app shows those whatever it has open.
  public static func isFailureNotice(_ userInfo: [AnyHashable: Any]) -> Bool {
    userInfo[failureNoticeKey] != nil
  }

  private static let failureNoticeKey = "unsentFromNotification"

  static func replyTransaction(
    text: String,
    entities: MessageEntities?,
    target: MessageNotificationTarget,
    peer: Peer
  ) -> SendMessageTransaction? {
    guard let chatID = target.chatID, let messageID = target.messageID else { return nil }
    return .sendMessage(text: text, peerId: peer, chatId: chatID, replyToMsgId: messageID, entities: entities)
  }

  /// What to show when a press or a reply didn't go through. Plain values, so it can cross into
  /// the task that sends it.
  public struct FailureNotice: Sendable {
    let title: String
    let subtitle: String
    let body: String
    let threadIdentifier: String
    let requestIdentifier: String
    /// Only the routing keys, as strings: enough to open the chat when tapped, plus the mark
    /// `isFailureNotice` reads.
    let userInfo: [String: String]

    public init(buttonID: String, original: UNNotificationContent, requestIdentifier: String) {
      let buttonTitle = NotificationButtons.buttons(userInfo: original.userInfo).first { $0.id == buttonID }?.title
      self.init(unsent: buttonTitle, original: original, requestIdentifier: requestIdentifier)
    }

    /// `unsent` is quoted in the notice, so a typed reply isn't lost with its notification.
    public init(unsent: String?, original: UNNotificationContent, requestIdentifier: String) {
      title = original.title
      subtitle = original.subtitle
      body = unsent.map { String(localized: "Couldn’t send “\($0)”. Open the chat to try again.") }
        ?? String(localized: "Couldn’t send your answer. Open the chat to try again.")
      threadIdentifier = original.threadIdentifier
      self.requestIdentifier = requestIdentifier + ".failed"
      var routing = [failureNoticeKey: "true"]
      for key in ["kind", "threadId", "chatId", "userId", "messageId", "isThread", "isReplyThread", "recipientUserId"] {
        guard let value = original.userInfo[key] else { continue }
        if let number = value as? NSNumber {
          routing[key] = CFGetTypeID(number) == CFBooleanGetTypeID() ? (number.boolValue ? "true" : "false") : number.stringValue
        } else if let string = value as? String {
          routing[key] = string
        }
      }
      userInfo = routing
    }
  }

  /// A new notification that says the press or reply didn't go through and opens the chat when
  /// tapped. The system already dismissed the one it came from.
  public static func notifyFailure(_ notice: FailureNotice) async {
    let content = UNMutableNotificationContent()
    content.title = notice.title
    content.subtitle = notice.subtitle
    content.body = notice.body
    content.userInfo = notice.userInfo
    content.threadIdentifier = notice.threadIdentifier
    let request = UNNotificationRequest(identifier: notice.requestIdentifier, content: content, trigger: nil)
    try? await UNUserNotificationCenter.current().add(request)
  }
}

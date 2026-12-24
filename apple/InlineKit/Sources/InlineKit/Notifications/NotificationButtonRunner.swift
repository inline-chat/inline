import Auth
import Foundation
import InlineNotificationFence
import InlineProtocol
import RealtimeV2
import Synchronization
@preconcurrency import UserNotifications

/// Runs what was pressed or typed on a notification, without opening the chat: a bot's button, or
/// a reply on macOS. What came of it, a failure or the bot's answer, arrives as a new notification
/// that opens the chat.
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

  public enum PressResult: Equatable, Sendable {
    /// The bot got the press and answers it under this interaction.
    case sent(interactionID: Int64)
    case notSent
    /// The press left, but nothing came back: the bot may have it.
    case unknown
  }

  /// Presses a bot's button, then tells the person what came of it, as the chat would: the bot's
  /// own words, its link, or that the press didn't go through.
  @MainActor public static func press(
    buttonID: String,
    target: MessageNotificationTarget,
    account: AuthAccountMutationToken,
    notice: Notice,
    openURL: @escaping @MainActor (BotResponseOpenURL, _ pressedAt: Date) -> Void
  ) async {
    let pressedAt = Date()
    switch await run(buttonID: buttonID, target: target, account: account) {
    case .notSent:
      await post(notice)
    case .unknown:
      await post(notice.saying(String(localized: "Your answer may not have been sent. Open the chat to check.")))
    case let .sent(interactionID):
      let window = MessageActionInteractionState.notificationAnswerWindow
      MessageActionInteractionState.shared.expectControlAnswer(interactionID, pressedAt: pressedAt, within: window, openURL: { open in
        guard MessageNotificationAccount.isCurrent(account) else { return }
        Task {
          // What the chat would say in the app, the person reads here.
          switch await BotResponseURLResolver.decide(open, pressedAt: pressedAt) {
          case .open, .confirm:
            openURL(open, pressedAt)
          case let .unreachable(alert):
            await post(notice.saying(alert.notificationText))
          case .expired:
            await post(notice.saying(String(localized: "The link took too long to arrive. Try again.")))
          }
        }
      }) { toast, alert in
        guard MessageNotificationAccount.isCurrent(account),
              let answer = toast ?? alert?.notificationText
        else { return }
        Task { await post(notice.saying(answer)) }
      }
    }
  }

  /// The server checks the grant again. Opens the connection itself: a press can wake a suspended
  /// app that has none.
  public static func run(
    buttonID: String,
    target: MessageNotificationTarget,
    account: AuthAccountMutationToken,
    timeout: Duration = timeout
  ) async -> PressResult {
    guard let messageID = target.messageID else { return .notSent }
    let left = Mutex(false)
    do {
      return try await Api.realtime.withUserInitiatedConnection(accountToken: account, timeout: timeout) { realtime in
        guard let peer = await target.resolvePeer(fetchIfMissingFor: account) else { return .notSent }
        left.withLock { $0 = true }
        let result = try await realtime.send(
          .invokeMessageAction(peerId: peer, messageId: messageID, actionId: buttonID),
          expectedAccount: account
        )
        guard case let .invokeMessageAction(response)? = result else { return .unknown }
        return pressResult(interactionID: response.interactionID)
      }
    } catch {
      return pressResult(after: error, left: left.withLock { $0 })
    }
  }

  /// Zero is an interaction nobody will answer: the bot is no longer in the chat.
  static func pressResult(interactionID: Int64) -> PressResult {
    interactionID > 0 ? .sent(interactionID: interactionID) : .notSent
  }

  /// `left` is whether the press was on its way when `error` came. The server doesn't recognize a
  /// repeated press, so an unknown one must not read as unsent.
  static func pressResult(after error: any Error, left: Bool) -> PressResult {
    switch error {
    case TransactionError2.rpcError, TransactionError2.rejectedBeforeExecution: .notSent
    default: left ? .unknown : .notSent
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

  /// Whether `userInfo` belongs to a `Notice`. The app shows those whatever it has open.
  public static func isNotice(_ userInfo: [AnyHashable: Any]) -> Bool {
    userInfo[noticeKey] != nil
  }

  /// The text of a reply that couldn't be sent, when `userInfo` belongs to its `Notice`. Tapping
  /// the notice puts it back in the chat's compose field.
  public static func unsentReply(in userInfo: [AnyHashable: Any]) -> String? {
    userInfo[unsentReplyKey] as? String
  }

  private static let noticeKey = "notificationNotice"
  private static let unsentReplyKey = "unsentReply"

  static func replyTransaction(
    text: String,
    entities: MessageEntities?,
    target: MessageNotificationTarget,
    peer: Peer
  ) -> SendMessageTransaction? {
    guard let chatID = target.chatID, let messageID = target.messageID else { return nil }
    return .sendMessage(text: text, peerId: peer, chatId: chatID, replyToMsgId: messageID, entities: entities)
  }

  /// What to show after a press or a reply, by default that it didn't go through. Plain values, so
  /// it can cross into the task that sends it.
  public struct Notice: Sendable {
    let title: String
    let subtitle: String
    private(set) var body: String
    let threadIdentifier: String
    let requestIdentifier: String
    /// Only the routing keys, as strings: enough to open the chat when tapped, plus the mark
    /// `isNotice` reads. Without the message, so reading the chat elsewhere doesn't take away the
    /// only copy of an unsent reply, which `unsentReply(in:)` reads.
    private(set) var userInfo: [String: String]

    public init(buttonID: String, original: UNNotificationContent, requestIdentifier: String) {
      let buttonTitle = NotificationButtons.buttons(userInfo: original.userInfo).first { $0.id == buttonID }?.title
      self.init(quoting: buttonTitle, original: original, requestIdentifier: requestIdentifier)
    }

    /// Quotes the reply and keeps it whole, so it isn't lost with its notification.
    public init(unsent text: String, original: UNNotificationContent, requestIdentifier: String) {
      self.init(quoting: text, original: original, requestIdentifier: requestIdentifier)
      userInfo[unsentReplyKey] = text
    }

    private init(quoting unsent: String?, original: UNNotificationContent, requestIdentifier: String) {
      title = original.title
      subtitle = original.subtitle
      body = unsent.map { String(localized: "Couldn’t send “\($0)”. Open the chat to try again.") }
        ?? String(localized: "Couldn’t send your answer. Open the chat to try again.")
      threadIdentifier = original.threadIdentifier
      self.requestIdentifier = requestIdentifier + ".notice"
      var routing = [noticeKey: "true"]
      for key in ["kind", "threadId", "chatId", "userId", "isThread", "isReplyThread", "recipientUserId"] {
        guard let value = original.userInfo[key] else { continue }
        if let number = value as? NSNumber {
          routing[key] = CFGetTypeID(number) == CFBooleanGetTypeID() ? (number.boolValue ? "true" : "false") : number.stringValue
        } else if let string = value as? String {
          routing[key] = string
        }
      }
      userInfo = routing
    }

    func saying(_ body: String) -> Self {
      var notice = self
      notice.body = body
      return notice
    }
  }

  /// A new notification that opens the chat when tapped. The system already dismissed the one the
  /// press or reply came from.
  public static func post(_ notice: Notice) async {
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

private extension MessageActionAlertContent {
  var notificationText: String {
    [title, text.isEmpty ? nil : text].compactMap(\.self).joined(separator: "\n")
  }
}

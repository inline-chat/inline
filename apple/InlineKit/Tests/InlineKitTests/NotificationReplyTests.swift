import Foundation
import InlineProtocol
import RealtimeV2
import Testing
@preconcurrency import UserNotifications

@testable import InlineKit

@Suite("Replying and pressing buttons on a notification")
struct NotificationReplyTests {
  @Test("a reply goes to the notification's chat, as a reply to its message")
  func repliesInPlace() throws {
    let entities = MessageEntities.with { $0.entities = [.with { $0.type = .bold; $0.length = 3 }] }
    let thread = try #require(MessageNotificationTarget(userInfo: [
      "userId": Int64(42), "isThread": true, "threadId": Int64(19), "chatId": "19", "messageId": "456",
    ]))
    let inThread = try #require(NotificationButtonRunner.replyTransaction(
      text: "yes", entities: entities, target: thread, peer: .thread(id: 19)
    )).context
    #expect(inThread.text == "yes")
    #expect(inThread.entities == entities)
    #expect(inThread.peerId == .thread(id: 19))
    #expect(inThread.chatId == 19)
    #expect(inThread.replyToMsgId == 456)

    let direct = try #require(MessageNotificationTarget(userInfo: [
      "userId": Int64(42), "isThread": false, "chatId": "9", "messageId": "7",
    ]))
    let inDirect = try #require(NotificationButtonRunner.replyTransaction(
      text: "ok", entities: nil, target: direct, peer: .user(id: 42)
    )).context
    #expect(inDirect.peerId == .user(id: 42))
    #expect(inDirect.chatId == 9)
    #expect(inDirect.replyToMsgId == 7)
  }

  @Test("a notification without a chat or message can't be replied to")
  func needsChatAndMessage() throws {
    let noMessage = try #require(MessageNotificationTarget(userInfo: ["userId": 42, "chatId": "9"]))
    #expect(NotificationButtonRunner.replyTransaction(
      text: "ok", entities: nil, target: noMessage, peer: .user(id: 42)
    ) == nil)
    let noChat = try #require(MessageNotificationTarget(userInfo: ["userId": 42, "messageId": "7"]))
    #expect(NotificationButtonRunner.replyTransaction(
      text: "ok", entities: nil, target: noChat, peer: .user(id: 42)
    ) == nil)
  }

  @Test("an unsent reply is quoted in a notice that still opens its chat")
  func failureKeepsTheText() throws {
    let original = UNMutableNotificationContent()
    original.title = "off-time"
    original.subtitle = "Noor"
    original.threadIdentifier = "chat_19"
    original.userInfo = [
      "userId": Int64(42), "isThread": true, "threadId": Int64(19), "chatId": "19", "messageId": "456",
      "recipientUserId": "1", "threadEmoji": "x",
    ]
    let notice = NotificationButtonRunner.Notice(
      unsent: "see you at 7", original: original, requestIdentifier: "chat_19_message_456"
    )
    #expect(notice.title == "off-time")
    #expect(notice.subtitle == "Noor")
    #expect(notice.body.contains("see you at 7"))
    #expect(notice.requestIdentifier == "chat_19_message_456.notice")
    #expect(NotificationButtonRunner.unsentReply(in: notice.userInfo) == "see you at 7")
    #expect(NotificationButtonRunner.unsentReply(in: original.userInfo) == nil)
    #expect(NotificationButtonRunner.isNotice(notice.userInfo))
    #expect(!NotificationButtonRunner.isNotice(original.userInfo))
    let target = try #require(MessageNotificationTarget(
      userInfo: notice.userInfo, threadIdentifier: notice.threadIdentifier
    ))
    #expect(target.peer == .thread(id: 19))
    #expect(target.chatID == 19)
    // Reading the chat on another device clears notifications by message, and this is the only
    // copy of the text.
    #expect(target.messageID == nil)

    let answer = notice.saying("This request is no longer pending.")
    #expect(answer.body == "This request is no longer pending.")
    #expect(answer.userInfo == notice.userInfo)
    #expect(answer.requestIdentifier == notice.requestIdentifier)
  }

  @Test("a press that wasn't sent leaves nothing for the compose field")
  func pressIsNoReply() {
    let original = UNMutableNotificationContent()
    original.userInfo = ["chatId": "19"]
    let notice = NotificationButtonRunner.Notice(buttonID: "allow", original: original, requestIdentifier: "r")
    #expect(NotificationButtonRunner.isNotice(notice.userInfo))
    #expect(NotificationButtonRunner.unsentReply(in: notice.userInfo) == nil)
  }

  @Test("a press nobody will answer counts as unsent")
  func pressWithoutABot() {
    #expect(NotificationButtonRunner.pressResult(interactionID: 0) == .notSent)
    #expect(NotificationButtonRunner.pressResult(interactionID: 7) == .sent(interactionID: 7))
  }

  @Test("a press reads as unsent only when the bot can't have it")
  func pressErrors() {
    let refused = TransactionError2.rpcError(.with { $0.errorCode = .badRequest })
    #expect(NotificationButtonRunner.pressResult(after: refused, left: true) == .notSent)
    #expect(NotificationButtonRunner.pressResult(after: TransactionError2.rejectedBeforeExecution, left: true) == .notSent)
    // Never connected.
    #expect(NotificationButtonRunner.pressResult(after: RealtimeDirectRpcError.timeout, left: false) == .notSent)
    // The connection dropped after the press left.
    #expect(NotificationButtonRunner.pressResult(after: RealtimeDirectRpcError.timeout, left: true) == .unknown)
    #expect(NotificationButtonRunner.pressResult(after: CancellationError(), left: true) == .unknown)
  }

  @Test("a failed send shows while the app is in front, except in the chat it failed in")
  func failedSendIsNotSilent() {
    let failed = UNMutableNotificationContent()
    failed.userInfo = ["type": "messageFailed", "chatId": Int64(19), "threadId": Int64(19), "isThread": true]
    #expect(MessageNotificationPresentation.foregroundOptions(for: failed, isViewingConversation: false) == [.banner, .list])
    #expect(MessageNotificationPresentation.foregroundOptions(for: failed, isViewingConversation: true).isEmpty)
  }
}

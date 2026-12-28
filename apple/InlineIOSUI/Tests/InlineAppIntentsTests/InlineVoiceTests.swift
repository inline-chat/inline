import AppIntents
import Foundation
import InlineProtocol
import InlineSiriEntities
import Testing
@testable import InlineAppIntents

/// Answering by Siri and AirPods, where the phone is usually locked.
@Suite("Inline voice messages")
struct InlineVoiceTests {
  @Test("a push notification is named by the chat and message the server put in its collapse id")
  func pushIdentifier() {
    let chat = InlineIntentChatID(accountID: 9, chatID: 1)
    #expect(InlineIntentMessageID(chat: chat, messageID: 11).pushNotificationIdentifier == "chat_1:11")
  }

  @Test("a locked phone learns who wrote and where, but no text and no preview")
  func lockedMessage() throws {
    let message = try message()
    #expect(message.text == "Secret plan")
    #expect(message.conversation.previewText == "Secret plan")

    let unlocked = try #require(InlineIntentMessaging.visible([message], isLocked: false).first)
    #expect(unlocked.text == "Secret plan")
    #expect(InlineIntentMessaging.visible([message.conversation], isLocked: false).first?.previewText == "Secret plan")
    #expect(InlineIntentMessaging.visible([message.conversation], isLocked: true).first?.previewText == "")

    let locked = try #require(InlineIntentMessaging.visible([message], isLocked: true).first)
    #expect(locked.id == message.id)
    #expect(locked.author == "Sam")
    #expect(locked.conversation.chat.title == "Launch")
    #expect(locked.text.isEmpty)
    #expect(locked.conversation.previewText.isEmpty)
    #expect(InlineMessageEntity(locked).text.isEmpty)
  }

  #if compiler(>=6.4)
  @available(iOS 27.0, macOS 27.0, *)
  @Test("sending and replying run on a locked phone")
  func sendsWhileLocked() {
    let policies: [IntentAuthenticationPolicy] = [
      SendInlineMessageAIIntent.authenticationPolicy,
      SendToInlineConversationAIIntent.authenticationPolicy,
      ReplyToInlineMessageAIIntent.authenticationPolicy,
      ReplyToInlineMessageIntent.authenticationPolicy,
    ]
    #expect(policies.allSatisfy { $0 == .alwaysAllowed })
  }

  @available(iOS 27.0, macOS 27.0, *)
  @Test("reading messages needs an unlocked phone")
  func readsAfterUnlock() {
    let policies: [IntentAuthenticationPolicy] = [
      FindUnreadInlineConversationsAIIntent.authenticationPolicy,
      ReadInlineMessagesAIIntent.authenticationPolicy,
      FindUnreadInlineChatsIntent.authenticationPolicy,
      ReadInlineMessagesIntent.authenticationPolicy,
    ]
    #expect(policies.allSatisfy { $0 == .requiresAuthentication })
  }

  @available(iOS 27.0, macOS 27.0, *)
  @Test("a message goes to the one named person of the signed-in account")
  func destinations() throws {
    let sam = InlineSiriPersonEntity(userID: 8, accountID: 9, name: "Sam")
    let alex = InlineSiriPersonEntity(userID: 7, accountID: 9, name: "Alex")

    #expect(try InlineSiriDestination.person(sam).userID(for: 9) == 8)
    #expect(try InlineSiriDestination.recipients([sam]).userID(for: 9) == 8)
    #expect(throws: InlineIntentError.self) { try InlineSiriDestination.recipients([sam, alex]).userID(for: 9) }
    #expect(throws: InlineIntentError.self) { try InlineSiriDestination.person(sam).userID(for: 10) }
  }

  @available(iOS 27.0, macOS 27.0, *)
  @Test("only a received message on iPhone points at a notification")
  func notificationLink() throws {
    let received = InlineSiriMessageEntity(try message())
    let sent = InlineSiriMessageEntity(try message(out: true))
    #if os(iOS)
    #expect(received.notificationIdentifier == "chat_1:11")
    #else
    #expect(received.notificationIdentifier == nil)
    #endif
    #expect(sent.notificationIdentifier == nil)
  }
  #endif

  private func message(out: Bool = false) throws -> InlineIntentMessage {
    let source = InlineProtocol.Message.with {
      $0.id = 11; $0.chatID = 1; $0.fromID = out ? 9 : 8; $0.out = out; $0.message = "Secret plan"
    }
    let inbox = InlineIntentInbox(.with { result in
      let peer = InlineProtocol.Peer.with { $0.chat = .with { $0.chatID = 1 } }
      result.chats = [.with { $0.id = 1; $0.peerID = peer; $0.title = "Launch"; $0.lastMsgID = 11 }]
      result.dialogs = [.with { $0.chatID = 1; $0.peer = peer; $0.unreadCount = 1; $0.readMaxID = 10 }]
      result.users = [.with { $0.id = 8; $0.firstName = "Sam" }]
      result.messages = [source]
    }, accountID: 9)
    return try InlineIntentMessage(source, conversation: inbox.conversation("v1:9:1"), inbox: inbox)
  }
}

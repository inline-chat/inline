import Foundation
import InlineKit
import Testing

@testable import InlineUI

@Suite("PickedMessages")
struct PickedMessagesTests {
  @Test("picks come back in chat order whatever order they were made in")
  func keepsChatOrder() {
    var picked = PickedMessages()
    for id in [30, 10, 20] as [Int64] { picked.toggle([message(id)]) }

    #expect(picked.messages.map(\.message.messageId) == [10, 20, 30])
  }

  @Test("an album is picked whole and dropped whole")
  func togglesAlbumWhole() {
    let album = [message(1), message(2), message(3)]
    var picked = PickedMessages()
    picked.toggle([album[1]])
    #expect(!picked.contains(album))

    picked.toggle(album)
    #expect(picked.contains(album))
    #expect(picked.count == 3)

    picked.toggle(album)
    #expect(picked.isEmpty)
  }

  @Test("a pick the list unloaded stays, on either side")
  func keepsUnloadedPicks() {
    var picked = PickedMessages()
    for id in [5, 50, 500] as [Int64] { picked.toggle([message(id)]) }

    picked.update(loaded: [message(40), message(50), message(60)], reachesOldest: false, reachesNewest: false)

    #expect(picked.messages.map(\.message.messageId) == [5, 50, 500])
  }

  @Test("a pick missing from between the loaded messages was deleted")
  func dropsDeletedPick() {
    var picked = PickedMessages()
    for id in [45, 50] as [Int64] { picked.toggle([message(id)]) }

    picked.update(loaded: [message(40), message(50), message(60)], reachesOldest: false, reachesNewest: false)

    #expect(picked.messages.map(\.message.messageId) == [50])
  }

  @Test("the chat's own newest or oldest message, deleted, is dropped")
  func dropsDeletedEnds() {
    var picked = PickedMessages()
    for id in [1, 9] as [Int64] { picked.toggle([message(id)]) }
    let loaded = [message(2), message(8)]

    picked.update(loaded: loaded, reachesOldest: true, reachesNewest: false)
    #expect(picked.messages.map(\.message.messageId) == [9])

    picked.update(loaded: loaded, reachesOldest: true, reachesNewest: true)
    #expect(picked.isEmpty)
  }

  @Test("nothing stays picked in a chat with no messages left")
  func dropsAllWhenChatIsEmpty() {
    var picked = PickedMessages()
    picked.toggle([message(1)])

    picked.update(loaded: [], reachesOldest: false, reachesNewest: true)
    #expect(picked.count == 1)

    picked.update(loaded: [], reachesOldest: true, reachesNewest: true)
    #expect(picked.isEmpty)
  }

  @Test("an edit reaches the pick")
  func takesEdits() {
    var picked = PickedMessages()
    picked.toggle([message(1, text: "before")])

    picked.update(loaded: [message(1, text: "after")], reachesOldest: true, reachesNewest: true)

    #expect(picked.messages.map(\.message.text) == ["after"])
  }

  @Test("only sent messages with content of their own can be picked")
  func limitsPicks() {
    #expect(PickedMessages.canPick(message(1).message))
    #expect(!PickedMessages.canPick(message(-1).message))
    #expect(!PickedMessages.canPick(message(1, status: .sending).message))
    #expect(!PickedMessages.canPick(message(1, status: .failed).message))
  }

  private func message(_ id: Int64, text: String = "hello", status: MessageSendingStatus? = nil) -> FullMessage {
    var message = Message(
      messageId: id, fromId: 1, date: Date(timeIntervalSince1970: 0), text: text,
      peerUserId: nil, peerThreadId: 7, chatId: 7, status: status
    )
    message.globalId = id
    return FullMessage(senderInfo: nil, message: message, reactions: [], repliedToMessage: nil, attachments: [])
  }
}

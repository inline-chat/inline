import InlineKit
import RealtimeV2
import Testing

@Suite("Transaction lanes")
struct TransactionLaneTests {
  @Test("sending and deleting in one chat take turns, and another chat does not wait for them")
  func oneLanePerChat() throws {
    let send = SendMessageTransaction(text: "One", peerId: .thread(id: 10), chatId: 10)
    let delete = DeleteMessageTransaction(messageIds: [1], peerId: .thread(id: 10), chatId: 10)
    let otherSend = SendMessageTransaction(text: "Two", peerId: .thread(id: 11), chatId: 11)
    let otherDelete = DeleteMessageTransaction(messageIds: [1], peerId: .thread(id: 11), chatId: 11)

    let lane = try #require(send.executionKey)
    #expect(delete.executionKey == lane)
    let otherLane = try #require(otherSend.executionKey)
    #expect(otherDelete.executionKey == otherLane)
    #expect(lane != otherLane)
  }
}

@testable import Auth
import Foundation
import InlineKit
import InlineProtocol
import RealtimeTestSupport
@testable import RealtimeV2
import Testing

@Suite("Bulk message deletion")
struct DeleteMessageTransactionTests {
  @Test("Deferred local deletion survives transaction persistence")
  func deferredDeletionRoundTrip() throws {
    let transaction = DeleteMessageTransaction(
      messageIds: [2, 5, 9], peerId: .thread(id: 12), chatId: 12, deferLocalDeletion: true
    )
    let restored = try JSONDecoder().decode(
      DeleteMessageTransaction.self, from: JSONEncoder().encode(transaction)
    )
    #expect(restored.context.deferLocalDeletion == true)
    #expect(restored.messageIds == [2, 5, 9])
    #expect(restored.peerId == .thread(id: 12))
    #expect(restored.input(from: restored.context) == transaction.input(from: transaction.context))
  }

  @Test("Previously persisted deletions retain optimistic behavior")
  func legacyDeletionRoundTrip() throws {
    let transaction = DeleteMessageTransaction(messageIds: [4], peerId: .thread(id: 12), chatId: 12)
    let encoded = try JSONEncoder().encode(transaction)
    let object = try #require(JSONSerialization.jsonObject(with: encoded) as? [String: Any])
    let context = try #require(object["context"] as? [String: Any])
    #expect(context["deferLocalDeletion"] == nil)
    let restored = try JSONDecoder().decode(DeleteMessageTransaction.self, from: encoded)
    #expect(restored.context.deferLocalDeletion == nil)
    #expect(restored.messageIds == [4])
  }

  @Test("Deletes and reactions cut off by a kill go again at the next launch")
  func goesAgain() {
    let peer = InlineKit.Peer.thread(id: 12)
    let transactions: [any Transaction2] = [
      DeleteMessageTransaction(messageIds: [2], peerId: peer, chatId: 12),
      AddReactionTransaction(emoji: "👍", messageId: 2, peerId: peer, chatId: 12),
      DeleteReactionTransaction(emoji: "👍", messageId: 2, peerId: peer, chatId: 12),
    ]
    for transaction in transactions {
      #expect(transaction.effectiveReconnectReplayPolicy == .replayIfLost, "\(transaction.method)")
    }
  }

  @Test("Deleting what is already gone is not a failure", arguments: [true, false])
  func alreadyGone(isGone: Bool) async throws {
    let (auth, store) = (Auth.mocked(authenticated: true), TestStore(lastSyncDate: 1_799_999_000))
    let server = TestServer { call in
      guard call.method == .deleteMessages else { return nil }
      return .error(.with { $0.code = 400; $0.errorCode = isGone ? .messageIDInvalid : .peerIDInvalid })
    }
    let realtime = RealtimeV2(
      transport: server, auth: auth.handle, applyUpdates: store, syncStorage: store, watchesDevice: false
    )
    var failure: (any Error)?
    do {
      try await MessageDeletion.delete(messageIds: [2], peerId: .thread(id: 12), chatId: 12, realtime: realtime)
    } catch {
      failure = error
    }
    await realtime.prepareForTermination()
    #expect(await server.count(of: .deleteMessages) == 1)
    #expect((failure == nil) == isGone)
  }

  @Test("Waiting for confirmation does not change the delete RPC")
  func sameRPC() {
    let ordinary = DeleteMessageTransaction(messageIds: [2, 5], peerId: .thread(id: 12), chatId: 12)
    let deferred = DeleteMessageTransaction(
      messageIds: [2, 5], peerId: .thread(id: 12), chatId: 12, deferLocalDeletion: true
    )
    #expect(ordinary.input(from: ordinary.context) == deferred.input(from: deferred.context))
    #expect(ordinary.executionKey == deferred.executionKey)
  }
}

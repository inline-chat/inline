import Foundation
@testable import InlineKit
@testable import RealtimeV2
import Testing

@Suite("Saved transactions")
struct SavedTransactionTests {
  private let first = TransactionOwner(accountID: 101, generation: 1)
  private let second = TransactionOwner(accountID: 202, generation: 1)

  private func withFolder(_ body: (URL, DefaultTransactionPersistenceHandler) async throws -> Void) async throws {
    let folder = FileManager.default.temporaryDirectory
      .appendingPathComponent("inline-saved-transactions-\(UUID())", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: folder) }
    try await body(folder, DefaultTransactionPersistenceHandler(baseDirectory: folder))
  }

  private func record() -> TransactionWrapper {
    TransactionWrapper(transaction: DeleteMessageTransaction(messageIds: [1], peerId: .thread(id: 10), chatId: 10))
  }

  @Test("each account loads and deletes only its own")
  func accountsAreApart() async throws {
    try await withFolder { _, saved in
      let (one, two, other) = (record(), record(), record())
      try await saved.saveTransaction(one, for: first)
      try await saved.saveTransaction(two, for: first)
      try await saved.saveTransaction(other, for: second)
      #expect(try await ids(saved, first) == [one.id, two.id])
      #expect(try await ids(saved, second) == [other.id])

      try await saved.deleteTransaction(one.id, for: second)
      #expect(try await ids(saved, first) == [one.id, two.id])
      try await saved.deleteTransaction(one.id, for: first)
      #expect(try await ids(saved, first) == [two.id])

      try await saved.deleteAllTransactions(for: first)
      #expect(try await ids(saved, first).isEmpty)
      #expect(try await ids(saved, second) == [other.id])
    }
  }

  private func ids(
    _ saved: DefaultTransactionPersistenceHandler, _ owner: TransactionOwner
  ) async throws -> Set<TransactionId> {
    Set(try await saved.loadTransactions(for: owner).map(\.id))
  }

  /// Written out, not encoded here: files like these are on people's devices.
  /// `transactionData` is the transaction's own JSON in Base64:
  /// `{"context":{"text":"Written offline","temporaryMessageId":-7701,"isNudge":true,"chatId":12,
  /// "randomId":7701,"peerId":{"threadId":12},"replyToMsgId":4}}`
  private let withPhase = #"""
  {"id":{"id":"0E9C1B52-6D3F-4B5A-9C77-1A2B3C4D5E6F"},"date":780000000.25,"rpcErrorRetryCount":2,\#
  "dispatchPhase":"queued","type":"send_message","transactionData":"\#
  eyJjb250ZXh0Ijp7InRleHQiOiJXcml0dGVuIG9mZmxpbmUiLCJ0ZW1wb3JhcnlNZXNzYWdlSWQiOi03NzAxLCJpc051ZGdlIjp0\#
  cnVlLCJjaGF0SWQiOjEyLCJyYW5kb21JZCI6NzcwMSwicGVlcklkIjp7InRocmVhZElkIjoxMn0sInJlcGx5VG9Nc2dJZCI6NH19"}
  """#

  /// From before `dispatchPhase`: `{"context":{"text":"Written long ago","temporaryMessageId":-8802,
  /// "chatId":34,"randomId":8802,"peerId":{"userId":5}}}`
  private let withoutPhase = #"""
  {"id":{"id":"7D1F0A34-2B6C-4E8D-8F90-A1B2C3D4E5F6"},"date":770000000,"rpcErrorRetryCount":0,\#
  "type":"send_message","transactionData":"\#
  eyJjb250ZXh0Ijp7InRleHQiOiJXcml0dGVuIGxvbmcgYWdvIiwidGVtcG9yYXJ5TWVzc2FnZUlkIjotODgwMiwiY2hhdElkIjoz\#
  NCwicmFuZG9tSWQiOjg4MDIsInBlZXJJZCI6eyJ1c2VySWQiOjV9fX0="}
  """#

  @Test("a message saved by an earlier build is still there after the update")
  func readsEarlierBuilds() async throws {
    try await withFolder { folder, saved in
      let account = folder.appendingPathComponent("account-101", isDirectory: true)
      try FileManager.default.createDirectory(at: account, withIntermediateDirectories: true)
      for (name, json) in [
        ("0E9C1B52-6D3F-4B5A-9C77-1A2B3C4D5E6F", withPhase), ("7D1F0A34-2B6C-4E8D-8F90-A1B2C3D4E5F6", withoutPhase),
      ] {
        try Data(json.utf8).write(to: account.appendingPathComponent("\(name).json"))
      }

      let records = try await saved.loadTransactions(for: first).sorted { $0.date > $1.date }
      try #require(records.count == 2)

      let recent = records[0]
      #expect(recent.id.toString() == "0E9C1B52-6D3F-4B5A-9C77-1A2B3C4D5E6F")
      #expect(recent.date == Date(timeIntervalSinceReferenceDate: 780_000_000.25))
      #expect(recent.rpcErrorRetryCount == 2)
      #expect(recent.dispatchPhase == .queued)
      let message = try #require(recent.transaction as? SendMessageTransaction).context
      #expect(message.text == "Written offline")
      #expect(message.peerId == .thread(id: 12))
      #expect(message.chatId == 12)
      #expect(message.replyToMsgId == 4)
      #expect(message.isNudge)
      #expect(message.randomId == 7701)
      #expect(message.temporaryMessageId == -7701)

      // Nobody can tell whether it was sent.
      let old = records[1]
      #expect(old.dispatchPhase == .mayHaveExecuted)
      #expect(old.date == Date(timeIntervalSinceReferenceDate: 770_000_000))
      let oldMessage = try #require(old.transaction as? SendMessageTransaction).context
      #expect(oldMessage.text == "Written long ago")
      #expect(oldMessage.peerId == .user(id: 5))
      #expect(oldMessage.randomId == 8802)
    }
  }
}
